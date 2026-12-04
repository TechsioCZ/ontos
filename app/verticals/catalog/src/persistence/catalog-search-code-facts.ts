import { CatalogSearchProductIdSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchCode,
  CatalogSearchPublicUses,
  CatalogSearchRecordedMember,
} from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CATALOG_SEARCH_MAX_CHILD_FACTS,
  CATALOG_SEARCH_PARSE_OPTIONS,
  catalogSearchCodeAttributionProblem,
  CatalogSearchCodeSchema,
} from '@app/catalog-selection-contracts/catalog-search-member';
import { sql } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { normalizeSku, validateGtin } from '../../shared/domain/commercial-code.ts';
import {
  commercialGtinAssignmentRevisions,
  commercialGtinAssignments,
  commercialSkuAssignmentRevisions,
  commercialSkuReservations,
  packageDefinitions,
  productVariants,
  products,
} from '../database/schema.ts';

const active = 'ACTIVE';
const confirmed = 'CONFIRMED';
const current = 'CURRENT';
const historical = 'HISTORICAL';
const variant = 'VARIANT';
const gtin = 'GTIN';
const sku = 'SKU';
const display = 'DISPLAY';

interface CodePage {
  readonly productIds: readonly string[];
  readonly tenantId: string;
}

/** Only reservation/assignment heads confer attribution. Earlier SKU targets can only disqualify a code. */
export const catalogSearchCodeStatements = ({ productIds, tenantId }: CodePage) => {
  const page = sql`select facts.*
    from unnest(${sql.param(productIds)}::uuid[]) as page(product_id)
    cross join lateral`;
  const pageProduct = sql`r.tenant_id = ${tenantId}::uuid and r.product_id = page.product_id`;
  const targetJoins = sql`
    join ${products} p on (p.tenant_id, p.product_id) = (r.tenant_id, r.product_id)
    join ${productVariants} v on (v.tenant_id, v.product_id, v.variant_id) = (r.tenant_id, r.product_id, r.variant_id)
    left join ${packageDefinitions} d
      on (d.tenant_id, d.product_id, d.variant_id, d.package_definition_id) =
         (r.tenant_id, r.product_id, r.variant_id, r.package_definition_id)`;
  const identity = sql`r.tenant_id as "tenantId", r.product_id as "productId", r.variant_id as "variantId",
    r.package_definition_id as "packageDefinitionId", r.current_revision as revision, r.state,
    (p.lifecycle_state = ${active} and v.lifecycle_state = ${active}
      and (r.package_definition_id is null or d.lifecycle_state = ${active})) is true as eligible`;
  const consistent = sql`h.state = r.state and (h.product_id, h.variant_id) = (r.product_id, r.variant_id)
    and h.package_definition_id is not distinct from r.package_definition_id`;
  const limit = CATALOG_SEARCH_MAX_CHILD_FACTS + 1;
  return {
    gtins: sql`${page} (
      select ${identity}, r.gtin as code,
        (${consistent} and h.attribution_evidence_ref ~ '[^[:space:]]') is true as complete
      from ${commercialGtinAssignments} r
      left join ${commercialGtinAssignmentRevisions} h
        on (h.tenant_id, h.gtin, h.revision) = (r.tenant_id, r.gtin, r.current_revision)
      ${targetJoins}
      where ${pageProduct} and r.state = ${confirmed}
      limit ${limit}
    ) facts`,
    skus: sql`${page} (
      select ${identity}, r.normalized_code as code, r.display_code as "displayCode",
        (${consistent} and h.display_code = r.display_code) is true as complete,
        exists (
          select 1 from ${commercialSkuAssignmentRevisions} prior
          where prior.tenant_id = r.tenant_id and prior.normalized_code = r.normalized_code
            and prior.revision < r.current_revision
            and (prior.product_id, prior.variant_id, prior.package_definition_id)
              is distinct from (r.product_id, r.variant_id, r.package_definition_id)
        ) as ambiguous
      from ${commercialSkuReservations} r
      left join ${commercialSkuAssignmentRevisions} h
        on (h.tenant_id, h.normalized_code, h.revision) = (r.tenant_id, r.normalized_code, r.current_revision)
      ${targetJoins}
      where ${pageProduct} and r.state in (${current}, ${historical})
      limit ${limit}
    ) facts`,
  };
};

