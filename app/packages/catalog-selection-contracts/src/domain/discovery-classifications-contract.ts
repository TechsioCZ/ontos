import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { DateTime, Match, Schema, SchemaParser } from 'effect';
import { constTrue, constUndefined } from 'effect/Function';

import { ProductCategoryRefSchema } from '../resources/product-category.ts';
import {
  CATALOG_SEARCH_REF_LIMIT,
  CatalogSearchBasisSchema,
  CatalogSearchIntervalSchema,
  CatalogSearchProductRefSchema,
} from './catalog-search-basis.ts';
import {
  CatalogSearchProductRefsSchema,
  CatalogSearchUnavailableSchema,
  catalogSearchBoundedRefs,
  catalogSearchDistinctTenantRefs,
  catalogSearchRefsMatchInOrder,
} from './catalog-search-source-contract.ts';
import {
  CATALOG_SEARCH_PARSE_OPTIONS,
  catalogSearchAllDistinct,
  catalogSearchCanonicalUuid,
} from './catalog-search-member.ts';

/** Validate either original representation before the structural codec can project away keys. */
export const strictClassificationCodec = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const encoded = Schema.toEncoded(schema);
  const wire = Schema.declareConstructor<S['Encoded']>()(
    [],
    () => {
      const parse = SchemaParser.decodeUnknownEffect(encoded, CATALOG_SEARCH_PARSE_OPTIONS);
      return (input) => parse(input);
    },
    { toCodecJson: constUndefined },
  ).check(
    // The declaration owns validation; publish the structure it delegates to, including nested fields.
    Schema.makeFilter(constTrue, {
      representation: { id: 'catalog/strict-classification-wire', payload: null, schemas: [encoded.ast] },
      toJsonSchema: ({ schemas: [structure] }) => structure ?? { not: {} },
    }),
  );
  const value = Schema.declareConstructor<S['Type']>()([], () => {
    const parse = SchemaParser.decodeUnknownEffect(Schema.toType(schema), CATALOG_SEARCH_PARSE_OPTIONS);
    return (input) => parse(input);
  });
  return wire.pipe(Schema.decodeTo(schema), Schema.decodeTo(value));
};

const categoryRef = Schema.Struct({
  ...ProductCategoryRefSchema.fields,
  resourceId: ProductCategoryRefSchema.fields.resourceId.check(catalogSearchCanonicalUuid),
  tenantId: ProductCategoryRefSchema.fields.tenantId.check(catalogSearchCanonicalUuid),
});
const revision = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 }));
export const DiscoveryClassificationRevisionSchema = Schema.Struct({ assignments: revision, hierarchy: revision });

export const formatDiscoveryClassificationBasis = ({
  assignments,
  hierarchy,
}: typeof DiscoveryClassificationRevisionSchema.Type): string => `assignments:${assignments};hierarchy:${hierarchy}`;

const classificationBasisPattern =
  /^assignments:(?<assignments>0|[1-9]\d{0,9});hierarchy:(?<hierarchy>0|[1-9]\d{0,9})$/u;
export const DiscoveryClassificationBasisSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    const match = classificationBasisPattern.exec(value);
    if (match === null) {
      return 'Expected a canonical Catalog classification revision pair';
    }
    const pair = { assignments: Number(match.groups?.['assignments']), hierarchy: Number(match.groups?.['hierarchy']) };
    return (
      (Schema.is(DiscoveryClassificationRevisionSchema)(pair) && formatDiscoveryClassificationBasis(pair) === value) ||
      'Expected a canonical Catalog classification revision pair within the PostgreSQL integer range'
    );
  }),
);

const instant = Schema.DateTimeUtcFromString;
const observeTag = 'OBSERVE';
const observeFenceTag = 'OBSERVE_FENCE';
const fenceObservedTag = 'FENCE_OBSERVED';
const observedTag = 'OBSERVED';
const currentTag = 'CURRENT';
const verifyTag = 'VERIFY';
const staleTag = 'STALE';
const inactiveTag = 'INACTIVE';
const coverTag = 'COVER';
const coveredTag = 'COVERED';
const notCoveredTag = 'NOT_COVERED';
const impactedTag = 'IMPACTED';
const rebuildTag = 'REBUILD';
const unavailableTag = 'UNAVAILABLE';

