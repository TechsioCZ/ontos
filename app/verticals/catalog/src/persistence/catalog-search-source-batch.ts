import {
  CatalogSearchProductIdSchema,
  catalogSearchBasisBelongsToTenant,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis, CatalogSearchLocale } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CatalogSearchCandidateSchema,
  CatalogSearchDocDigestSchema,
} from '@app/catalog-selection-contracts/catalog-search-facts';
import type { CatalogSearchPublicClassification } from '@app/catalog-selection-contracts/catalog-search-facts';
import {
  CATALOG_SEARCH_MAX_CODES,
  CATALOG_SEARCH_MAX_MEMBERS,
  CATALOG_SEARCH_PARSE_OPTIONS,
  CatalogSearchCodeSchema,
  CatalogSearchGrantedTextSchema,
  CatalogSearchPackageSchema,
  CatalogSearchPublicValueSchema,
  CatalogSearchRecordedMemberSchema,
} from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchCode,
  CatalogSearchGrantedText,
  CatalogSearchPublicUses,
  CatalogSearchPublicValue,
  CatalogSearchRecordedMember,
} from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CATALOG_SEARCH_FRAME_BYTES,
  CATALOG_SEARCH_PART_TEXT_BYTES,
  CatalogSearchSourceResponseSchema,
  CatalogSearchSourceRowSchema,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import type {
  CatalogSearchSourceRequest,
  CatalogSearchSourceResponse,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { LEXICAL_MARK_PATTERN } from '@app/core-runtime/search/lexical/text';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { Hex } from 'effect/encoding';

import {
  DISCOVERY_PRODUCT_DESCRIPTION,
  DISCOVERY_PRODUCT_TITLE,
  DISCOVERY_PRODUCT_TYPE,
  DISCOVERY_SCOPE,
  DISCOVERY_VARIANT_TYPE,
  DiscoveryAuthoritySnapshotSchema,
  DiscoveryFieldTargetSchema,
  DiscoveryFieldUseSchema,
  DiscoveryResourceIdSchema,
} from '../../shared/domain/discovery-field-use.ts';
import type { DiscoveryFieldTarget, DiscoveryFieldUse } from '../../shared/domain/discovery-field-use.ts';
import {
  attributeValueItems,
  attributeValueSets,
  brandRevisions,
  brands,
  discoveryFieldGrantRevisions,
  discoveryFieldGrants,
  discoveryLocalizedLabelRevisions,
  discoveryLocalizedLabels,
  productBrandAssignmentRevisions,
  productBrandAssignments,
  productCategories,
  productCategoryAssignments,
  productInventoryEpochs,
  productLocalizedFactRevisions,
  productLocalizedFacts,
  productVariants,
  products,
} from '../database/schema.ts';
import {
  DiscoveryClassificationUnavailable,
  assembleDiscoveryClassifications,
  catalogSearchClassificationStatements,
  readCatalogSearchClassificationClosure,
} from './catalog-search-classifications.ts';
import type { CategoryPublicationSource, ClassificationStatementRunner } from './catalog-search-classifications.ts';
import { assembleCatalogSearchCodes, catalogSearchCodeStatements } from './catalog-search-code-facts.ts';
import type { CatalogSearchCodeRow, CatalogSearchSkuRow } from './catalog-search-code-facts.ts';
import { captureCatalogSearchReadInstant, readCatalogSearchBasis } from './catalog-search-currentness.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';
import {
  assembleCatalogSearchMembers,
  catalogSearchMemberStatements,
  resolveCatalogSearchMemberGrants,
} from './catalog-search-member-facts.ts';
import type { CatalogSearchMemberRows } from './catalog-search-member-facts.ts';
import { readCatalogSearchImpacts } from './catalog-search-source-impact.ts';
import { assembleCatalogSearchValues, catalogSearchValueStatements } from './catalog-search-value-facts.ts';
import type { CatalogSearchValueRows } from './catalog-search-value-facts.ts';
import {
  DiscoveryFieldGrantedSchema,
  readDiscoveryPublicProfile,
  resolveDiscoveryFieldUse,
} from './discovery-field-authority.ts';
import type { DiscoveryFieldRequest, DiscoveryPublicProfile } from './discovery-field-authority.ts';

const catalogModule = 'commerce.catalog';
const brandType = 'commerce.catalog.brand';
const categoryType = 'commerce.catalog.product-category';
const controlledType = 'commerce.catalog.controlled-attribute-value';
const packageType = 'commerce.catalog.package-definition';
const attributeDefinitionType = 'commerce.catalog.attribute-definition';
const active = 'ACTIVE';
const set = 'SET';
const presentationWithheld = 'PRESENTATION_WITHHELD';
const display = 'DISPLAY';
const match = 'MATCH';
const present = 'PRESENT';
const unknownBrand = 'UNKNOWN';
const oversizeTag = 'OVERSIZE';
const verified = 'VERIFIED';
const restartTag = 'RESTART';
const sku = 'SKU';
const gtin = 'GTIN';
const sequential = { concurrency: 1 } as const;
const millisecondSpelling = sql.raw(`'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`);
/** Stands in for the document digest while the digest itself is computed over the document. */
const pendingDigest = '0'.repeat(64);
const unavailable: CatalogSearchSourceResponse = { _tag: 'UNAVAILABLE' };

/** Any owner read or assembly of one build read failed; the read answers UNAVAILABLE, never a guess. */
class CatalogSearchSourceUnavailable extends Schema.TaggedError<CatalogSearchSourceUnavailable>()(
  'CatalogSearchSourceUnavailable',
  { cause: Schema.optionalKey(Schema.Defect()), reason: Schema.String },
) {}

const failed =
  (reason: string) =>
  (cause?: unknown): CatalogSearchSourceUnavailable =>
    new CatalogSearchSourceUnavailable(cause === undefined ? { reason } : { cause, reason });
const storage = failed('STORAGE');
const inconsistent = failed('INCONSISTENT');

const ref = <Type extends string>(resourceType: Type, resourceId: string, tenantId: string) =>
  ({ moduleId: catalogModule, resourceId, resourceType, tenantId }) as const;
const productRefOf = (tenantId: string, productId: string) => ref(DISCOVERY_PRODUCT_TYPE, productId, tenantId);

// ---------------------------------------------------------------------------------------------
// Canonical encoding and digests

const CanonicalJsonSchema: Schema.Codec<Schema.Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.Array(CanonicalJsonSchema),
    Schema.Record(Schema.String, CanonicalJsonSchema),
  ]),
);
const CanonicalJsonRecordSchema = Schema.Record(Schema.String, CanonicalJsonSchema);
const CanonicalJsonStringSchema = Schema.fromJsonString(CanonicalJsonSchema);
const compareText = (left: string, right: string) => (left < right ? -1 : Number(left > right));

/** Sorted object keys at every depth, so the text depends on the value only. */
const canonicalJson = (value: Schema.Json): Schema.Json => {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (Schema.is(CanonicalJsonRecordSchema)(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .toSorted(([left], [right]) => compareText(left, right))
        .map(([key, child]) => [key, canonicalJson(child)]),
    );
  }
  return value;
};

const canonicalText = (value: Schema.Json) =>
  Schema.encodeEffect(CanonicalJsonStringSchema)(canonicalJson(value)).pipe(Effect.mapError(inconsistent));
const digestOf = (domain: string, value: Schema.Json) =>
  canonicalText(value).pipe(
    Effect.map((text) => Hex.encode(sha256(utf8ToBytes(`catalog-search-source:v1:${domain}\n${text}`)))),
  );
const sizeOf = (value: Schema.Json) => canonicalText(value).pipe(Effect.map((text) => utf8ToBytes(text).length));
const sortedCanonically = (items: readonly Schema.Json[]) =>
  Effect.forEach(items, (item) => canonicalText(item).pipe(Effect.map((text) => ({ item, text }))), sequential).pipe(
    Effect.map((entries) =>
      entries.toSorted((left, right) => compareText(left.text, right.text)).map(({ item }) => item),
    ),
  );

const encodeCandidate = Schema.encodeEffect(Schema.toCodecJson(CatalogSearchCandidateSchema));
const encodeRow = Schema.encodeUnknownEffect(Schema.toCodecJson(CatalogSearchSourceRowSchema));
const encodeMembers = Schema.encodeEffect(Schema.toCodecJson(Schema.Array(CatalogSearchRecordedMemberSchema)));
const encodeValues = Schema.encodeEffect(Schema.toCodecJson(Schema.Array(CatalogSearchPublicValueSchema)));
const encodeCodes = Schema.encodeEffect(Schema.toCodecJson(Schema.Array(CatalogSearchCodeSchema)));
const encodePackages = Schema.encodeEffect(Schema.toCodecJson(Schema.Array(CatalogSearchPackageSchema)));
const encodeBrand = Schema.encodeUnknownEffect(Schema.toCodecJson(CatalogSearchCandidateSchema.fields.brand));

// ---------------------------------------------------------------------------------------------
// Set statements

/**
 * Runs one family statement and returns its rows as the owner aliases spelled them. The statement
 * is tagged with its family name; the tag never changes what the statement reads.
 */
const sourceRows = <Row>(executor: CatalogSearchBasisExecutor, family: string, statement: SQL) => {
  const marker = `/* catalog-search-source ${family} */`;
  return executor
    .select({ row: sql<Row>`to_jsonb(source_family)` })
    .from(sql`(${sql.raw(marker)} ${statement}) as source_family`)
    .pipe(
      Effect.map((rows) => rows.map(({ row }) => row)),
      Effect.mapError(storage),
    );
};

const RevisionSchema = Schema.Int.check(Schema.isGreaterThan(0));
const IdentitySchema = Schema.Struct({
  lifecycle: Schema.Literals([active, 'DRAFT', 'RETIRED']),
  productId: CatalogSearchProductIdSchema,
  revision: RevisionSchema,
});
type Identity = typeof IdentitySchema.Type;
const MissingSchema = Schema.Struct({ missing: CatalogSearchProductIdSchema });
type Requested = Identity | typeof MissingSchema.Type;
const isIdentity = Schema.is(IdentitySchema);

interface IdentityRow {
  readonly currentRevision: number | null;
  readonly lifecycle: string | null;
  readonly productId: string | null;
}
const decodeIdentity = ({ currentRevision, lifecycle, productId }: IdentityRow) =>
  Schema.decodeUnknownEffect(IdentitySchema)({ lifecycle, productId, revision: currentRevision }).pipe(
    Effect.mapError(inconsistent),
  );

/**
 * The page identities by keyset with the empty anchor of the inventory read: one statement whose
 * anchor row survives an empty inventory, carrying the inventory epoch it observed. Every Product
 * of the Tenant is enumerated whatever its lifecycle or origin.
 */