export interface CatalogSearchCodeRow {
  readonly code: string;
  readonly complete: boolean;
  readonly eligible: boolean;
  readonly packageDefinitionId: string | null;
  readonly productId: string;
  readonly revision: number;
  readonly state: string;
  readonly tenantId: string;
  readonly variantId: string;
}

export interface CatalogSearchSkuRow extends CatalogSearchCodeRow {
  readonly ambiguous: boolean;
  readonly displayCode: string;
}

type CodeMember = Pick<CatalogSearchRecordedMember, 'packages' | 'productRef' | 'variantRef'>;
type CodeFamily = typeof gtin | typeof sku;
interface CodeAssembly extends CodePage {
  readonly grant: (family: CodeFamily, row: CatalogSearchCodeRow) => CatalogSearchPublicUses | undefined;
  readonly gtins: readonly CatalogSearchCodeRow[];
  readonly members: readonly CodeMember[];
  readonly skus: readonly CatalogSearchSkuRow[];
}

export class CatalogSearchCodeFactsUnavailable extends Schema.TaggedError<CatalogSearchCodeFactsUnavailable>()(
  'CatalogSearchCodeFactsUnavailable',
  { productId: Schema.optionalKey(CatalogSearchProductIdSchema), reason: Schema.Literals(['INCOMPLETE', 'OVERSIZE']) },
) {}

const compareExact = (left: string, right: string) => (left < right ? -1 : Number(left > right));
const memberKey = (productId: string, variantId: string) => `${productId}/${variantId}`;
const decodeCode = Schema.decodeUnknownOption(CatalogSearchCodeSchema, CATALOG_SEARCH_PARSE_OPTIONS);

type CodeCandidate = Option.Option<typeof CatalogSearchCodeSchema.Encoded>;

const skuCandidate = (row: CatalogSearchSkuRow, member: CodeMember, uses: CatalogSearchPublicUses): CodeCandidate => {
  const definition = member.packages.find(({ definitionRef }) => definitionRef.resourceId === row.packageDefinitionId);
  if (row.packageDefinitionId !== null && definition?.role !== 'SELECTABLE_OPTION') {
    return Option.none();
  }
  const target =
    definition?.role === 'SELECTABLE_OPTION'
      ? {
          contentRevision: definition.contentRevision,
          definitionRef: definition.definitionRef,
          kind: 'PACKAGE_OPTION' as const,
          roleRevision: definition.roleRevision,
        }
      : ({ kind: variant, variantRef: member.variantRef } as const);
  const fact = {
    _tag: row.state === current ? ('CURRENT_SKU' as const) : ('HISTORICAL_SKU' as const),
    comparisonKey: row.code,
    sourceRevision: row.revision,
    target,
    uses,
  };
  return Option.some(uses.includes(display) ? { ...fact, displayCode: row.displayCode } : fact);
};

const gtinCandidate = (row: CatalogSearchCodeRow, member: CodeMember, uses: CatalogSearchPublicUses): CodeCandidate => {
  const definition = member.packages.find(({ definitionRef }) => definitionRef.resourceId === row.packageDefinitionId);
  if ((row.packageDefinitionId !== null && definition === undefined) || validateGtin(row.code).status !== 'VALID') {
    return Option.none();
  }
  const target =
    definition === undefined
      ? ({ kind: variant, variantRef: member.variantRef } as const)
      : {
          contentRevision: definition.contentRevision,
          definitionRef: definition.definitionRef,
          kind: 'PACKAGE_LEVEL' as const,
        };
  return Option.some({ _tag: 'CONFIRMED_GTIN', digits: row.code, sourceRevision: row.revision, target, uses });
};

