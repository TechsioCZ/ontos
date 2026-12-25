import { Schema } from 'effect';
import { isPlainPackageSelection, packagePricingLeaseEnd } from '../../shared/domain/catalog-quantity-handoff.ts';

import type {
  CatalogQuantityBasis,
  CatalogQuantityHandoff,
  CatalogQuantityHandoffReady,
} from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { CatalogQuantityBasisSchema, pricingLeaseEnd } from '@app/catalog-selection-contracts/catalog-quantity-handoff';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { QuantityBasisCompatibilityAnswer } from '../../shared/apis/quantity-basis-compatibility.ts';
import type { QuantityBasisCompatibilityQuestion } from '@app/catalog-selection-contracts/quantity-basis-compatibility';

type NoConversionDecision = Extract<QuantityBasisCompatibilityAnswer, { readonly outcome: 'NO_CONVERSION_REQUIRED' }>;

const sameBasis = Schema.toEquivalence(CatalogQuantityBasisSchema);
const sameSelection = Schema.toEquivalence(CatalogSelectionSchema);

const compatibilityEvidence = (question: QuantityBasisCompatibilityQuestion, observed: CatalogQuantityHandoffReady) => {
  const { completeness, evidence: observedEvidence, ownerRevision } = observed;
  const currentness: NoConversionDecision['currentness'] = {
    observedAt: observedEvidence.assessedAt,
    ownerRevision,
    status: 'CURRENT',
  };
  if (observedEvidence.validUntil !== undefined) {
    Object.assign(currentness, { validUntil: observedEvidence.validUntil });
  }
  const generation = ownerRevision;
  const {
    scope: { predicateRef },
  } = completeness;
  const predicate = {
    effectiveAt: question.effectiveAt,
    price: question.price,
    requestedQuantity: observed.quantity.requested,
    requestedQuantityBasis: observed.quantityBasis,
    requestedUnitRef: observed.unitRef,
    selection: observed.selection,
  };
  if (question.tier !== undefined) {
    Object.assign(predicate, { tier: question.tier });
  }
  const currentnessEvidence = {
    effectiveAt: question.effectiveAt,
    generation,
    observedAt: observedEvidence.assessedAt,
    predicateRef,
    revalidatedAt: observedEvidence.assessedAt,
    verificationMode: 'OWNER_CURRENT_QUANTITY_REVALIDATED' as const,
  };
  if (observedEvidence.validUntil !== undefined) {
    Object.assign(currentnessEvidence, { validUntil: observedEvidence.validUntil });
  }
  return {
    completeness,
    currentness,
    currentnessEvidence,
    effectiveAt: question.effectiveAt,
    equivalentSelectionKey: observed.equivalentSelectionKey,
    generation,
    hierarchyRevision: observed.hierarchyRevision,
    observedAt: observedEvidence.assessedAt,
    ownerModuleId: 'commerce.catalog' as const,
    ownerRevision,
    requestedOwnerRevision: question.handoff.ownerRevision,
    requestedQuantity: observed.quantity.requested,
    requestedQuantityBasis: observed.quantityBasis,
    requestedUnitRef: observed.unitRef,
    selection: observed.selection,
    source: 'CATALOG_OWNER_CURRENT_READ' as const,
    verificationReceipt: {
      generation,
      issuedAt: observedEvidence.assessedAt,
      ownerModuleId: 'commerce.catalog' as const,
      ownerRevision,
      predicate,
      predicateRef,
      verificationRef: `commerce.catalog.quantity-basis-verification:${generation}:${predicateRef}`,
    },
  };
};

const currentMeaningMatches = (requested: CatalogQuantityHandoffReady, current: CatalogQuantityHandoffReady): boolean =>
  sameSelection(requested.selection, current.selection) &&
  requested.equivalentSelectionKey === current.equivalentSelectionKey &&
  requested.hierarchyRevision === current.hierarchyRevision &&
  requested.quantity.requested === current.quantity.requested &&
  requested.quantity.resulting === current.quantity.resulting &&
  sameBasis(requested.quantityBasis, current.quantityBasis);