const readPageIdentities = Effect.fn('Catalog.readCatalogSearchPageIdentities')(function* readPageIdentities(
  executor: CatalogSearchBasisExecutor,
  input: { readonly afterProductId: string | undefined; readonly limit: number },
) {
  const { tenantId } = executor.scope;
  const page = executor
    .select({
      currentRevision: products.currentRevision,
      lifecycle: products.lifecycleState,
      productId: products.productId,
    })
    .from(products)
    .where(
      and(
        eq(products.tenantId, tenantId),
        input.afterProductId === undefined ? undefined : gt(products.productId, input.afterProductId),
      ),
    )
    .orderBy(asc(products.productId))
    .limit(input.limit + 1)
    .as('inventory_page');
  const rows = yield* (
    executor
      .select({
        currentRevision: page.currentRevision,
        epoch: sql<string>`coalesce(${productInventoryEpochs.epoch}, 0)::text`,
        lifecycle: page.lifecycle,
        productId: page.productId,
      })
      // Drizzle has no relation-free one-row anchor builder. VALUES preserves the epoch when
      // neither the tenant epoch nor the bounded Product page has a row.
      .from(sql`(values (true)) as inventory_anchor(present)`)
      .leftJoin(productInventoryEpochs, eq(productInventoryEpochs.tenantId, tenantId))
      .leftJoinLateral(page, sql`true`)
      .orderBy(asc(page.productId))
      .pipe(Effect.mapError(storage))
  );
  const [first] = rows;
  if (first === undefined) {
    return yield* inconsistent();
  }
  const entries = yield* Effect.forEach(
    rows.flatMap((row) => (row.productId === null ? [] : [row])),
    decodeIdentity,
    sequential,
  );
  return { entries, inventoryEpoch: Option.some(first.epoch) };
});

/** The requested identities in request order; an identity the Tenant does not hold stays missing. */
const readRequestedIdentities = Effect.fn('Catalog.readCatalogSearchRequestedIdentities')(function* readRequested(
  executor: CatalogSearchBasisExecutor,
  productIds: readonly string[],
) {
  const { tenantId } = executor.scope;
  const rows = yield* executor
    .select({
      currentRevision: products.currentRevision,
      lifecycle: products.lifecycleState,
      productId: products.productId,
      requestedId: sql<string>`requested.product_id::text`,
    })
    .from(sql`unnest(${sql.param(productIds)}::uuid[]) with ordinality as requested(product_id, position)`)
    .leftJoin(products, and(eq(products.tenantId, tenantId), eq(products.productId, sql`requested.product_id`)))
    .orderBy(sql`requested.position`)
    .pipe(Effect.mapError(storage));
  if (rows.length !== productIds.length || rows.some(({ requestedId }, index) => requestedId !== productIds[index])) {
    return yield* inconsistent();
  }
  const entries = yield* Effect.forEach(
    rows,
    (row): Effect.Effect<Requested, CatalogSearchSourceUnavailable> =>
      row.productId === null
        ? Schema.decodeUnknownEffect(MissingSchema)({ missing: row.requestedId }).pipe(Effect.mapError(inconsistent))
        : decodeIdentity(row),
    sequential,
  );
  return { entries, inventoryEpoch: Option.none<string>() };
});

const OptionalRevision = Schema.OptionFromNullOr(RevisionSchema);
const HeadSchema = Schema.Struct({
  brandClaim: Schema.OptionFromNullOr(Schema.Literals([unknownBrand, 'CONFIRMED_UNBRANDED', 'BRANDED'])),
  brandComplete: Schema.Boolean,
  brandHeadRevision: OptionalRevision,
  brandId: Schema.OptionFromNullOr(DiscoveryResourceIdSchema),
  brandLifecycle: Schema.OptionFromNullOr(Schema.Literals([active, 'RETIRED'])),
  brandRevision: OptionalRevision,
  description: Schema.OptionFromNullOr(Schema.String),
  localizedComplete: Schema.Boolean,
  localizedRevision: OptionalRevision,
  localizedState: Schema.OptionFromNullOr(Schema.Literals([set, 'REMOVED'])),
  name: Schema.OptionFromNullOr(Schema.String),
  productId: CatalogSearchProductIdSchema,
});
type Head = typeof HeadSchema.Type;

/** Product-level heads of the page: the exact-locale facts and the brand assignment with its brand. */
const headStatement = (tenantId: string, locale: string, productIds: readonly string[]) => sql`
  select p.product_id as "productId",
    l.state as "localizedState", l.current_revision as "localizedRevision", l.name, l.description,
    (l.product_id is null or (lr.revision is not null and lr.state = l.state and lr.name is not distinct from l.name
      and lr.description is not distinct from l.description)) is true as "localizedComplete",
    b.claim_kind as "brandClaim", b.current_revision as "brandRevision", b.brand_id as "brandId",
    ((b.product_id is null and br.revision is null) or
      (br.revision = b.current_revision and br.claim_kind = b.claim_kind
      and br.brand_id is not distinct from b.brand_id and br.evidence_ref is not distinct from b.evidence_ref
      and (b.brand_id is null or (bhr.revision = bh.current_revision and bhr.name = bh.name
        and bhr.lifecycle_state = bh.lifecycle_state)))) is true as "brandComplete",
    bh.lifecycle_state as "brandLifecycle", bh.current_revision as "brandHeadRevision"
  from unnest(${sql.param(productIds)}::uuid[]) as requested(product_id)
  join ${products} p on (p.tenant_id, p.product_id) = (${tenantId}::uuid, requested.product_id)
  left join ${productLocalizedFacts} l on (l.tenant_id, l.product_id, l.locale) = (p.tenant_id, p.product_id, ${locale}::text)
  left join ${productLocalizedFactRevisions} lr
    on (lr.tenant_id, lr.product_id, lr.locale, lr.revision) = (l.tenant_id, l.product_id, l.locale, l.current_revision)
  left join ${productBrandAssignments} b on (b.tenant_id, b.product_id) = (p.tenant_id, p.product_id)
  left join lateral (
    select r.revision, r.claim_kind, r.brand_id, r.evidence_ref from ${productBrandAssignmentRevisions} r
    where (r.tenant_id, r.product_id) = (p.tenant_id, p.product_id) order by r.revision desc limit 1
  ) br on true
  left join ${brands} bh on (bh.tenant_id, bh.brand_id) = (b.tenant_id, b.brand_id)
  left join lateral (
    select r.revision, r.name, r.lifecycle_state from ${brandRevisions} r
    where (r.tenant_id, r.brand_id) = (b.tenant_id, b.brand_id) order by r.revision desc limit 1
  ) bhr on true`;

const readHeads = Effect.fn('Catalog.readCatalogSearchHeads')(function* readHeads(
  executor: CatalogSearchBasisExecutor,
  locale: string,
  identities: readonly Identity[],
) {
  if (identities.length === 0) {
    return new Map<string, Head>();
  }
  const statement = headStatement(
    executor.scope.tenantId,
    locale,
    identities.map(({ productId }) => productId),
  );
  const rows = yield* sourceRows<unknown>(executor, 'heads', statement);
  const heads = yield* Schema.decodeUnknownEffect(Schema.Array(HeadSchema))(rows).pipe(Effect.mapError(inconsistent));
  if (!heads.every(({ brandComplete, localizedComplete }) => brandComplete && localizedComplete)) {
    return yield* inconsistent();
  }
  return new Map(heads.map((head) => [head.productId, head] as const));
});

/**
 * The page's authority targets: its Products, their brands, every category on every path from their
 * assignments up to the root, the controlled values they store and their Variants. Only grant and
 * label heads of these targets are loaded, so an unrelated decision never enters the resolver. The
 * category walk has no depth: `union` keeps each (Product, category) pair once, so it reaches every
 * hop of a hierarchy of any depth and stops on a cycle after each category of it was reached once.
 */
const pageResources = (tenantId: string, productIds: readonly string[]) => {
  const ids = sql`${sql.param(productIds)}::uuid[]`;
  const tenant = sql`${tenantId}::uuid`;
  return sql`
  with recursive page_categories (product_id, category_id) as (
    select a.product_id, a.category_id from ${productCategoryAssignments} a where a.tenant_id = ${tenant} and a.product_id = any(${ids})
    union
    select pc.product_id, c.parent_category_id from page_categories pc
    join ${productCategories} c on (c.tenant_id, c.category_id) = (${tenant}, pc.category_id)
    where c.parent_category_id is not null
  ), page_resources (product_id, resource_type, resource_id) as (
    select requested.product_id, ${DISCOVERY_PRODUCT_TYPE}::text, requested.product_id from unnest(${ids}) as requested(product_id)
    union all
    select b.product_id, ${brandType}::text, b.brand_id from ${productBrandAssignments} b
    where b.tenant_id = ${tenant} and b.product_id = any(${ids}) and b.brand_id is not null
    union all
    select pc.product_id, ${categoryType}::text, pc.category_id from page_categories pc
    union all
    select s.product_id, ${controlledType}::text, i.controlled_attribute_value_id from ${attributeValueSets} s
    join ${attributeValueItems} i on (i.tenant_id, i.attribute_value_set_id, i.attribute_definition_id) =
      (s.tenant_id, s.attribute_value_set_id, s.attribute_definition_id)
    where s.tenant_id = ${tenant} and s.product_id = any(${ids}) and i.controlled_attribute_value_id is not null
  ), page_variants (product_id, variant_id) as (
    select v.product_id, v.variant_id from ${productVariants} v where v.tenant_id = ${tenant} and v.product_id = any(${ids})
  )`;
};

/**
 * Every head matching one page Product's targets, each loaded once however many Products share it.
 * No count refuses a Product: the heads are as many as the page's own facts carry.
 */
const pageAuthority = (productIds: readonly string[], matchingHeads: SQL) => sql`
  , selected_heads as (
    select distinct heads.head_id
    from unnest(${sql.param(productIds)}::uuid[]) as requested(product_id)
    cross join lateral (${matchingHeads}) as heads
  )`;

/** The grant heads `selected_heads` names, each joined to its current decision at `at`. */
const selectedGrants = (tenantId: string, at: DateTime.Utc) => {
  const instant = sql`${DateTime.formatIso(at)}::timestamptz`;
  return sql`
  select g.grant_id as "grantId", g.scope, g.field, g.resource_type as "resourceType", g.resource_id as "resourceId",
    g.attribute_definition_id as "attributeDefinitionId", g.member_variant_id as "memberVariantId",
    g."use" as "use", g.language, r.revision, r.state,
    (r.effective_from <= ${instant} and (r.effective_to is null or ${instant} < r.effective_to)) as "inWindow",
    -- Keep even sub-millisecond windows representable for the millisecond resolver.
    -- Membership comes from inWindow; the exact basis edge caps the published validity.
    to_char(date_trunc('milliseconds', r.effective_from) at time zone 'UTC', ${millisecondSpelling}) as "effectiveFrom",
    to_char(date_trunc('milliseconds', r.effective_to + interval '999 microseconds') at time zone 'UTC', ${millisecondSpelling}) as "effectiveTo"
  from selected_heads h
  join ${discoveryFieldGrants} g on (g.tenant_id, g.grant_id) = (${tenantId}::uuid, h.head_id)
  left join ${discoveryFieldGrantRevisions} r on (r.tenant_id, r.grant_id, r.revision) = (g.tenant_id, g.grant_id, g.current_revision)`;
};

const grantStatement = (tenantId: string, locale: string, productIds: readonly string[], at: DateTime.Utc) => sql`
  ${pageResources(tenantId, productIds)}
  ${pageAuthority(
    productIds,
    sql`
    select g.grant_id as head_id from ${discoveryFieldGrants} g
    where g.tenant_id = ${tenantId}::uuid and (g.language is null or g.language = ${locale}::text) and (
      (g.resource_type, g.resource_id) in (select resource_type, resource_id from page_resources
        where product_id = requested.product_id)
      or g.member_variant_id in (select variant_id from page_variants where product_id = requested.product_id)
    )`,
  )}
  ${selectedGrants(tenantId, at)}`;

