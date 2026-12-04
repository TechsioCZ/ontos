import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { DateTime, Match, Schema } from 'effect';

import { ProductCategoryRefSchema } from '../resources/product-category.ts';
import { CatalogSearchProductRefSchema } from './catalog-search-basis.ts';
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
  catalogSearchBounded,
  catalogSearchCanonicalUuid,
} from './catalog-search-member.ts';

const categoryRef = Schema.Struct({
  ...ProductCategoryRefSchema.fields,
  resourceId: ProductCategoryRefSchema.fields.resourceId.check(catalogSearchCanonicalUuid),
  tenantId: ProductCategoryRefSchema.fields.tenantId.check(catalogSearchCanonicalUuid),
});
const revision = Schema.Int.check(Schema.isBetween({ maximum: 2_147_483_647, minimum: 0 }));
const instant = Schema.DateTimeUtcFromString;
const observeTag = 'OBSERVE';
const observedTag = 'OBSERVED';
const currentTag = 'CURRENT';
const verifyTag = 'VERIFY';
const staleTag = 'STALE';

export const DiscoveryClassificationFactsSchema = Schema.Struct({
  ancestors: catalogSearchBounded(
    Schema.Struct({
      ancestorRef: categoryRef,
      viaDirectCategories: catalogSearchBounded(categoryRef).check(Schema.isMinLength(1)),
    }),
  ),
  directCategories: catalogSearchBounded(categoryRef),
  revision: Schema.Struct({ assignments: revision, hierarchy: revision }),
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
        completeness.ownerRevision ===
          `assignments:${facts.revision.assignments};hierarchy:${facts.revision.hierarchy}` &&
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

const observations = catalogSearchBoundedRefs(DiscoveryClassificationObservationSchema).check(
  Schema.makeFilter((items) => {
    const [first] = items;
    return (
      (first !== undefined &&
        catalogSearchDistinctTenantRefs(items.map(({ productRef }) => productRef)) &&
        items.every(
          ({ effectiveAt, facts }) =>
            DateTime.toEpochMillis(effectiveAt) === DateTime.toEpochMillis(first.effectiveAt) &&
            facts.revision.assignments === first.facts.revision.assignments &&
            facts.revision.hierarchy === first.facts.revision.hierarchy,
        )) ||
      'Classifications must name unique Products in a single Tenant at one effective instant and on shared revisions'
    );
  }),
);

export const DiscoveryClassificationsRequestSchema = Schema.Union([
  Schema.TaggedStruct(observeTag, { effectiveAt: instant, productRefs: CatalogSearchProductRefsSchema }),
  Schema.TaggedStruct(verifyTag, { observations }),
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type DiscoveryClassificationsRequest = typeof DiscoveryClassificationsRequestSchema.Type;

export const DiscoveryClassificationsResponseSchema = Schema.Union([
  Schema.TaggedStruct(observedTag, { observations }),
  Schema.TaggedStruct(currentTag, {}),
  Schema.TaggedStruct(staleTag, {}),
  CatalogSearchUnavailableSchema,
]).annotate({ parseOptions: CATALOG_SEARCH_PARSE_OPTIONS });
export type DiscoveryClassificationsResponse = typeof DiscoveryClassificationsResponseSchema.Type;

/** VERIFY rechecks current owner facts for the observations' shared effective instant.
 * CURRENT is not a validity interval.
 */
export const discoveryClassificationsMatchRequest = (
  request: DiscoveryClassificationsRequest,
  response: DiscoveryClassificationsResponse,
): boolean =>
  Match.value(response).pipe(
    Match.tag('UNAVAILABLE', () => true),
    Match.tag(currentTag, staleTag, () =>
      Match.value(request).pipe(
        Match.tag(verifyTag, () => true),
        Match.tag(observeTag, () => false),
        Match.exhaustive,
      ),
    ),
    Match.tag(observedTag, ({ observations: batch }) =>
      Match.value(request).pipe(
        Match.tag(
          observeTag,
          ({ effectiveAt, productRefs }) =>
            catalogSearchRefsMatchInOrder(productRefs, batch) &&
            batch.every((item) => DateTime.toEpochMillis(item.effectiveAt) === DateTime.toEpochMillis(effectiveAt)),
        ),
        Match.tag(verifyTag, () => false),
        Match.exhaustive,
      ),
    ),
    Match.exhaustive,
  );
