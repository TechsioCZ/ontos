import { AssortmentProductClassificationFactsV1Schema } from '@app/catalog-selection-contracts/assortment-product-classification-v1';
import type { AssortmentProductClassificationObservationV1 } from '@app/catalog-selection-contracts/assortment-product-classification-v1';
import { DateTime, Effect, Schema } from 'effect';
import { CategoryCompletenessPredicate, CategoryCompletenessScope } from '../../shared/domain/ordinary-resolution.ts';
import type { CatalogProductRef } from '../../shared/domain/decision-contracts.ts';
import { AssortmentCategoryClassificationSchema } from '../../shared/domain/ports/owner-evidence.ts';
import { discoveryDisclosureUnavailable } from '../services/discovery-disclosure.service.ts';

const sameDiscoveryProduct = (
  actual: AssortmentProductClassificationObservationV1['productRef'],
  expected: CatalogProductRef,
) =>
  actual.moduleId === expected.moduleId &&
  actual.resourceType === expected.resourceType &&
  actual.resourceId === expected.resourceId &&
  actual.tenantId === expected.tenantId;

const equivalentFacts = Schema.toEquivalence(AssortmentProductClassificationFactsV1Schema);

export const sameCurrentDiscoveryClassification = (
  actual: AssortmentProductClassificationObservationV1,
  observed: AssortmentProductClassificationObservationV1,
  productRef: CatalogProductRef,
) =>
  sameDiscoveryProduct(actual.productRef, productRef) &&
  DateTime.Equivalence(actual.effectiveAt, observed.effectiveAt) &&
  actual.completeness.ownerRevision === observed.completeness.ownerRevision &&
  actual.completeness.scope.kind === 'SAFELY_BROADER_SCOPE' &&
  observed.completeness.scope.kind === 'SAFELY_BROADER_SCOPE' &&
  actual.completeness.scope.declaredScopeRef === observed.completeness.scope.declaredScopeRef &&
  actual.completeness.scope.predicateRef === observed.completeness.scope.predicateRef &&
  equivalentFacts(actual.facts, observed.facts);

/**
 * What both Catalog classification observations share: the Guest `assortment-product-classification-v1` one and
 * the build `discovery-classifications` one are converted by the same rules.
 */
type CategoryClassificationObservation = Pick<
  AssortmentProductClassificationObservationV1,
  'effectiveAt' | 'facts' | 'productRef'
> & {
  readonly completeness: Pick<AssortmentProductClassificationObservationV1['completeness'], 'ownerRevision' | 'scope'>;
};

export const discoveryClassificationFromObservation = (
  observation: CategoryClassificationObservation,
  productRef: CatalogProductRef,
  effectiveAt: DateTime.Utc,
) => {
  const { completeness, facts } = observation;
  const at = DateTime.formatIso(effectiveAt);
  if (
    !sameDiscoveryProduct(observation.productRef, productRef) ||
    !DateTime.Equivalence(observation.effectiveAt, effectiveAt) ||
    completeness.scope.kind !== 'SAFELY_BROADER_SCOPE' ||
    completeness.scope.declaredScopeRef !== `tenant-category-classification:${productRef.tenantId}` ||
    completeness.scope.predicateRef !==
      `product-classification:${productRef.tenantId}:${productRef.resourceId}:effective-at:${at}` ||
    completeness.ownerRevision !== `assignments:${facts.revision.assignments};hierarchy:${facts.revision.hierarchy}`
  ) {
    return Effect.fail(discoveryDisclosureUnavailable());
  }
  const proof = {
    evidenceRef: productRef,
    ownerModuleId: 'commerce.catalog',
    sourceRevision: { ownerModuleId: 'commerce.catalog', revision: completeness.ownerRevision, sourceRef: productRef },
  };
  return Schema.decodeUnknownEffect(AssortmentCategoryClassificationSchema)({
    ancestries: facts.directCategories.map((categoryRef) => ({
      ancestors: facts.ancestors.flatMap(({ ancestorRef, viaDirectCategories }) =>
        viaDirectCategories.some(
          (ref) => ref.resourceId === categoryRef.resourceId && ref.tenantId === categoryRef.tenantId,
        )
          ? [ancestorRef]
          : [],
      ),
      categoryRef,
    })),
    classifications: facts.directCategories,
    completeness: {
      predicate: CategoryCompletenessPredicate,
      proof,
      scope: CategoryCompletenessScope,
      state: 'COMPLETE',
    },
    currentness: [{ factRef: productRef, proof, state: 'CURRENT' }],
    productRef,
  }).pipe(Effect.mapError(discoveryDisclosureUnavailable));
};