/** The label heads `selected_heads` names, each joined to its current decision. */
const selectedLabels = (tenantId: string) => sql`
  select l.label_id as "labelId", l.resource_type as "resourceType", l.resource_id as "resourceId", l.locale,
    r.revision, r.label, r.state
  from selected_heads h
  join ${discoveryLocalizedLabels} l on (l.tenant_id, l.label_id) = (${tenantId}::uuid, h.head_id)
  left join ${discoveryLocalizedLabelRevisions} r on (r.tenant_id, r.label_id, r.revision) = (l.tenant_id, l.label_id, l.current_revision)`;

const labelStatement = (tenantId: string, locale: string, productIds: readonly string[]) => sql`
  ${pageResources(tenantId, productIds)}
  ${pageAuthority(
    productIds,
    sql`
    select l.label_id as head_id from ${discoveryLocalizedLabels} l
    where l.tenant_id = ${tenantId}::uuid and l.locale = ${locale}::text
      and (l.resource_type, l.resource_id) in (select resource_type, resource_id from page_resources
        where product_id = requested.product_id)`,
  )}
  ${selectedLabels(tenantId)}`;

/** The grant and label heads of the named Categories in `locale`, for their public decision without a Product. */
const categoryAuthorityStatements = (
  tenantId: string,
  locale: string,
  categoryIds: readonly string[],
  at: DateTime.Utc,
) => {
  const ids = sql`${sql.param(categoryIds)}::uuid[]`;
  return {
    grants: sql`
    with selected_heads as (
      select g.grant_id as head_id from ${discoveryFieldGrants} g
      where g.tenant_id = ${tenantId}::uuid and (g.language is null or g.language = ${locale}::text)
        and g.resource_type = ${categoryType}::text and g.resource_id = any(${ids})
    )
    ${selectedGrants(tenantId, at)}`,
    labels: sql`
    with selected_heads as (
      select l.label_id as head_id from ${discoveryLocalizedLabels} l
      where l.tenant_id = ${tenantId}::uuid and l.locale = ${locale}::text
        and l.resource_type = ${categoryType}::text and l.resource_id = any(${ids})
    )
    ${selectedLabels(tenantId)}`,
  };
};

/** `text` folded as `normalizeLexicalText` folds it, split into its word tokens; no empty token. */
const foldedTokensSql = (text: SQL) => sql`array_remove(regexp_split_to_array(regexp_replace(
    normalize(lower(regexp_replace(normalize(${text}, NFKD), ${LEXICAL_MARK_PATTERN}::text, '', 'g') collate pg_c_utf8), NFC),
    '[^[:alnum:]]+', ' ', 'g'), ' '), '')`;

interface CategoryCandidatePage {
  readonly limit: number;
  readonly locale: string;
  readonly offset: number;
  readonly query: string;
  readonly wordPrefix: boolean;
}

/**
 * One page of the ACTIVE Categories whose APPROVED label in `locale` answers `query`, best first: rank 0 when the label
 * is the query, 1 when it begins with it, 2 when every query token is a label token; with `wordPrefix` a query token
 * may be a prefix of the label token it answers (of the last one only, for rank 1). Ties by label, then Category.
 */
const categoryCandidatesStatement = (tenantId: string, page: CategoryCandidatePage) => {
  const prefix = sql`${page.wordPrefix}::boolean`;
  return sql`
  with query as (select ${foldedTokensSql(sql`${page.query}::text`)} as wanted),
  labels as (
    select c.category_id, r.label, ${foldedTokensSql(sql`r.label`)} as offered
    from ${productCategories} c
    join ${discoveryLocalizedLabels} l
      on (l.tenant_id, l.resource_type, l.resource_id, l.locale) = (c.tenant_id, ${categoryType}::text, c.category_id, ${page.locale}::text)
    join ${discoveryLocalizedLabelRevisions} r
      on (r.tenant_id, r.label_id, r.revision) = (l.tenant_id, l.label_id, l.current_revision)
    where c.tenant_id = ${tenantId}::uuid and c.lifecycle_state = ${active} and r.state = 'APPROVED'
  ),
  ranked as (
    select l.category_id, l.label, case
        when l.offered = q.wanted then 0
        when cardinality(l.offered) >= cardinality(q.wanted) and not exists (
          select 1 from unnest(q.wanted) with ordinality as w(token, ordinal)
          where l.offered[w.ordinal] <> w.token and not (
            w.ordinal = cardinality(q.wanted) and ${prefix} and starts_with(l.offered[w.ordinal], w.token))
        ) then 1
        else 2
      end as rank
    from labels l cross join query q
    where cardinality(q.wanted) > 0 and not exists (
      select 1 from unnest(q.wanted) as w(token)
      where not exists (
        select 1 from unnest(l.offered) as o(token)
        where o.token = w.token or (${prefix} and starts_with(o.token, w.token))
      )
    )
  )
  select category_id as "categoryId", label,
    row_number() over (order by rank, label collate "C", category_id) as position
  from ranked
  order by position
  limit ${page.limit} offset ${page.offset}`;
};

const OptionalText = Schema.OptionFromNullOr(Schema.String);
const OptionalId = Schema.OptionFromNullOr(DiscoveryResourceIdSchema);
const OptionalNumber = Schema.OptionFromNullOr(Schema.Number);
const GrantRowSchema = Schema.Struct({
  attributeDefinitionId: OptionalId,
  effectiveFrom: OptionalText,
  effectiveTo: OptionalText,
  field: Schema.String,
  grantId: DiscoveryResourceIdSchema,
  inWindow: Schema.Boolean,
  language: OptionalText,
  memberVariantId: OptionalId,
  resourceId: DiscoveryResourceIdSchema,
  resourceType: Schema.String,
  revision: OptionalNumber,
  scope: Schema.String,
  state: OptionalText,
  use: Schema.String,
});
type GrantRow = typeof GrantRowSchema.Type;
const LabelRowSchema = Schema.Struct({
  label: OptionalText,
  labelId: DiscoveryResourceIdSchema,
  locale: Schema.String,
  resourceId: DiscoveryResourceIdSchema,
  resourceType: Schema.String,
  revision: OptionalNumber,
  state: OptionalText,
});

const instantOf = (text: string) => DateTime.make(text).pipe(Option.map(DateTime.toUtc));
const optionalField = <Key extends string, Value>(key: Key, value: Option.Option<Value>) =>
  Option.match(value, { onNone: () => ({}), onSome: (entry) => ({ [key]: entry }) });

/** An open grant has no end; an end that does not spell an instant is unavailable, never open. */
const grantEnd = (
  row: GrantRow,
): Effect.Effect<{ readonly effectiveTo?: DateTime.Utc }, CatalogSearchSourceUnavailable> =>
  Option.match(row.effectiveTo, {
    onNone: () => Effect.succeed({}),
    onSome: (text) =>
      Option.match(instantOf(text), {
        onNone: () => Effect.fail(inconsistent()),
        onSome: (effectiveTo) => Effect.succeed({ effectiveTo }),
      }),
  });

/** One current grant head joined to its exact decision; a missing decision fails the decode. */
const plainGrant = (tenantId: string, row: GrantRow) =>
  grantEnd(row).pipe(
    Effect.map((end) => ({
      effectiveFrom: Option.getOrNull(row.effectiveFrom.pipe(Option.flatMap(instantOf))),
      ...end,
      grantId: row.grantId,
      revision: Option.getOrNull(row.revision),
      state: !row.inWindow && Option.contains(row.state, 'GRANTED') ? 'REVOKED' : Option.getOrNull(row.state),
      target: {
        ...optionalField('attributeDefinitionId', row.attributeDefinitionId),
        field: row.field,
        ...optionalField('language', row.language),
        ...optionalField('memberVariantId', row.memberVariantId),
        resourceId: row.resourceId,
        resourceType: row.resourceType,
        scope: row.scope,
        tenantId,
      },
      use: row.use,
    })),
  );

/** Current heads joined to their exact decisions; a head without its decision is unavailable. */
const profileSnapshot = Effect.fn('Catalog.readCatalogSearchProfileSnapshot')(function* profileSnapshot(
  tenantId: string,
  grantRows: readonly unknown[],
  labelRows: readonly unknown[],
) {
  const [grants, labels] = yield* Effect.all(
    [
      Schema.decodeUnknownEffect(Schema.Array(GrantRowSchema))(grantRows),
      Schema.decodeUnknownEffect(Schema.Array(LabelRowSchema))(labelRows),
    ],
    sequential,
  ).pipe(Effect.mapError(inconsistent));
  const plainGrants = yield* Effect.forEach(grants, (row) => plainGrant(tenantId, row), sequential);
  const plainLabels = labels.map((row) => ({
    label: Option.getOrNull(row.label),
    labelId: row.labelId,
    locale: row.locale,
    resourceId: row.resourceId,
    resourceType: row.resourceType,
    revision: Option.getOrNull(row.revision),
    state: Option.getOrNull(row.state),
    tenantId,
  }));
  return yield* Schema.decodeUnknownEffect(DiscoveryAuthoritySnapshotSchema)(
    { grants: plainGrants, labels: plainLabels, tenantId },
    CATALOG_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.mapError(inconsistent));
});

// ---------------------------------------------------------------------------------------------
// Authority decisions

type Use = DiscoveryFieldUse;
type Decided = Effect.Success<ReturnType<typeof resolveDiscoveryFieldUse>>;
type GrantedDecision = typeof DiscoveryFieldGrantedSchema.Type;
const isGranted = Schema.is(DiscoveryFieldGrantedSchema);

interface Granted {
  readonly expiries: readonly DateTime.Utc[];
  readonly text: Option.Option<NonNullable<GrantedDecision['text']>>;
  readonly uses: readonly Use[];
}

const summarize = (decisions: readonly { readonly decision: Decided; readonly use: Use }[]): Granted => {
  const positive = decisions.flatMap(({ decision, use }) => (isGranted(decision) ? [{ decision, use }] : []));
  return {
    expiries: positive.flatMap(({ decision }) => (decision.validUntil === undefined ? [] : [decision.validUntil])),
    text: Option.fromNullishOr(positive.find(({ decision }) => decision.text !== undefined)?.decision.text),
    uses: positive.map(({ use }) => use),
  };
};

/** Every public use decided independently for one exact target; uses never imply one another. */
const decideUses = (profile: DiscoveryPublicProfile, request: Omit<DiscoveryFieldRequest, 'use'>) =>
  Effect.forEach(
    DiscoveryFieldUseSchema.literals,
    (use) => resolveDiscoveryFieldUse(profile, { ...request, use }).pipe(Effect.map((decision) => ({ decision, use }))),
    sequential,
  ).pipe(Effect.map(summarize), Effect.mapError(inconsistent));

const releasesText = (uses: readonly Use[]) => uses.includes(display) && uses.includes(match);

const publicUses = (uses: readonly Use[]): Option.Option<CatalogSearchPublicUses> =>
  uses.length === 0 ? Option.none() : Option.some(uses);

const grantedText = (decision: Granted) =>
  Option.match(decision.text, {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (text) =>
      decision.uses.length === 0
        ? Effect.succeed(Option.none())
        : Schema.decodeUnknownEffect(CatalogSearchGrantedTextSchema)(
            { locale: text.locale, revision: text.revision, text: text.text, uses: decision.uses },
            CATALOG_SEARCH_PARSE_OPTIONS,
          ).pipe(Effect.map(Option.some), Effect.mapError(inconsistent)),
  });