/** Bind code heads to the same admitted member/package proofs used by the source batch. */
export const assembleCatalogSearchCodes = ({ grant, gtins, members, productIds, skus, tenantId }: CodeAssembly) => {
  const page = new Set(productIds);
  for (const rows of [skus, gtins]) {
    const counts = new Map<string, number>();
    for (const row of rows) {
      if (row.tenantId !== tenantId || !page.has(row.productId)) {
        return Effect.fail(new CatalogSearchCodeFactsUnavailable({ reason: 'INCOMPLETE' }));
      }
      const count = (counts.get(row.productId) ?? 0) + 1;
      if (count > CATALOG_SEARCH_MAX_CHILD_FACTS) {
        return Effect.fail(new CatalogSearchCodeFactsUnavailable({ productId: row.productId, reason: 'OVERSIZE' }));
      }
      counts.set(row.productId, count);
    }
  }
  const memberByKey = new Map<string, CodeMember>();
  for (const member of members) {
    const { productRef, variantRef } = member;
    if (productRef.tenantId === tenantId && variantRef.tenantId === tenantId) {
      if (member.packages.some(({ definitionRef }) => definitionRef.tenantId !== tenantId)) {
        return Effect.fail(new CatalogSearchCodeFactsUnavailable({ reason: 'INCOMPLETE' }));
      }
      memberByKey.set(memberKey(productRef.resourceId, variantRef.resourceId), member);
    }
  }
  const codes = new Map<string, { codes: CatalogSearchCode[]; productId: string; variantId: string }>();
  const append = <Row extends CatalogSearchCodeRow>(
    rows: readonly Row[],
    family: CodeFamily,
    admitted: (row: Row) => boolean,
    integrity: (row: Row) => boolean,
    withheld: (row: Row) => boolean,
    candidate: (row: Row, member: CodeMember, uses: CatalogSearchPublicUses) => CodeCandidate,
  ) =>
    rows.every((row) => {
      if (!admitted(row)) {
        return true;
      }
      if (!row.complete || !integrity(row)) {
        return false;
      }
      const key = memberKey(row.productId, row.variantId);
      const member = memberByKey.get(key);
      if (withheld(row) || !row.eligible || member === undefined) {
        return true;
      }
      const uses = grant(family, row);
      if (uses === undefined || uses.length === 0) {
        return true;
      }
      const fact = candidate(row, member, uses);
      if (Option.isNone(fact)) {
        return true;
      }
      const decoded = decodeCode(fact.value);
      if (Option.isNone(decoded)) {
        return false;
      }
      const list = codes.get(key);
      if (list === undefined) {
        codes.set(key, { codes: [decoded.value], productId: row.productId, variantId: row.variantId });
      } else {
        list.codes.push(decoded.value);
      }
      return true;
    });
  if (
    !append(
      skus,
      sku,
      ({ state }) => state === current || state === historical,
      (row) => normalizeSku(row.displayCode) === row.code,
      ({ ambiguous }) => ambiguous,
      skuCandidate,
    ) ||
    !append(
      gtins,
      gtin,
      ({ state }) => state === confirmed,
      () => true,
      () => false,
      gtinCandidate,
    ) ||
    catalogSearchCodeAttributionProblem([...codes.values()].flatMap((entry) => entry.codes)) !== undefined
  ) {
    return Effect.fail(new CatalogSearchCodeFactsUnavailable({ reason: 'INCOMPLETE' }));
  }
  return Effect.succeed(
    Array.from(codes.values(), ({ codes: facts, productId, variantId }) => ({
      codes: facts.toSorted((left, right) => {
        const a = 'digits' in left ? `GTIN/${left.digits}` : `SKU/${left.comparisonKey}`;
        const b = 'digits' in right ? `GTIN/${right.digits}` : `SKU/${right.comparisonKey}`;
        return compareExact(a, b);
      }),
      productId,
      variantId,
    })).toSorted(
      (left, right) => compareExact(left.productId, right.productId) || compareExact(left.variantId, right.variantId),
    ),
  );
};