/**
 * A Product's complete classification: every direct assignment and every acyclic ancestor path, however deep or
 * wide. Its size is not a logical bound; Catalog walks the hierarchy in bounded physical batches.
 */
export const DiscoveryClassificationFactsSchema = Schema.Struct({
  ancestors: Schema.Array(
    Schema.Struct({
      ancestorRef: categoryRef,
      viaDirectCategories: Schema.Array(categoryRef).check(Schema.isMinLength(1)),
    }),
  ),
  directCategories: Schema.Array(categoryRef),
  revision: DiscoveryClassificationRevisionSchema,
});

const hasAcyclicAncestors = (ancestors: typeof DiscoveryClassificationFactsSchema.Type.ancestors): boolean => {
  const edges = new Map<string, string[]>();
  for (const { ancestorRef, viaDirectCategories } of ancestors) {
    for (const { resourceId } of viaDirectCategories) {
      const outgoing = edges.get(resourceId);
      if (outgoing === undefined) {
        edges.set(resourceId, [ancestorRef.resourceId]);
      } else {
        outgoing.push(ancestorRef.resourceId);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visited.has(id)) {
      return true;
    }
    if (visiting.has(id)) {
      return false;
    }
    visiting.add(id);
    if (edges.get(id)?.every(visit) === false) {
      return false;
    }
    visiting.delete(id);
    visited.add(id);
    return true;
  };
  return [...edges.keys()].every(visit);
};

/** Complete, owner-verifiable classification at one effective instant, without display grants. */
export const DiscoveryClassificationObservationSchema = Schema.Struct({
  completeness: OwnerVerifiableSetCompletenessEvidenceSchema,
  effectiveAt: instant,
  facts: DiscoveryClassificationFactsSchema,
  observedAt: instant,
  productRef: CatalogSearchProductRefSchema,
}).check(
  Schema.makeFilter(({ completeness, effectiveAt, facts, observedAt, productRef }) => {
    const { resourceId, tenantId } = productRef;
    const predicateRef = `product-classification:${tenantId}:${resourceId}:effective-at:${DateTime.formatIso(effectiveAt)}`;
    const sameTenant = (ref: { readonly tenantId: string }): boolean => ref.tenantId === tenantId;
    const directIds = new Set(facts.directCategories.map((ref) => ref.resourceId));
    return (
      (completeness.scope.predicateRef === predicateRef &&
        (completeness.scope.kind !== 'SAFELY_BROADER_SCOPE' ||
          completeness.scope.declaredScopeRef === `tenant-category-classification:${tenantId}`) &&
        completeness.ownerRevision === formatDiscoveryClassificationBasis(facts.revision) &&
        DateTime.toEpochMillis(completeness.observedAt) === DateTime.toEpochMillis(observedAt) &&
        (directIds.size === 0 || facts.revision.assignments > 0) &&
        directIds.size === facts.directCategories.length &&
        facts.directCategories.every(sameTenant) &&
        catalogSearchAllDistinct(facts.ancestors.map(({ ancestorRef }) => ancestorRef.resourceId)) &&
        facts.ancestors.every(
          ({ ancestorRef, viaDirectCategories }) =>
            sameTenant(ancestorRef) &&
            catalogSearchAllDistinct(viaDirectCategories.map((ref) => ref.resourceId)) &&
            viaDirectCategories.every(
              (ref) => sameTenant(ref) && ref.resourceId !== ancestorRef.resourceId && directIds.has(ref.resourceId),
            ),
        ) &&
        hasAcyclicAncestors(facts.ancestors)) ||
      'Classification paths and completeness proof must agree with the exact Product, instant and revisions'
    );
  }),
);
export type DiscoveryClassificationObservation = typeof DiscoveryClassificationObservationSchema.Type;

/**
 * Answer for a requested Product that exists but is not ACTIVE. It carries no fact and no reason;
 * Assortment issues no proof for it and drops a previous one.
 */
export const DiscoveryClassificationInactiveSchema = Schema.TaggedStruct(inactiveTag, {
  productRef: CatalogSearchProductRefSchema,
});
export type DiscoveryClassificationInactive = typeof DiscoveryClassificationInactiveSchema.Type;

const isInactive = Schema.is(DiscoveryClassificationInactiveSchema);

const sharesInstantAndRevisions = (items: readonly DiscoveryClassificationObservation[]): boolean => {
  const [first] = items;
  return items.every(
    ({ effectiveAt, facts }) =>
      first !== undefined &&
      DateTime.toEpochMillis(effectiveAt) === DateTime.toEpochMillis(first.effectiveAt) &&
      facts.revision.assignments === first.facts.revision.assignments &&
      facts.revision.hierarchy === first.facts.revision.hierarchy,
  );
};

const batchMessage =
  'Classifications must name unique Products in a single Tenant at one effective instant and on shared revisions';

const observations = catalogSearchBoundedRefs(DiscoveryClassificationObservationSchema).check(
  Schema.makeFilter(
    (items) =>
      (catalogSearchDistinctTenantRefs(items.map(({ productRef }) => productRef)) &&
        sharesInstantAndRevisions(items)) ||
      batchMessage,
  ),
);

/** One answer per requested Product: its observation when ACTIVE, else `INACTIVE`. */
const observedAnswers = catalogSearchBoundedRefs(
  Schema.Union([DiscoveryClassificationObservationSchema, DiscoveryClassificationInactiveSchema]),
).check(
  Schema.makeFilter(
    (items) =>
      (catalogSearchDistinctTenantRefs(items.map(({ productRef }) => productRef)) &&
        sharesInstantAndRevisions(items.flatMap((item) => (isInactive(item) ? [] : [item])))) ||
      batchMessage,
  ),
);

const ascendsFrom = (start: string | undefined, ids: readonly string[]): boolean =>
  ids.every((id, index) => {
    const previous = index === 0 ? start : ids[index - 1];
    return previous === undefined || previous < id;
  });

const coverRefs = Schema.Array(CatalogSearchProductRefSchema).check(Schema.isMaxLength(CATALOG_SEARCH_REF_LIMIT));

/**
 * Verification of one Catalog PAGE as Search staged it: every identity the page enumerated, in
 * ascending order, with the page interval and terminal flag. The interval ends at the last ref and
 * has no end only when there is none; an empty page is legal only as the terminal one.
 */
export const DiscoveryCoverRequestSchema = Schema.TaggedStruct(coverTag, {
  basis: CatalogSearchBasisSchema,
  interval: CatalogSearchIntervalSchema,
  productRefs: coverRefs,
  terminal: Schema.Boolean,
}).check(
  Schema.makeFilter(
    ({ basis, interval, productRefs, terminal }) =>
      (productRefs.every((ref) => ref.tenantId === basis.tenantId) &&
        ascendsFrom(
          'afterProductId' in interval ? interval.afterProductId : undefined,
          productRefs.map(({ resourceId }) => resourceId),
        ) &&
        productRefs.at(-1)?.resourceId === interval.throughProductId &&
        (productRefs.length > 0 || terminal)) ||
      'A covered page must name ascending basis Products inside its interval, ending it, and be terminal when empty',
  ),
);
export type DiscoveryCoverRequest = typeof DiscoveryCoverRequestSchema.Type;

/**
 * Complete changed set of one catch-up from the basis of the previous seal to the target basis.
 * Both bases are accepted as given; the owner answers REBUILD when they do not form one range.
 */
export const DiscoveryImpactedRequestSchema = Schema.TaggedStruct(impactedTag, {
  basis: CatalogSearchBasisSchema,
  previousBasis: CatalogSearchBasisSchema,
});
export type DiscoveryImpactedRequest = typeof DiscoveryImpactedRequestSchema.Type;

/** Largest changed set one catch-up may name; equal to Core's `CORE_SEARCH_MAX_COVERED_CHANGE_KEYS`. */
export const DISCOVERY_IMPACTED_PRODUCT_LIMIT = 1000;

const impactedRefs = Schema.Array(CatalogSearchProductRefSchema).check(
  Schema.isMaxLength(DISCOVERY_IMPACTED_PRODUCT_LIMIT),
  Schema.makeFilter(
    (refs) =>
      (refs.every((ref) => ref.tenantId === refs[0]?.tenantId) &&
        ascendsFrom(
          undefined,
          refs.map(({ resourceId }) => resourceId),
        )) ||
      'Changed Products must be unique, ascending and in one Tenant',
  ),
);

export const DiscoveryClassificationsRequestSchema = Schema.Union([
  Schema.TaggedStruct(observeTag, { effectiveAt: instant, productRefs: CatalogSearchProductRefsSchema }),
  Schema.TaggedStruct(verifyTag, { observations }),
  DiscoveryCoverRequestSchema,
  DiscoveryImpactedRequestSchema,
  strictClassificationCodec(Schema.TaggedStruct(observeFenceTag, {})),
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type DiscoveryClassificationsRequest = typeof DiscoveryClassificationsRequestSchema.Type;

/** Fence observations expose only the current owner revision pair. */
export const DiscoveryClassificationsResponseSchema = Schema.Union([
  strictClassificationCodec(Schema.TaggedStruct(observedTag, { observations: observedAnswers })),
  strictClassificationCodec(Schema.TaggedStruct(currentTag, {})),
  strictClassificationCodec(Schema.TaggedStruct(staleTag, {})),
  strictClassificationCodec(Schema.TaggedStruct(coveredTag, {})),
  strictClassificationCodec(Schema.TaggedStruct(notCoveredTag, {})),
  strictClassificationCodec(Schema.TaggedStruct(impactedTag, { productRefs: impactedRefs })),
  strictClassificationCodec(Schema.TaggedStruct(rebuildTag, {})),
  strictClassificationCodec(CatalogSearchUnavailableSchema),
  strictClassificationCodec(
    Schema.TaggedStruct(fenceObservedTag, { classificationBasis: DiscoveryClassificationBasisSchema }),
  ),
]);
export type DiscoveryClassificationsResponse = typeof DiscoveryClassificationsResponseSchema.Type;

/** VERIFY rechecks current owner facts for the observations' shared effective instant.
 * CURRENT is not a validity interval. Each request is answered only by its own answers or UNAVAILABLE.
 */
export const discoveryClassificationsMatchRequest = (
  request: DiscoveryClassificationsRequest,
  response: DiscoveryClassificationsResponse,
): boolean =>
  Match.value(request).pipe(
    Match.tag(observeTag, ({ effectiveAt, productRefs }) =>
      Match.value(response).pipe(
        Match.tag(
          observedTag,
          ({ observations: batch }) =>
            catalogSearchRefsMatchInOrder(productRefs, batch) &&
            batch.every(
              (item) =>
                isInactive(item) || DateTime.toEpochMillis(item.effectiveAt) === DateTime.toEpochMillis(effectiveAt),
            ),
        ),
        Match.tag(unavailableTag, () => true),
        Match.orElse(() => false),
      ),
    ),
    Match.tag(verifyTag, () =>
      Match.value(response).pipe(
        Match.tag(currentTag, staleTag, unavailableTag, () => true),
        Match.orElse(() => false),
      ),
    ),
    Match.tag(coverTag, () =>
      Match.value(response).pipe(
        Match.tag(coveredTag, notCoveredTag, staleTag, unavailableTag, () => true),
        Match.orElse(() => false),
      ),
    ),
    Match.tag(impactedTag, ({ basis, previousBasis }) =>
      Match.value(response).pipe(
        Match.tag(
          impactedTag,
          ({ productRefs }) =>
            previousBasis.tenantId === basis.tenantId &&
            previousBasis.locale === basis.locale &&
            previousBasis.incarnation === basis.incarnation &&
            BigInt(previousBasis.sourceEpoch) <= BigInt(basis.sourceEpoch) &&
            BigInt(previousBasis.inventoryEpoch) <= BigInt(basis.inventoryEpoch) &&
            productRefs.every((ref) => ref.tenantId === basis.tenantId),
        ),
        Match.tag(rebuildTag, staleTag, unavailableTag, () => true),
        Match.orElse(() => false),
      ),
    ),
    Match.tag(observeFenceTag, () =>
      Match.value(response).pipe(
        Match.tag(fenceObservedTag, unavailableTag, () => true),
        Match.orElse(() => false),
      ),
    ),
    Match.exhaustive,
  );