interface PageContext {
  readonly locale: CatalogSearchLocale;
  readonly profile: DiscoveryPublicProfile;
  readonly tenantId: string;
}

interface TargetDimensions {
  readonly attributeDefinitionId?: string;
  readonly language?: string;
  readonly memberVariantId?: string;
}

const fieldTarget = (
  context: PageContext,
  field: DiscoveryFieldTarget['field'],
  resource: { readonly resourceId: string; readonly resourceType: DiscoveryFieldTarget['resourceType'] },
  dimensions: TargetDimensions = {},
): DiscoveryFieldTarget => ({
  ...dimensions,
  field,
  resourceId: resource.resourceId,
  resourceType: resource.resourceType,
  scope: DISCOVERY_SCOPE,
  tenantId: context.tenantId,
});

const classificationFailure = (cause: unknown) =>
  new DiscoveryClassificationUnavailable({ cause, reason: 'PUBLIC_UNAVAILABLE' });

/** A Category's identity uses and, when its identity is public at all, its label granted in the page locale. */
const decideCategory = Effect.fn('Catalog.decideCatalogSearchCategory')(function* decideCategory(
  context: PageContext,
  categoryId: string,
) {
  const resource = { resourceId: categoryId, resourceType: categoryType } as const;
  const identity = yield* decideUses(context.profile, { target: fieldTarget(context, 'CATEGORY_IDENTITY', resource) });
  if (identity.uses.length === 0) {
    return Option.none();
  }
  const label = yield* decideUses(context.profile, {
    target: fieldTarget(context, 'CATEGORY_LABEL', resource, { language: context.locale }),
  });
  const text = yield* grantedText(label);
  return Option.some({ expiries: [...identity.expiries, ...label.expiries], text, uses: identity.uses });
});

const resolveCategory = (context: PageContext, categoryId: string) =>
  decideCategory(context, categoryId).pipe(
    Effect.map(Option.map(({ expiries, text, uses }) => ({ expiries, ...optionalField('label', text), uses }))),
  );

/**
 * Pinned category publication source for the classification reader: a category is published only by
 * its identity grant, and its label only by the label's own grant in exactly the page locale.
 */
const categoryPublication = (
  context: PageContext,
  cap: Option.Option<DateTime.Utc>,
  expiries: Map<string, readonly DateTime.Utc[]>,
): CategoryPublicationSource => ({
  locale: context.locale,
  resolve: (categoryId) =>
    resolveCategory(context, categoryId).pipe(
      Effect.tap((decision) =>
        Effect.sync(() => {
          if (Option.isSome(decision)) {
            expiries.set(categoryId, decision.value.expiries);
          }
        }),
      ),
      Effect.mapError(classificationFailure),
    ),
  tenantId: context.tenantId,
  ...optionalField('validUntil', cap),
});

// ---------------------------------------------------------------------------------------------
// Public Category search

const CategoryCandidateRowsSchema = Schema.Array(
  Schema.Struct({ categoryId: DiscoveryResourceIdSchema, label: Schema.String, position: Schema.Int }),
);
const isTargetLanguage = Schema.is(DiscoveryFieldTargetSchema.fields.language);
type CategoryCandidate = (typeof CategoryCandidateRowsSchema.Type)[number];

export interface PublicCategoryMatch {
  readonly categoryId: string;
  readonly title: string;
}

const releasedLabel = (label: CatalogSearchGrantedText) => releasesText(label.uses);

/** A Category the profile publishes: its identity granted DISPLAY, its label in the locale both DISPLAY and MATCH. */
const publishedCategoryTitle = (decision: Effect.Success<ReturnType<typeof decideCategory>>) =>
  decision.pipe(
    Option.filter(({ uses }) => uses.includes(display)),
    Option.flatMap(({ text }) => text),
    Option.filter(releasedLabel),
    Option.map((label) => label.text),
  );

/** The Category as a match when the profile publishes it. */
const publishedMatch = (context: PageContext, categoryId: string) =>
  decideCategory(context, categoryId).pipe(
    Effect.map((decision) =>
      Option.map(publishedCategoryTitle(decision), (title): PublicCategoryMatch => ({ categoryId, title })),
    ),
  );

/** Candidates read per page: a few more than asked, so a page usually holds enough published Categories. */
const candidatePageSize = (limit: number) => Math.max(limit * 4, 8);

/**
 * The ACTIVE Categories whose approved label in `locale` answers `query` by folded tokens (word prefixes only with
 * `wordPrefix`), best first, at most `limit`. A Category is answered only while Catalog's public discovery profile
 * publishes it (identity DISPLAY, label in `locale` DISPLAY and MATCH) at one database read instant, and its title is
 * that granted label. The database matches and ranks the labels; the profile is decided for one page of candidates at
 * a time, until `limit` published Categories are found or no candidate is left.
 */
export const readPublicCategoryMatches = Effect.fn('Catalog.readPublicCategoryMatches')(
  function* readPublicCategoryMatches(
    executor: CatalogSearchBasisExecutor,
    request: {
      readonly limit: number;
      readonly locale: CatalogSearchLocale;
      readonly query: string;
      readonly wordPrefix: boolean;
    },
  ) {
    const { limit, locale, query, wordPrefix } = request;
    const { tenantId } = executor.scope;
    if (!isTargetLanguage(locale)) {
      return [];
    }
    const pageSize = candidatePageSize(limit);
    const candidatePage = (offset: number) =>
      sourceRows<unknown>(
        executor,
        'category-candidates',
        categoryCandidatesStatement(tenantId, { limit: pageSize, locale, offset, query, wordPrefix }),
      ).pipe(
        Effect.flatMap((rows) =>
          Schema.decodeUnknownEffect(CategoryCandidateRowsSchema)(rows).pipe(Effect.mapError(inconsistent)),
        ),
        Effect.map((rows) => rows.toSorted((left, right) => left.position - right.position)),
      );
    const first = yield* candidatePage(0);
    if (first.length === 0) {
      return [];
    }
    const at = yield* captureCatalogSearchReadInstant(executor).pipe(Effect.mapError(storage));
    const basis = yield* readCatalogSearchBasis(executor, { at, locale, tenantId }).pipe(Effect.mapError(storage));
    /** The candidates of one page the profile publishes, decided in a fixed number of statements. */
    const publishedOf = Effect.fnUntraced(function* publishedOf(candidates: readonly CategoryCandidate[]) {
      const statements = categoryAuthorityStatements(
        tenantId,
        locale,
        candidates.map(({ categoryId }) => categoryId),
        at,
      );
      const [grantRows, labelRows] = yield* Effect.all(
        [
          sourceRows<unknown>(executor, 'category-grants', statements.grants),
          sourceRows<unknown>(executor, 'category-label-heads', statements.labels),
        ],
        sequential,
      );
      const snapshot = yield* profileSnapshot(tenantId, grantRows, labelRows);
      const profile = yield* readDiscoveryPublicProfile(snapshot, basis, at).pipe(Effect.mapError(inconsistent));
      const context: PageContext = { locale, profile, tenantId };
      // Deciding a Category is a lookup in the profile read above; no statement runs per Category.
      const decided = yield* Effect.forEach(
        candidates,
        ({ categoryId }) => publishedMatch(context, categoryId),
        sequential,
      );
      return decided.flatMap(Option.toArray);
    });
    type PageError = Effect.Error<ReturnType<typeof publishedOf>>;
    /** Decides `candidates`, then reads the next page only while fewer than `limit` are published. */
    const collect = (
      candidates: readonly CategoryCandidate[],
      offset: number,
      found: readonly PublicCategoryMatch[],
    ): Effect.Effect<readonly PublicCategoryMatch[], PageError> =>
      publishedOf(candidates).pipe(
        Effect.flatMap((published) => {
          const matches = [...found, ...published];
          const next = offset + pageSize;
          return matches.length >= limit || candidates.length < pageSize
            ? Effect.succeed(matches)
            : candidatePage(next).pipe(
                Effect.flatMap((page) => (page.length === 0 ? Effect.succeed(matches) : collect(page, next, matches))),
              );
        }),
      );
    const matches = yield* collect(first, 0, []);
    return matches.slice(0, limit);
  },
);

interface GrantRecord {
  readonly field: string;
  readonly resourceId: string;
  readonly uses: readonly Use[];
}

const brandSource = (head: Head): readonly Schema.Json[] =>
  Option.match(head.brandClaim, {
    onNone: () => [],
    onSome: (claim) => [
      {
        brandHeadRevision: Option.getOrNull(head.brandHeadRevision),
        brandId: Option.getOrNull(head.brandId),
        brandLifecycle: Option.getOrNull(head.brandLifecycle),
        claim,
        revision: Option.getOrNull(head.brandRevision),
      },
    ],
  });

/**
 * Assigned, confirmed unbranded, unknown and withheld stay four statements. An assigned ACTIVE brand
 * is published only by its identity grant, its label only by the label's own grant. No grant target
 * exists for a confirmed-unbranded claim, so it is withheld.
 */
const brandClaim = Effect.fn('Catalog.publishCatalogSearchBrand')(function* brandClaim(
  context: PageContext,
  head: Head,
) {
  const kind = Option.getOrElse(head.brandClaim, () => unknownBrand);
  const withheld = { claim: { kind: kind === unknownBrand ? unknownBrand : 'WITHHELD' }, expiries: [], grants: [] };
  const assignment = Option.all({
    brandId: head.brandId,
    lifecycle: head.brandLifecycle.pipe(Option.filter((lifecycle) => lifecycle === active)),
    revision: head.brandRevision,
  });
  if (kind !== 'BRANDED' || Option.isNone(assignment)) {
    return withheld;
  }
  const { brandId, revision } = assignment.value;
  const resource = { resourceId: brandId, resourceType: brandType } as const;
  const identity = yield* decideUses(context.profile, { target: fieldTarget(context, 'BRAND_IDENTITY', resource) });
  if (identity.uses.length === 0) {
    return withheld;
  }
  const label = yield* decideUses(context.profile, {
    target: fieldTarget(context, 'BRAND_LABEL', resource, { language: context.locale }),
  });
  const text = yield* grantedText(label);
  const grants: readonly GrantRecord[] = [
    { field: 'BRAND_IDENTITY', resourceId: brandId, uses: identity.uses },
    { field: 'BRAND_LABEL', resourceId: brandId, uses: label.uses },
  ];
  return {
    claim: {
      brandRef: ref(brandType, brandId, context.tenantId),
      kind: 'ASSIGNED',
      ...optionalField('label', text),
      revision,
      uses: identity.uses,
    },
    expiries: [...identity.expiries, ...label.expiries],
    grants,
  };
});

// ---------------------------------------------------------------------------------------------
// Members and codes

type MemberAssembly = ReturnType<typeof assembleCatalogSearchMembers>;
type MemberProduct = Extract<MemberAssembly, { readonly status: typeof verified }>['products'][number];
type VerifiedMembers = Extract<MemberProduct, { readonly status: typeof verified }>;
type PrivateMember = VerifiedMembers['members'][number];
type PrivateAxis = PrivateMember['axes'][number];

interface PublishedMember {
  readonly expiries: readonly DateTime.Utc[];
  readonly grants: readonly GrantRecord[];
  readonly member: CatalogSearchRecordedMember;
}