const confirmsPackageLease = (
  { effectiveAt, handoff }: QuantityBasisCompatibilityQuestion,
  current: CatalogQuantityHandoffReady,
) => {
  const originalEnd = packagePricingLeaseEnd(handoff);
  const currentEnd = packagePricingLeaseEnd(current);
  return (
    originalEnd !== undefined &&
    currentEnd !== undefined &&
    currentEnd >= originalEnd &&
    effectiveAt === handoff.evidence.assessedAt &&
    current.evidence.assessedAt >= effectiveAt &&
    current.evidence.assessedAt < originalEnd
  );
};

const endpoint = (quantity: string, quantityBasis: CatalogQuantityBasis) => ({ quantity, quantityBasis });

/**
 * Catalog can currently prove only the identity conversion for one exact Product Unit rule.
 * A different Product Unit requires durable owner conversion evidence, which Catalog does not
 * currently persist; it therefore fails closed instead of inferring from a code, label, or SKU.
 */
export const assessQuantityBasisCompatibility = (
  question: QuantityBasisCompatibilityQuestion,
  current: CatalogQuantityHandoff,
): QuantityBasisCompatibilityAnswer => {
  if (current.status !== 'READY') {
    if (current.status === 'INVALID') {
      return { effectiveAt: question.effectiveAt, outcome: 'INVALID', reason: current.reason };
    }
    return {
      effectiveAt: question.effectiveAt,
      outcome: 'UNVERIFIABLE',
      reason: current.reason,
    };
  }
  const { handoff } = question;
  const packagePricing = handoff.evidence.purpose === 'PRICING' && isPlainPackageSelection(handoff.selection);
  if (packagePricing && !confirmsPackageLease(question, current)) {
    return {
      effectiveAt: question.effectiveAt,
      outcome: 'UNVERIFIABLE',
      reason: 'Catalog cannot confirm the original package Pricing lease',
    };
  }
  if (!currentMeaningMatches(question.handoff, current)) {
    return {
      ...compatibilityEvidence(question, current),
      outcome: 'UNVERIFIABLE',
      reason: 'The supplied Quantity handoff is not the exact Current Catalog meaning',
    };
  }
  const candidateBases = [question.price.quantityBasis, question.tier?.quantityBasis].filter(
    (basis): basis is CatalogQuantityBasis => basis !== undefined,
  );
  if (!candidateBases.every((basis) => sameBasis(current.quantityBasis, basis))) {
    return {
      ...compatibilityEvidence(question, current),
      outcome: 'UNVERIFIABLE',
      reason: 'Catalog has no authoritative stored conversion for the requested Product Unit bases',
    };
  }
  const endpoints: NoConversionDecision['endpoints'] = {
    price: question.price,
    purchase: endpoint(current.quantity.resulting, current.quantityBasis),
    requested: endpoint(current.quantity.requested, current.quantityBasis),
  };
  if (question.tier !== undefined) {
    Object.assign(endpoints, { tier: question.tier });
  }
  // Revalidation may cross a grid step. Confirm the original live lease, never extend it.
  let confirmed = current;
  const end = question.handoff.evidence.validUntil;
  if (
    current.evidence.purpose === 'PRICING' &&
    end !== undefined &&
    (packagePricing || end === pricingLeaseEnd(question.effectiveAt)) &&
    current.evidence.assessedAt < end &&
    current.evidence.validUntil !== undefined &&
    end < current.evidence.validUntil
  ) {
    confirmed = {
      ...current,
      completeness: { ...current.completeness, nextApplicabilityBoundary: end },
      evidence: { ...current.evidence, validUntil: end },
    };
  }
  return { ...compatibilityEvidence(question, confirmed), endpoints, outcome: 'NO_CONVERSION_REQUIRED' };
};

export const quantityBasisUnavailable = (
  question: QuantityBasisCompatibilityQuestion,
  cause?: unknown,
): QuantityBasisCompatibilityAnswer => {
  const result: QuantityBasisCompatibilityAnswer = {
    effectiveAt: question.effectiveAt,
    outcome: 'UNAVAILABLE',
    reason: 'Catalog Quantity basis currentness is temporarily unavailable',
    retryable: true,
  };
  if (cause !== undefined) {
    Object.defineProperty(result, 'cause', { configurable: true, value: cause });
  }
  return result;
};