/** Attribute items store no actual language and no unit-revision binding on the axis path. */
const axisValue = ({ controlledRevision, value }: PrivateAxis['values'][number]) =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTROLLED: (entry) =>
        Option.fromNullishOr(controlledRevision).pipe(
          Option.map((revision) => ({ kind: entry.kind, revision, valueRef: entry.valueRef })),
        ),
      MEASUREMENT: () => Option.none(),
      SPECIAL: (entry) => Option.some({ kind: entry.kind, state: entry.state }),
      TEXT: () => Option.none(),
    }),
  );

/** An axis is published whole or not at all, and only by its own grant on this member. */
const publishAxis = Effect.fn('Catalog.publishCatalogSearchAxis')(function* publishAxis(
  context: PageContext,
  member: PrivateMember,
  axis: PrivateAxis,
) {
  const values = Option.all(axis.values.map(axisValue));
  if (Option.isNone(values) || values.value.length === 0) {
    return [];
  }
  const { attributeDefinitionId, definitionRevision } = axis.selection;
  const decision = yield* decideUses(context.profile, {
    target: fieldTarget(
      context,
      'VARIANT_AXIS_VALUE',
      { resourceId: member.variantId, resourceType: DISCOVERY_VARIANT_TYPE },
      { attributeDefinitionId, memberVariantId: member.variantId },
    ),
    valueLanguage: 'NONLINGUISTIC',
  });
  return decision.uses.length === 0
    ? []
    : [
        {
          axis: {
            definitionRef: ref(attributeDefinitionType, attributeDefinitionId, context.tenantId),
            definitionRevision,
            values: values.value.map((value) => ({ uses: decision.uses, value })),
          },
          expiries: decision.expiries,
          grant: { field: 'VARIANT_AXIS_VALUE', resourceId: attributeDefinitionId, uses: decision.uses },
        },
      ];
});

const grantedEntry = (text: string | null, uses: readonly Use[]) =>
  text === null || uses.length === 0 ? Option.none() : Option.some({ text, uses });

const localizedMemberFacts = (member: PrivateMember, usesFor: (field: string) => readonly Use[]) => {
  const { localized } = member;
  if (localized === null) {
    return {};
  }
  const name = grantedEntry(localized.name, usesFor('VARIANT_TITLE'));
  const description = grantedEntry(localized.description, usesFor('VARIANT_DESCRIPTION'));
  return Option.isNone(name) && Option.isNone(description)
    ? {}
    : {
        localized: {
          ...optionalField('description', description),
          locale: localized.locale,
          ...optionalField('name', name),
          revision: localized.revision,
        },
      };
};

/**
 * One recorded member as the public view may carry it: present only by its identity grant, with its
 * localized texts, package roles and axes each present only by their own grants. Codes and values
 * are attached later from their own readers.
 */
const publishMember = Effect.fn('Catalog.publishCatalogSearchMember')(function* publishMember(
  context: PageContext,
  member: PrivateMember,
) {
  const decisions = yield* resolveCatalogSearchMemberGrants(
    (request) => resolveDiscoveryFieldUse(context.profile, request),
    member,
  ).pipe(Effect.mapError(inconsistent));
  const positive = decisions.filter(({ decision }) => isGranted(decision));
  const usesFor = (field: string, resourceId?: string) =>
    positive.flatMap(({ target, use }) =>
      target.field === field && (resourceId === undefined || target.resourceId === resourceId) ? [use] : [],
    );
  const identityUses = usesFor('VARIANT_IDENTITY');
  if (identityUses.length === 0) {
    return Option.none<PublishedMember>();
  }
  const packages = member.packages.flatMap((entry) => {
    const uses = usesFor('PACKAGE_ROLE', entry.definitionRef.resourceId);
    return uses.length === 0 ? [] : [{ ...entry, uses }];
  });
  const axes = (yield* Effect.forEach(member.axes, (axis) => publishAxis(context, member, axis), sequential)).flat();
  const recorded = yield* Schema.decodeUnknownEffect(CatalogSearchRecordedMemberSchema)(
    {
      axes: axes.map(({ axis }) => axis),
      codes: [],
      effectiveValues: [],
      identityUses,
      lifecycle: active,
      ...localizedMemberFacts(member, usesFor),
      packages,
      productRef: productRefOf(member.tenantId, member.productId),
      revision: member.revision,
      variantRef: ref(DISCOVERY_VARIANT_TYPE, member.variantId, member.tenantId),
    },
    CATALOG_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.mapError(inconsistent));
  const byTarget = Map.groupBy(positive, ({ target }) => `${target.field}/${target.resourceId}`);
  const grants: readonly GrantRecord[] = [
    ...Array.from(byTarget.values(), (entries) => ({
      field: entries[0]?.target.field ?? '',
      resourceId: entries[0]?.target.resourceId ?? '',
      uses: entries.map(({ use }) => use),
    })),
    ...axes.map(({ grant }) => grant),
  ];
  return Option.some<PublishedMember>({
    expiries: [
      ...positive.flatMap(({ decision }) =>
        isGranted(decision) && decision.validUntil !== undefined ? [decision.validUntil] : [],
      ),
      ...axes.flatMap(({ expiries }) => expiries),
    ],
    grants,
    member: recorded,
  });
});

type CodeFamily = typeof gtin | typeof sku;
type FamilyCodeRow = CatalogSearchCodeRow & { readonly family: CodeFamily };
const memberKey = (productId: string, variantId: string) => `${productId}/${variantId}`;
const codeKey = (family: CodeFamily, row: CatalogSearchCodeRow) =>
  [family, row.productId, row.variantId, row.packageDefinitionId ?? '', row.code].join('/');

const codeTarget = (context: PageContext, row: FamilyCodeRow) =>
  fieldTarget(
    context,
    row.family,
    row.packageDefinitionId === null
      ? { resourceId: row.variantId, resourceType: DISCOVERY_VARIANT_TYPE }
      : { resourceId: row.packageDefinitionId, resourceType: packageType },
    { memberVariantId: row.variantId },
  );

// ---------------------------------------------------------------------------------------------
// One page of facts

interface FactRows {
  readonly closure: readonly unknown[];
  readonly fence: readonly unknown[];
  readonly grants: readonly unknown[];
  readonly gtins: readonly CatalogSearchCodeRow[];
  readonly labels: readonly unknown[];
  readonly members: CatalogSearchMemberRows;
  readonly productIds: readonly string[];
  readonly skus: readonly CatalogSearchSkuRow[];
  readonly values: CatalogSearchValueRows;
}

type MemberRow<Family extends keyof CatalogSearchMemberRows> = CatalogSearchMemberRows[Family][number];
type ValueRow<Family extends keyof CatalogSearchValueRows> = CatalogSearchValueRows[Family][number];

/** Classification statements on the page executor, each marked with its family. */
const classificationRunner =
  (executor: CatalogSearchBasisExecutor): ClassificationStatementRunner<CatalogSearchSourceUnavailable> =>
  (statement, family) =>
    sourceRows<unknown>(executor, family, statement);

/**
 * The fixed set statements of one page, in one order, all on the one captured read instant `at`:
 * the classification fence (share-locked before its closure, as its reader requires) and closure,
 * the profile heads, then the member, code and value families.
 */
const readFactRows = Effect.fn('Catalog.readCatalogSearchFactRows')(function* readFactRows(
  executor: CatalogSearchBasisExecutor,
  input: { readonly at: DateTime.Utc; readonly locale: string; readonly productIds: readonly string[] },
) {
  const { tenantId } = executor.scope;
  const { at, locale } = input;
  const { productIds } = input;
  const [grants, labels] = yield* Effect.all(
    [
      sourceRows<unknown>(executor, 'profile.grants', grantStatement(tenantId, locale, productIds, at)),
      sourceRows<unknown>(executor, 'profile.labels', labelStatement(tenantId, locale, productIds)),
    ],
    sequential,
  );
  const page = { asOf: at, locale, productIds, tenantId };
  const member = catalogSearchMemberStatements(page);
  const value = catalogSearchValueStatements(page);
  const code = catalogSearchCodeStatements({ productIds, tenantId });
  const classificationPage = { productIds, tenantId };
  // The fence lock comes first; the bounded closure statements run after it on the same executor.
  const [fence, closure] = yield* Effect.all(
    [
      sourceRows<unknown>(
        executor,
        'classifications.fence',
        catalogSearchClassificationStatements(classificationPage).fence,
      ),
      readCatalogSearchClassificationClosure(classificationPage, classificationRunner(executor)).pipe(
        Effect.mapError((error) =>
          Schema.is(DiscoveryClassificationUnavailable)(error) ? inconsistent(error) : error,
        ),
      ),
    ],
    sequential,
  );
  const families = yield* Effect.all(
    {
      gtins: sourceRows<CatalogSearchCodeRow>(executor, 'codes.gtins', code.gtins),
      members: Effect.all(
        {
          allowances: sourceRows<MemberRow<'allowances'>>(executor, 'members.allowances', member.allowances),
          axes: sourceRows<MemberRow<'axes'>>(executor, 'members.axes', member.axes),
          axisHeads: sourceRows<MemberRow<'axisHeads'>>(executor, 'members.axisHeads', member.axisHeads),
          localized: sourceRows<MemberRow<'localized'>>(executor, 'members.localized', member.localized),
          packages: sourceRows<MemberRow<'packages'>>(executor, 'members.packages', member.packages),
          values: sourceRows<MemberRow<'values'>>(executor, 'members.values', member.values),
          variants: sourceRows<MemberRow<'variants'>>(executor, 'members.variants', member.variants),
        },
        sequential,
      ),
      skus: sourceRows<CatalogSearchSkuRow>(executor, 'codes.skus', code.skus),
      values: Effect.all(
        {
          rules: sourceRows<ValueRow<'rules'>>(executor, 'values.rules', value.rules),
          sets: sourceRows<ValueRow<'sets'>>(executor, 'values.sets', value.sets),
          units: sourceRows<ValueRow<'units'>>(executor, 'values.units', value.units),
          variants: sourceRows<ValueRow<'variants'>>(executor, 'values.variants', value.variants),
        },
        sequential,
      ),
    },
    sequential,
  );
  const rows: FactRows = { ...families, closure, fence, grants, labels, productIds };
  return rows;
});

interface PageFacts {
  readonly basisCap: Option.Option<DateTime.Utc>;
  readonly categories: ReadonlyMap<string, CatalogSearchPublicClassification>;
  readonly categoryExpiries: ReadonlyMap<string, readonly DateTime.Utc[]>;
  readonly codeExpiries: ReadonlyMap<string, readonly DateTime.Utc[]>;
  readonly codeGrants: ReadonlyMap<string, readonly GrantRecord[]>;
  readonly codes: ReadonlyMap<string, readonly CatalogSearchCode[]>;
  readonly context: PageContext;
  readonly members: ReadonlyMap<string, MemberProduct>;
  readonly published: ReadonlyMap<string, readonly PublishedMember[]>;
  readonly rows: FactRows;
  readonly values: Effect.Success<ReturnType<typeof assembleCatalogSearchValues>>;
}

const familyCodes = (rows: FactRows): readonly FamilyCodeRow[] => [
  ...rows.skus.map((row): FamilyCodeRow => ({ ...row, family: sku })),
  ...rows.gtins.map((row): FamilyCodeRow => ({ ...row, family: gtin })),
];

const publishMembers = (context: PageContext, verifiedProducts: readonly MemberProduct[]) =>
  Effect.forEach(
    verifiedProducts.flatMap((entry) => (entry.status === verified ? [entry] : [])),
    (entry) =>
      Effect.forEach(entry.members, (member) => publishMember(context, member), sequential).pipe(
        Effect.map((list) => [entry.productId, list.flatMap(Option.toArray)] as const),
      ),
    sequential,
  ).pipe(Effect.map((entries) => new Map(entries)));

/** Codes are attached only to published members, each by its own grant on its exact target. */
const assembleCodes = Effect.fn('Catalog.assembleCatalogSearchSourceCodes')(function* assembleCodes(
  context: PageContext,
  rows: FactRows,
  published: ReadonlyMap<string, readonly PublishedMember[]>,
) {
  const codeRows = familyCodes(rows);
  const publishedMembers = [...published.values()].flat().map(({ member }) => member);
  const publishedKeys = new Set(
    publishedMembers.map(({ productRef, variantRef }) => memberKey(productRef.resourceId, variantRef.resourceId)),
  );
  const decided = yield* Effect.forEach(
    codeRows.filter((row) => publishedKeys.has(memberKey(row.productId, row.variantId))),
    (row) =>
      decideUses(context.profile, { target: codeTarget(context, row) }).pipe(
        Effect.map((decision) => ({ decision, row })),
      ),
    sequential,
  );
  const uses = new Map(decided.map(({ decision, row }) => [codeKey(row.family, row), decision.uses] as const));
  const assembled = yield* assembleCatalogSearchCodes({
    grant: (family, row) => Option.getOrUndefined(publicUses(uses.get(codeKey(family, row)) ?? [])),
    gtins: rows.gtins,
    members: publishedMembers,
    productIds: rows.productIds,
    skus: rows.skus,
    tenantId: context.tenantId,
  }).pipe(Effect.mapError(inconsistent));
  const byProduct = Map.groupBy(
    decided.filter(({ decision }) => decision.uses.length > 0),
    ({ row }) => row.productId,
  );
  return {
    codes: new Map(assembled.map(({ codes, productId, variantId }) => [memberKey(productId, variantId), codes])),
    expiries: new Map(
      Array.from(byProduct, ([id, entries]) => [id, entries.flatMap(({ decision }) => decision.expiries)] as const),
    ),
    grants: new Map(
      Array.from(
        byProduct,
        ([id, entries]) =>
          [
            id,
            entries.map(({ decision, row }) => ({
              field: row.family,
              resourceId: row.packageDefinitionId ?? row.variantId,
              uses: decision.uses,
            })),
          ] as const,
      ),
    ),
  };
});

/** Assembles every family of the page from the rows read on one basis. */
const assembleFacts = Effect.fn('Catalog.assembleCatalogSearchFacts')(function* assembleFacts(
  input: { readonly at: DateTime.Utc; readonly basis: CatalogSearchBasis },
  rows: FactRows,
) {
  const { at, basis } = input;
  const { tenantId } = basis;
  const page = { asOf: at, locale: basis.locale, productIds: rows.productIds, tenantId };
  const snapshot = yield* profileSnapshot(tenantId, rows.grants, rows.labels);
  const profile = yield* readDiscoveryPublicProfile(snapshot, basis, at).pipe(Effect.mapError(inconsistent));
  const context: PageContext = { locale: basis.locale, profile, tenantId };
  const basisCap = Option.fromUndefinedOr(basis.nextBoundary).pipe(
    Option.flatMap((edge) => instantOf(`${edge.slice(0, 23)}Z`)),
  );
  const categoryExpiries = new Map<string, readonly DateTime.Utc[]>();
  const classification = yield* assembleDiscoveryClassifications(
    { productIds: rows.productIds, tenantId },
    rows.fence,
    rows.closure,
    categoryPublication(context, basisCap, categoryExpiries),
  ).pipe(Effect.mapError(inconsistent));
  const memberAssembly = assembleCatalogSearchMembers(page, rows.members);
  if (classification.public === undefined || memberAssembly.status !== verified) {
    return yield* inconsistent();
  }
  const published = yield* publishMembers(context, memberAssembly.products);
  const { codes, values } = yield* Effect.all(
    {
      codes: assembleCodes(context, rows, published),
      values: assembleCatalogSearchValues(page, rows.values, profile).pipe(Effect.mapError(inconsistent)),
    },
    sequential,
  );
  const facts: PageFacts = {
    basisCap,
    categories: classification.public,
    categoryExpiries: new Map(
      [...classification.owner].map(
        ([id, entry]) =>
          [
            id,
            [...entry.directCategories, ...entry.ancestors.map(({ ancestorRef }) => ancestorRef)].flatMap(
              ({ resourceId }) => categoryExpiries.get(resourceId) ?? [],
            ),
          ] as const,
      ),
    ),
    codeExpiries: codes.expiries,
    codeGrants: codes.grants,
    codes: codes.codes,
    context,
    members: new Map(memberAssembly.products.map((entry) => [entry.productId, entry] as const)),
    published,
    rows,
    values,
  };
  return facts;
});

// ---------------------------------------------------------------------------------------------
// Rows

interface Presentation {
  readonly description: Option.Option<string>;
  readonly name: string;
  readonly revision: number;
}

const setLocalized = (head: Head) =>
  Option.all({
    revision: head.localizedRevision,
    state: head.localizedState.pipe(Option.filter((state) => state === set)),
  });

/** The exact-locale title head of an ACTIVE Product, when it has one. */
const presentationOf = (identity: Identity, head: Head): Option.Option<Presentation> =>
  identity.lifecycle === active
    ? Option.all({ localized: setLocalized(head), name: head.name }).pipe(
        Option.map(({ localized, name }) => ({ description: head.description, name, revision: localized.revision })),
      )
    : Option.none();

const localizedHead = (head: Head) =>
  Option.match(setLocalized(head), {
    onNone: () => ({ state: 'ESTABLISHED_ABSENT' }),
    onSome: ({ revision }) => ({ revision, state: present }),
  });

const omitted = (tenantId: string, identity: Identity, head: Head, reason: string) => ({
  _tag: 'NOT_CANDIDATE',
  lifecycle: identity.lifecycle,
  productRef: productRefOf(tenantId, identity.productId),
  reason,
  vector: { localized: localizedHead(head), product: identity.revision },
});

const omissionReason = (identity: Identity, head: Head): string => {
  if (identity.lifecycle !== active) {
    return 'PRODUCT_NOT_ACTIVE';
  }
  return Option.isSome(setLocalized(head)) ? 'TITLE_ABSENT' : 'LOCALIZED_FACTS_ABSENT';
};

const oversizeRow = (tenantId: string, productId: string) => ({
  _tag: oversizeTag,
  productRef: productRefOf(tenantId, productId),
});

const notFoundRow = (tenantId: string, productId: string) => ({
  _tag: 'NOT_FOUND',
  productRef: productRefOf(tenantId, productId),
});

const familyVector = Effect.fn('Catalog.digestCatalogSearchFamily')(function* familyVector(
  name: string,
  source: readonly Schema.Json[],
  published: Schema.Json,
  publishedCount: number,
) {
  const ordered = yield* sortedCanonically(source);
  const digest = yield* digestOf(`family:${name}`, { published, source: ordered });
  return { digest, state: source.length > 0 || publishedCount > 0 ? present : 'ESTABLISHED_EMPTY' };
});

const earliest = (instants: readonly DateTime.Utc[]): Option.Option<DateTime.Utc> =>
  Option.fromNullishOr(instants.toSorted(DateTime.Order)[0]);

/**
 * Core's logical envelope of one row: at most `CATALOG_SEARCH_MAX_MEMBERS` indexed members and,
 * independently, `CATALOG_SEARCH_MAX_CODES` indexed codes over all of them. Categories, paths,
 * values, texts and bytes are never counted; a Product outside the envelope is identified, not cut.
 */
const withinRowEnvelope = (variants: readonly CatalogSearchRecordedMember[]): boolean =>
  variants.length <= CATALOG_SEARCH_MAX_MEMBERS &&
  variants.reduce((count, { codes }) => count + codes.length, 0) <= CATALOG_SEARCH_MAX_CODES;

interface CandidateParts {
  readonly brand: Effect.Success<ReturnType<typeof brandClaim>>;
  readonly categories: CatalogSearchPublicClassification;
  readonly description: Option.Option<Granted>;
  readonly head: Head;
  readonly identity: Identity;
  readonly members: VerifiedMembers;
  readonly presentation: Presentation;
  readonly productValues: readonly CatalogSearchPublicValue[];
  readonly published: readonly PublishedMember[];
  readonly title: Granted;
  readonly variants: readonly CatalogSearchRecordedMember[];
}

const ofProduct = <Row extends { readonly productId: string }>(rows: readonly Row[], productId: string) =>
  rows.filter((row) => row.productId === productId);

/** Owner heads of every family of one Product, the sources its family digests cover. */
const familySources = (facts: PageFacts, parts: CandidateParts) => {
  const { productId } = parts.identity;
  const { values } = facts.rows;
  const attributes: readonly Schema.Json[] = [
    ...ofProduct(values.rules, productId).map((rule) => ({
      attributeDefinitionId: rule.attributeDefinitionId,
      definitionRevision: rule.definitionRevision,
      typeRevision: rule.typeRevision,
    })),
    ...ofProduct(values.sets, productId).map(({ revision, setId, state }) => ({ revision, setId, state })),
  ];
  const codes: readonly Schema.Json[] = ofProduct(familyCodes(facts.rows), productId).map(
    ({ code, family, packageDefinitionId, revision, state, variantId }) => ({
      code,
      family,
      packageDefinitionId,
      revision,
      state,
      variantId,
    }),
  );
  const units: readonly Schema.Json[] = ofProduct(values.units, productId).map(
    ({ attributeDefinitionId, revision, unitRevision, unitSymbol }) => ({
      attributeDefinitionId,
      revision,
      unitRevision,
      unitSymbol,
    }),
  );
  const members: readonly Schema.Json[] = parts.members.members.map(({ revision, variantId }) => ({
    revision,
    variantId,
  }));
  const packages: readonly Schema.Json[] = parts.members.members.flatMap(({ packages: list, variantId }) =>
    list.map((entry) => ({
      contentRevision: entry.contentRevision,
      definitionId: entry.definitionRef.resourceId,
      role: entry.role,
      roleRevision: entry.role === 'SELECTABLE_OPTION' ? entry.roleRevision : null,
      variantId,
    })),
  );
  return { attributes, codes, members, packages, units };
};

/** Every decision that granted a use to a fact of this Product. */
const grantsOf = (facts: PageFacts, parts: CandidateParts): readonly Schema.Json[] => {
  const { productId } = parts.identity;
  const records: readonly GrantRecord[] = [
    { field: DISCOVERY_PRODUCT_TITLE, resourceId: productId, uses: parts.title.uses },
    ...Option.match(parts.description, {
      onNone: () => [],
      onSome: ({ uses }) => [{ field: DISCOVERY_PRODUCT_DESCRIPTION, resourceId: productId, uses }],
    }),
    ...parts.brand.grants,
    ...parts.published.flatMap((entry) => entry.grants),
    ...(facts.codeGrants.get(productId) ?? []),
  ];
  return records.flatMap(({ field, resourceId, uses }) =>
    uses.length === 0 ? [] : [{ field, resourceId, uses: [...uses] }],
  );
};

/** Source heads and published facts of every family, digested into the source vector. */
const vectorOf = Effect.fn('Catalog.digestCatalogSearchVector')(function* vectorOf(
  facts: PageFacts,
  parts: CandidateParts,
) {
  const allValues = [...parts.productValues, ...parts.variants.flatMap(({ effectiveValues }) => effectiveValues)];
  const measured = allValues.filter(({ value }) => value.kind === 'MEASUREMENT');
  const allCodes = parts.variants.flatMap(({ codes }) => codes);
  const allPackages = parts.variants.flatMap(({ packages }) => packages);
  const brandFacts = parts.brand.claim.kind === unknownBrand ? [] : [parts.brand.claim];
  const sources = familySources(facts, parts);
  const grants = grantsOf(facts, parts);
  const published = yield* Effect.all(
    {
      attributes: encodeValues(allValues),
      brand: Effect.forEach(brandFacts, (claim) => encodeBrand(claim), sequential),
      codes: encodeCodes(allCodes),
      measured: encodeValues(measured),
      members: encodeMembers(parts.variants),
      packages: encodePackages(allPackages),
    },
    sequential,
  ).pipe(Effect.mapError(inconsistent));
  return yield* Effect.all(
    {
      attributes: familyVector('attributes', sources.attributes, published.attributes, allValues.length),
      brand: familyVector('brand', brandSource(parts.head), published.brand, brandFacts.length),
      classification: Effect.succeed(parts.categories.revision),
      codes: familyVector('codes', sources.codes, published.codes, allCodes.length),
      localized: Effect.succeed({ revision: parts.presentation.revision, state: present }),
      measurementUnits: familyVector('measurementUnits', sources.units, published.measured, measured.length),
      members: familyVector('members', sources.members, published.members, parts.variants.length),
      packages: familyVector('packages', sources.packages, published.packages, allPackages.length),
      product: Effect.succeed(parts.identity.revision),
      publicFields: familyVector('publicFields', grants, null, grants.length),
    },
    sequential,
  );
});

/** The nearest instant at which any fact the family readers published stops being current. */
const validUntilOf = (facts: PageFacts, parts: CandidateParts) =>
  Option.match(
    earliest([
      ...parts.title.expiries,
      ...Option.match(parts.description, { onNone: () => [], onSome: ({ expiries }) => expiries }),
      ...parts.brand.expiries,
      ...parts.published.flatMap(({ expiries }) => expiries),
      ...(facts.codeExpiries.get(parts.identity.productId) ?? []),
      ...Option.toArray(facts.basisCap),
      ...(facts.categoryExpiries.get(parts.identity.productId) ?? []),
      ...Option.toArray(Option.fromNullishOr(parts.members.nextPackageBoundary)),
    ]),
    {
      onNone: () => ({ kind: 'UNBOUNDED' }),
      onSome: (instant) => ({ at: DateTime.formatIso(instant), kind: 'BOUNDED' }),
    },
  );

/**
 * The candidate and its digest over the entire document. Response assembly checks the wire budget.
 */
const documentOf = Effect.fn('Catalog.assembleCatalogSearchDocument')(function* documentOf(
  facts: PageFacts,
  parts: CandidateParts,
) {
  const { locale, tenantId } = facts.context;
  const { productId } = parts.identity;
  const vector = yield* vectorOf(facts, parts);
  const text = (body: string, uses: readonly Use[]) => ({
    locale,
    revision: parts.presentation.revision,
    text: body,
    uses,
  });
  const description = parts.description.pipe(
    Option.flatMap(({ uses }) =>
      releasesText(uses) ? parts.presentation.description.pipe(Option.map((body) => text(body, uses))) : Option.none(),
    ),
  );
  const provisional = yield* Schema.decodeUnknownEffect(CatalogSearchCandidateSchema)(
    {
      _tag: 'CANDIDATE',
      brand: parts.brand.claim,
      categories: parts.categories,
      ...optionalField('description', description),
      docDigest: pendingDigest,
      lifecycle: active,
      locale,
      productRef: productRefOf(tenantId, productId),
      productValues: parts.productValues,
      title: text(parts.presentation.name, parts.title.uses),
      validUntil: validUntilOf(facts, parts),
      variants: parts.variants,
      vector,
    },
    CATALOG_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.mapError(inconsistent));
  const encoded = yield* encodeCandidate(provisional).pipe(Effect.mapError(inconsistent));
  const docDigest = yield* digestOf('document', encoded);
  return { ...provisional, docDigest };
});

const decideText = (
  context: PageContext,
  field: typeof DISCOVERY_PRODUCT_DESCRIPTION | typeof DISCOVERY_PRODUCT_TITLE,
  productId: string,
  revision: number,
  text: string,
) => {
  const target = fieldTarget(
    context,
    field,
    { resourceId: productId, resourceType: DISCOVERY_PRODUCT_TYPE },
    { language: context.locale },
  );
  return decideUses(context.profile, { fact: { locale: context.locale, revision, state: set, target, text }, target });
};

const partsOf = Effect.fn('Catalog.assembleCatalogSearchParts')(function* partsOf(
  facts: PageFacts,
  base: Pick<CandidateParts, 'categories' | 'head' | 'identity' | 'members' | 'presentation' | 'title'>,
) {
  const { context } = facts;
  const { productId } = base.identity;
  const { description, revision } = base.presentation;
  const decided = yield* Effect.all(
    {
      brand: brandClaim(context, base.head),
      description: Option.match(description, {
        onNone: () => Effect.succeed(Option.none<Granted>()),
        onSome: (body) =>
          decideText(context, DISCOVERY_PRODUCT_DESCRIPTION, productId, revision, body).pipe(Effect.map(Option.some)),
      }),
    },
    sequential,
  );
  const published = facts.published.get(productId) ?? [];
  const variants: readonly CatalogSearchRecordedMember[] = published.map(({ member }) => ({
    ...member,
    codes: facts.codes.get(memberKey(productId, member.variantRef.resourceId)) ?? [],
    effectiveValues: facts.values.variantValues.get(member.variantRef.resourceId) ?? [],
  }));
  const parts: CandidateParts = {
    ...base,
    ...decided,
    productValues: facts.values.productValues.get(productId) ?? [],
    published,
    variants,
  };
  return parts;
});

/**
 * One enumerated, presentable Product: a CANDIDATE whose every fact is present only by its owner
 * grant, an OVERSIZE row when a family or the encoding exceeds its bound, or NOT_CANDIDATE when the
 * title is withheld.
 */
const candidateRow = Effect.fn('Catalog.assembleCatalogSearchCandidate')(function* candidateRow(
  facts: PageFacts,
  identity: Identity,
  head: Head,
  presentation: Presentation,
) {
  const { tenantId } = facts.context;
  const { productId } = identity;
  const title = yield* decideText(
    facts.context,
    DISCOVERY_PRODUCT_TITLE,
    productId,
    presentation.revision,
    presentation.name,
  );
  if (!releasesText(title.uses)) {
    return omitted(tenantId, identity, head, presentationWithheld);
  }
  const members = facts.members.get(productId);
  const categories = facts.categories.get(productId);
  if (members?.status !== verified || categories === undefined) {
    return yield* inconsistent();
  }
  const parts = yield* partsOf(facts, { categories, head, identity, members, presentation, title });
  if (!withinRowEnvelope(parts.variants)) {
    return oversizeRow(tenantId, productId);
  }
  return yield* documentOf(facts, parts);
});

type RowDraft =
  | Effect.Success<ReturnType<typeof candidateRow>>
  | ReturnType<typeof notFoundRow>
  | ReturnType<typeof omitted>;

const rowFor = (
  tenantId: string,
  attestsTitle: boolean,
  facts: Option.Option<PageFacts>,
  heads: ReadonlyMap<string, Head>,
  identity: Identity,
): Effect.Effect<RowDraft, CatalogSearchSourceUnavailable> => {
  const head = heads.get(identity.productId);
  if (head === undefined) {
    return Effect.fail(inconsistent());
  }
  const presentation = presentationOf(identity, head);
  if (Option.isNone(presentation)) {
    return Effect.succeed(omitted(tenantId, identity, head, omissionReason(identity, head)));
  }
  if (!attestsTitle) {
    return Effect.succeed(omitted(tenantId, identity, head, presentationWithheld));
  }
  return Option.match(facts, {
    onNone: () => Effect.fail(inconsistent()),
    onSome: (page) => candidateRow(page, identity, head, presentation.value),
  });
};

// ---------------------------------------------------------------------------------------------
// The build read

interface BuildPlan {
  readonly afterProductId?: string;
  readonly expected?: CatalogSearchBasis;
  readonly fromPart?: number;
  readonly limit: number;
  readonly locale: CatalogSearchLocale;
  readonly refs?: readonly string[];
}

type BuildRequest = Exclude<CatalogSearchSourceRequest, { readonly _tag: 'IMPACT_SINCE' }>;

const planFor = (request: BuildRequest, tenantId: string): Option.Option<BuildPlan> =>
  Match.value(request).pipe(
    Match.tag('ROOT', ({ limit, locale }) => Option.some<BuildPlan>({ limit, locale })),
    Match.tag('AFTER', ({ afterProductId, basis, limit }) =>
      catalogSearchBasisBelongsToTenant(basis, tenantId)
        ? Option.some<BuildPlan>({ afterProductId, expected: basis, limit, locale: basis.locale })
        : Option.none(),
    ),
    Match.tag('BY_REFS', ({ locale, productRefs }) =>
      productRefs.every((productRef) => productRef.tenantId === tenantId)
        ? Option.some<BuildPlan>({
            limit: productRefs.length,
            locale,
            refs: productRefs.map(({ resourceId }) => resourceId),
          })
        : Option.none(),
    ),
    Match.tag('PARTS_FROM', ({ basis, fromPart, productRef }) =>
      catalogSearchBasisBelongsToTenant(basis, tenantId) && productRef.tenantId === tenantId
        ? Option.some<BuildPlan>({
            expected: basis,
            fromPart,
            limit: 1,
            locale: basis.locale,
            refs: [productRef.resourceId],
          })
        : Option.none(),
    ),
    Match.exhaustive,
  );

const readIdentities = (executor: CatalogSearchBasisExecutor, plan: BuildPlan) =>
  plan.refs === undefined
    ? readPageIdentities(executor, { afterProductId: plan.afterProductId, limit: plan.limit })
    : readRequestedIdentities(executor, plan.refs);

/** How many leading rows fit one frame after the framing, with one separator between rows. */
const rowsWithinBudget = (sizes: readonly number[], framing: number): number => {
  let total = framing;
  let count = 0;
  for (const size of sizes) {
    total += size + Number(count !== 0);
    if (total > CATALOG_SEARCH_FRAME_BYTES) {
      break;
    }
    count += 1;
  }
  return count;
};

/** UTF-8 size of one code point inside a JSON string, escapes included. */
const escapedSize = (char: string): number => {
  const code = char.codePointAt(0) ?? 0;
  if (
    char === '"' ||
    char === '\\' ||
    char === '\b' ||
    char === '\f' ||
    char === '\n' ||
    char === '\r' ||
    char === '\t'
  ) {
    return 2;
  }
  if (code < 0x20 || (code >= 0xd8_00 && code <= 0xdf_ff)) {
    return 6;
  }
  if (code < 0x80) {
    return 1;
  }
  if (code < 0x8_00) {
    return 2;
  }
  return code < 0x1_00_00 ? 3 : 4;
};

/**
 * The canonical text of a candidate cut into parts of at most `CATALOG_SEARCH_PART_TEXT_BYTES`
 * escaped bytes, never inside a code point. The cut depends on the text alone, so every read of the
 * same candidate cuts it identically.
 */
const cutParts = (text: string): readonly string[] => {
  const parts: string[] = [];
  let start = 0;
  let offset = 0;
  let size = 0;
  for (const char of text) {
    const added = escapedSize(char);
    if (size + added > CATALOG_SEARCH_PART_TEXT_BYTES) {
      parts.push(text.slice(start, offset));
      start = offset;
      size = 0;
    }
    offset += char.length;
    size += added;
  }
  return start < text.length ? [...parts, text.slice(start)] : parts;
};

interface MeasuredRow {
  /** The digest and Product of a candidate, the only row that is ever cut into parts. */
  readonly candidate: Option.Option<{ readonly docDigest: string; readonly productRef: Schema.Json }>;
  readonly encoded: Schema.Json;
  readonly resourceId: string;
  readonly size: number;
  readonly text: string;
}

const isDocDigest = Schema.is(CatalogSearchDocDigestSchema);
const measure = Effect.fn('Catalog.measureCatalogSearchRow')(function* measure(draft: RowDraft) {
  const encoded: Schema.Json = yield* encodeRow(draft).pipe(Effect.mapError(inconsistent));
  const text = yield* canonicalText(encoded);
  const row: MeasuredRow = {
    candidate:
      'docDigest' in draft && isDocDigest(draft.docDigest)
        ? Option.some({ docDigest: draft.docDigest, productRef: draft.productRef })
        : Option.none(),
    encoded,
    resourceId: draft.productRef.resourceId,
    size: utf8ToBytes(text).length,
    text,
  };
  return row;
});

const partsOfRow = (row: MeasuredRow): Effect.Effect<readonly Schema.Json[], CatalogSearchSourceUnavailable> => {
  const texts = cutParts(row.text);
  return Option.match(row.candidate.pipe(Option.filter(() => texts.length > 1)), {
    onNone: () => Effect.fail(inconsistent()),
    onSome: ({ docDigest, productRef }) =>
      Effect.succeed(
        texts.map((text, part) => ({
          _tag: 'CANDIDATE_PART',
          docDigest,
          part,
          parts: texts.length,
          productRef,
          text,
        })),
      ),
  });
};

/** The first part of a candidate too large for its share of the frame; only a candidate is ever cut. */
const firstPart = (row: MeasuredRow) =>
  partsOfRow(row).pipe(
    Effect.flatMap(([head]) => (head === undefined ? Effect.fail(inconsistent()) : Effect.succeed(head))),
  );

/** A PAGE covers exactly its kept rows; a trimmed or longer suffix continues on the same basis. */
const pageOf = (
  plan: BuildPlan,
  basis: CatalogSearchBasis,
  rows: readonly Schema.Json[],
  more: boolean,
  lastId: string | undefined,
) => {
  const through = Option.fromUndefinedOr(lastId);
  const span = optionalField('throughProductId', through);
  return {
    _tag: 'PAGE',
    basis,
    interval:
      plan.afterProductId === undefined
        ? { _tag: 'ROOT', ...span }
        : { _tag: 'AFTER', afterProductId: plan.afterProductId, ...span },
    position: Option.match(through.pipe(Option.filter(() => more)), {
      onNone: () => ({ _tag: 'SUFFIX_EXHAUSTED' }),
      onSome: (afterProductId) => ({ _tag: 'MORE', cursor: { afterProductId, basis } }),
    }),
    rows,
  };
};

const restart = (currentBasis: CatalogSearchBasis): CatalogSearchSourceResponse => ({
  _tag: restartTag,
  currentBasis,
});

/**
 * Whole rows while they fit the frame; a page ends before the first row that does not. A first row
 * that alone exceeds the frame is carried as its first part and the page continues behind it.
 */
const pageAnswer = Effect.fn('Catalog.answerCatalogSearchPage')(function* pageAnswer(
  plan: BuildPlan,
  basis: CatalogSearchBasis,
  measured: readonly MeasuredRow[],
  longer: boolean,
) {
  const sizes = measured.map(({ size }) => size);
  const lastId = measured.at(-1)?.resourceId;
  if (rowsWithinBudget(sizes, yield* sizeOf(pageOf(plan, basis, [], longer, lastId))) === measured.length) {
    return pageOf(
      plan,
      basis,
      measured.map(({ encoded }) => encoded),
      longer,
      lastId,
    );
  }
  // Every trimmed prefix uses MORE, and all Product IDs have the same encoded width.
  const [first] = measured;
  const kept = rowsWithinBudget(sizes, yield* sizeOf(pageOf(plan, basis, [], true, first?.resourceId)));
  if (first === undefined || kept > 0) {
    return pageOf(
      plan,
      basis,
      measured.slice(0, kept).map(({ encoded }) => encoded),
      true,
      measured[kept - 1]?.resourceId,
    );
  }
  const head = yield* firstPart(first);
  return pageOf(plan, basis, [head], longer || measured.length > 1, first.resourceId);
});

/**
 * Exactly one row per requested ref, in order. When the whole answer does not fit the frame, every
 * row larger than its equal share of the frame is carried as its first part; nothing is dropped.
 */
const refsAnswer = Effect.fn('Catalog.answerCatalogSearchRefs')(function* refsAnswer(
  basis: CatalogSearchBasis,
  measured: readonly MeasuredRow[],
) {
  const refs = (rows: readonly Schema.Json[]) => ({ _tag: 'REFS', basis, rows });
  const framing = yield* sizeOf(refs([]));
  if (
    rowsWithinBudget(
      measured.map(({ size }) => size),
      framing,
    ) === measured.length
  ) {
    return refs(measured.map(({ encoded }) => encoded));
  }
  const share = Math.floor((CATALOG_SEARCH_FRAME_BYTES - framing - (measured.length - 1)) / measured.length);
  const rows = yield* Effect.forEach(
    measured,
    (row): Effect.Effect<Schema.Json, CatalogSearchSourceUnavailable> =>
      row.size <= share ? Effect.succeed(row.encoded) : firstPart(row),
    sequential,
  );
  return refs(rows);
});

/** The parts of one candidate from the requested one on, as many as fit the frame and at least one. */
const partsAnswer = Effect.fn('Catalog.answerCatalogSearchParts')(function* partsAnswer(
  basis: CatalogSearchBasis,
  fromPart: number,
  measured: readonly MeasuredRow[],
) {
  const [row] = measured;
  if (row === undefined || Option.isNone(row.candidate) || cutParts(row.text).length <= fromPart) {
    return unavailable;
  }
  const later = (yield* partsOfRow(row)).slice(fromPart);
  const sizes = yield* Effect.forEach(later, sizeOf, sequential);
  const count = Math.max(1, rowsWithinBudget(sizes, yield* sizeOf({ _tag: 'PARTS', basis, parts: [] })));
  return { _tag: 'PARTS', basis, parts: later.slice(0, count) };
});

const respond = Effect.fn('Catalog.respondCatalogSearchSource')(function* respond(
  plan: BuildPlan,
  basis: CatalogSearchBasis,
  built: readonly RowDraft[],
  longer: boolean,
) {
  const measured = yield* Effect.forEach(built, measure, sequential);
  const answer = (): Effect.Effect<Schema.Json, CatalogSearchSourceUnavailable> => {
    if (plan.fromPart !== undefined) {
      return partsAnswer(basis, plan.fromPart, measured);
    }
    return plan.refs === undefined ? pageAnswer(plan, basis, measured, longer) : refsAnswer(basis, measured);
  };
  const response = yield* answer();
  if ((yield* sizeOf(response)) > CATALOG_SEARCH_FRAME_BYTES) {
    return yield* inconsistent();
  }
  const decoded: CatalogSearchSourceResponse = yield* Schema.decodeUnknownEffect(CatalogSearchSourceResponseSchema)(
    response,
    CATALOG_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.mapError(inconsistent));
  return decoded;
});

const readBuild = (executor: CatalogSearchBasisExecutor, request: BuildRequest) =>
  Option.match(planFor(request, executor.scope.tenantId), {
    onNone: () => Effect.succeed(unavailable),
    onSome: (plan) =>
      Effect.gen(function* build() {
        const { tenantId } = executor.scope;
        const at = yield* captureCatalogSearchReadInstant(executor).pipe(Effect.mapError(storage));
        const read = { at, locale: plan.locale, tenantId };
        const first = yield* readCatalogSearchBasis(executor, read).pipe(Effect.mapError(storage));
        if (plan.expected !== undefined && !sameCatalogSearchBasis(plan.expected, first)) {
          return restart(first);
        }
        const identities = yield* readIdentities(executor, plan);
        const entries = identities.entries.slice(0, plan.limit);
        const found = entries.filter(isIdentity);
        const heads = yield* readHeads(executor, plan.locale, found);
        const attestsTitle = Schema.is(DiscoveryFieldTargetSchema.fields.language)(plan.locale);
        const presentable = found.flatMap((identity) => {
          const head = heads.get(identity.productId);
          return head !== undefined && Option.isSome(presentationOf(identity, head)) ? [identity.productId] : [];
        });
        const rows =
          !attestsTitle || presentable.length === 0
            ? Option.none<FactRows>()
            : Option.some(yield* readFactRows(executor, { at, locale: plan.locale, productIds: presentable }));
        const second = yield* readCatalogSearchBasis(executor, read).pipe(Effect.mapError(storage));
        if (
          !sameCatalogSearchBasis(first, second) ||
          Option.exists(identities.inventoryEpoch, (epoch) => epoch !== first.inventoryEpoch)
        ) {
          return restart(second);
        }
        const facts = Option.isNone(rows)
          ? Option.none<PageFacts>()
          : Option.some(yield* assembleFacts({ at, basis: first }, rows.value));
        const built = yield* Effect.forEach(
          entries,
          (entry) =>
            isIdentity(entry)
              ? rowFor(tenantId, attestsTitle, facts, heads, entry)
              : Effect.succeed(notFoundRow(tenantId, entry.missing)),
          sequential,
        );
        return yield* respond(plan, first, built, identities.entries.length > plan.limit);
      }).pipe(Effect.orElseSucceed(() => unavailable)),
  });

/**
 * The protected build read of decision 5. ROOT, AFTER, BY_REFS and PARTS_FROM capture one database
 * read instant `T`, read the basis at `T`, run a fixed number of set statements with `asOf = T`, and
 * read the basis at `T` again; unequal readings answer `RESTART` with the later one. An AFTER or
 * PARTS_FROM request on another basis answers `RESTART` before any set statement. Every enumerated
 * identity is a row (CANDIDATE, its first CANDIDATE_PART, NOT_CANDIDATE or OVERSIZE) and a Product is
 * never truncated: a candidate larger than its frame is cut into ordered parts of its canonical text,
 * and PARTS_FROM answers the rest on the same basis. An empty inventory or suffix is an empty
 * `SUFFIX_EXHAUSTED` page. IMPACT_SINCE is the ledger read of decision 4. Any owner failure, or a
 * request of another Tenant than the verified scope, answers `UNAVAILABLE`.
 */
export const readCatalogSearchSource = (
  executor: CatalogSearchBasisExecutor,
  request: CatalogSearchSourceRequest,
): Effect.Effect<CatalogSearchSourceResponse> =>
  Match.value(request).pipe(
    Match.tag('IMPACT_SINCE', ({ afterImpactSeq, basis, limit }) =>
      readCatalogSearchImpacts(executor, { afterImpactSeq, basis, limit }),
    ),
    Match.orElse((build) => readBuild(executor, build)),
  );
