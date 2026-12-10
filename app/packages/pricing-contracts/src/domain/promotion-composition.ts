import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Schema } from 'effect';

import { PricingCurrencyCodeSchema, PricingInstantSchema } from '../apis/current-supported-currencies.ts';
import {
  PricingCatalogSelectionSchema,
  PricingDecisionSchema,
  PricingNonPositiveDecimalSchema,
  PricingPositiveDecimalSchema,
  PricingPurchaseDemandOccurrenceIdSchema,
} from './pricing-decision.ts';
import {
  PricingPromotionSourceBasisSchema,
  PromotionMerchandiseApplicationSetSchema,
} from './promotion-application-set.ts';
import type { PromotionMerchandiseApplicationSet } from './promotion-application-set.ts';

const stableReference = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
const boundedReferences = Schema.Array(stableReference).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(500),
  Schema.makeFilter((references) =>
    new Set(references).size === references.length ? undefined : 'Evidence references must be distinct',
  ),
);

const PricingPromotionSignedMoneySchema = Schema.Struct({
  amount: Schema.Union([PricingNonPositiveDecimalSchema, PricingPositiveDecimalSchema]),
  currencyCode: PricingCurrencyCodeSchema,
});
const PricingPromotionNonPositiveMoneySchema = Schema.Struct({
  amount: PricingNonPositiveDecimalSchema,
  currencyCode: PricingCurrencyCodeSchema,
});

interface DecimalParts {
  readonly coefficient: bigint;
  readonly scale: number;
}

const decimalParts = (value: string): DecimalParts => {
  const negative = value.startsWith('-');
  const unsigned = negative ? value.slice(1) : value;
  const [integer = '0', fraction = ''] = unsigned.split('.');
  const coefficient = BigInt(`${integer}${fraction}`);
  return { coefficient: negative ? -coefficient : coefficient, scale: fraction.length };
};

const alignedCoefficient = (parts: DecimalParts, scale: number): bigint =>
  parts.coefficient * 10n ** BigInt(scale - parts.scale);

const decimalSumEquals = (expected: string, values: readonly string[]): boolean => {
  const expectedParts = decimalParts(expected);
  const valueParts = values.map(decimalParts);
  const scale = Math.max(expectedParts.scale, ...valueParts.map((parts) => parts.scale));
  return (
    alignedCoefficient(expectedParts, scale) ===
    valueParts.reduce((sum, parts) => sum + alignedCoefficient(parts, scale), 0n)
  );
};

const sameCatalogSelection = Schema.toEquivalence(PricingCatalogSelectionSchema);

/**
 * Lossless Promotion-owner proof retained by Pricing after replaying the #1171 application set.
 * It is intentionally owner evidence, not campaign, Voucher, eligibility, or usage state.
 */
export const PricingPromotionOwnerCurrentnessEvidenceSchema = Schema.Struct({
  completenessEvidence: Schema.toEncoded(OwnerVerifiableSetCompletenessEvidenceSchema),
  currentness: Schema.Struct({
    evaluatedAt: PricingInstantSchema,
    observedAt: PricingInstantSchema,
    revalidatedAt: PricingInstantSchema,
    status: Schema.Literal('CURRENT'),
  }),
  exactPredicateRef: stableReference,
  ownerModuleId: Schema.Literal('commerce.promotion'),
  ownerRevision: stableReference,
  provenanceRef: stableReference,
}).check(
  Schema.makeFilter(({ completenessEvidence, currentness, exactPredicateRef, ownerRevision }) => {
    if (
      completenessEvidence.ownerRevision !== ownerRevision ||
      completenessEvidence.observedAt !== currentness.observedAt ||
      completenessEvidence.scope.predicateRef !== exactPredicateRef
    ) {
      return 'Promotion currentness must bind one exact predicate, owner Revision, and observation';
    }
    if (
      currentness.evaluatedAt > currentness.observedAt ||
      currentness.observedAt > currentness.revalidatedAt ||
      (completenessEvidence.nextApplicabilityBoundary !== undefined &&
        currentness.revalidatedAt >= completenessEvidence.nextApplicabilityBoundary)
    ) {
      return 'Promotion currentness must preserve evaluation, observation, revalidation, and next-boundary order';
    }
    return [];
  }),
);
export type PricingPromotionOwnerCurrentnessEvidence = typeof PricingPromotionOwnerCurrentnessEvidenceSchema.Type;

/**
 * What Pricing presents again to the Promotion owner to replay the same proof. `ownerRequest` is the
 * owner's own evaluation request, retained verbatim; Pricing reads no campaign meaning from it.
 */
export const PricingPromotionReplaySchema = Schema.Struct({
  ownerRequest: Schema.Json,
  pricingBasis: Schema.toEncoded(PricingPromotionSourceBasisSchema),
  proofId: stableReference.pipe(Schema.brand('PricingPromotionProofId'), Schema.decodeTo(stableReference)),
});
export type PricingPromotionReplay = typeof PricingPromotionReplaySchema.Type;

export const PricingPromotionCompositionCurrentnessSchema = Schema.Struct({
  candidateRef: stableReference,
  exactPredicateRef: stableReference,
  ownerEvidence: PricingPromotionOwnerCurrentnessEvidenceSchema,
  pricingCompositionRef: stableReference,
  pricingCompositionRevision: stableReference,
  replay: PricingPromotionReplaySchema,
}).check(
  Schema.makeFilter(({ exactPredicateRef, ownerEvidence, pricingCompositionRef, pricingCompositionRevision, replay }) =>
    ownerEvidence.exactPredicateRef === exactPredicateRef &&
    replay.pricingBasis.pricingCompositionRef === pricingCompositionRef &&
    replay.pricingBasis.pricingCompositionRevision === pricingCompositionRevision
      ? undefined
      : 'Pricing must retain the Promotion proof for the exact requested predicate and Pricing basis',
  ),
);
export type PricingPromotionCompositionCurrentness = typeof PricingPromotionCompositionCurrentnessSchema.Type;

/** The one Pricing reduction of a line: the sum of every application's allocation to that occurrence. */
export const PricingPromotionMerchandiseAllocationSchema = Schema.Struct({
  amount: PricingPromotionNonPositiveMoneySchema,
  catalogSelection: PricingCatalogSelectionSchema,
  occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
  recipientKind: Schema.Literal('MERCHANDISE'),
});
export type PricingPromotionMerchandiseAllocation = typeof PricingPromotionMerchandiseAllocationSchema.Type;

const appliedAmounts = (set: PromotionMerchandiseApplicationSet, occurrenceId?: string): readonly string[] =>
  set.applications.flatMap((application) =>
    application.allocations.flatMap((allocation) =>
      occurrenceId === undefined || allocation.occurrenceId === occurrenceId ? [allocation.amount] : [],
    ),
  );

/** Owner benefits are non-negative; Pricing records the same exact amounts as reductions. */
const reductions = (set: PromotionMerchandiseApplicationSet, occurrenceId?: string): readonly string[] =>
  appliedAmounts(set, occurrenceId).map((amount) => `-${amount}`);

const lineReductionsMatchSet = (
  set: PromotionMerchandiseApplicationSet,
  allocations: readonly PricingPromotionMerchandiseAllocation[],
): boolean => {
  const byOccurrence = new Map(allocations.map((allocation) => [allocation.occurrenceId, allocation]));
  return (
    byOccurrence.size === allocations.length &&
    allocations.every((allocation) => set.lines.some((line) => line.occurrenceId === allocation.occurrenceId)) &&
    set.lines.every(({ occurrenceId }) =>
      decimalSumEquals(byOccurrence.get(occurrenceId)?.amount.amount ?? '0', reductions(set, occurrenceId)),
    )
  );
};

/**
 * The complete owner application set stays attached: every application keeps its own identity and
 * allocations. `allocations` and `contribution` are only its exact per-line and total sums.
 */
export const PricingPromotionApplicationSchema = Schema.Union([
  Schema.Struct({
    allocations: Schema.Array(PricingPromotionMerchandiseAllocationSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(500),
    ),
    applicationSet: PromotionMerchandiseApplicationSetSchema,
    contribution: PricingPromotionNonPositiveMoneySchema,
    outcome: Schema.Literal('PROMOTION_APPLIED'),
    ownerDecisionRevision: stableReference,
    ownerEvidence: PricingPromotionOwnerCurrentnessEvidenceSchema,
  }).check(
    Schema.makeFilter(({ allocations, applicationSet, contribution }) =>
      applicationSet.outcome === 'APPLIED' &&
      contribution.currencyCode === applicationSet.currencyCode &&
      allocations.every(({ amount }) => amount.currencyCode === applicationSet.currencyCode) &&
      lineReductionsMatchSet(applicationSet, allocations) &&
      decimalSumEquals(contribution.amount, reductions(applicationSet))
        ? undefined
        : 'Line reductions must equal the exact sum of every owner application, once',
    ),
  ),
  Schema.Struct({
    applicationSet: PromotionMerchandiseApplicationSetSchema,
    outcome: Schema.Literal('PROMOTION_NOT_APPLICABLE'),
    ownerDecisionRevision: stableReference,
    ownerEvidence: PricingPromotionOwnerCurrentnessEvidenceSchema,
  }).check(
    Schema.makeFilter(({ applicationSet }) =>
      applicationSet.outcome === 'PROVEN_NONE' ? undefined : 'An applied set cannot be published as absent',
    ),
  ),
]);
export type PricingPromotionApplication = typeof PricingPromotionApplicationSchema.Type;

export const PricingPromotionComposedLineSchema = Schema.Struct({
  catalogSelection: PricingCatalogSelectionSchema,
  occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
  prePromotionValue: PricingPromotionSignedMoneySchema,
  promotionAllocation: Schema.optionalKey(PricingPromotionMerchandiseAllocationSchema),
  rawPreTaxValue: PricingPromotionSignedMoneySchema,
  recipientKind: Schema.Literal('MERCHANDISE'),
});
export type PricingPromotionComposedLine = typeof PricingPromotionComposedLineSchema.Type;

const sameOwnerEvidence = Schema.toEquivalence(PricingPromotionOwnerCurrentnessEvidenceSchema);
const sameAllocation = Schema.toEquivalence(PricingPromotionMerchandiseAllocationSchema);

const exactDecisionLines = (
  decision: typeof PricingDecisionSchema.Type,
  lines: readonly PricingPromotionComposedLine[],
): boolean =>
  decision.lines.length === lines.length &&
  new Set(lines.map(({ occurrenceId }) => occurrenceId)).size === lines.length &&
  decision.lines.every((decisionLine) =>
    lines.some(
      (line) =>
        line.occurrenceId === decisionLine.occurrenceId &&
        sameCatalogSelection(line.catalogSelection, decisionLine.catalog.selection),
    ),
  );

const linesBindSet = (
  lines: readonly PricingPromotionComposedLine[],
  promotion: PricingPromotionApplication,
  currencyCode: string,
): boolean => {
  const { applicationSet } = promotion;
  const allocations = promotion.outcome === 'PROMOTION_APPLIED' ? promotion.allocations : [];
  return (
    applicationSet.lines.length === lines.length &&
    lines.every((line) => {
      const setLine = applicationSet.lines.find(({ occurrenceId }) => occurrenceId === line.occurrenceId);
      const allocation = allocations.find(({ occurrenceId }) => occurrenceId === line.occurrenceId);
      return (
        setLine !== undefined &&
        line.prePromotionValue.currencyCode === currencyCode &&
        line.rawPreTaxValue.currencyCode === currencyCode &&
        decimalSumEquals(line.prePromotionValue.amount, [setLine.inputAmount]) &&
        decimalSumEquals(line.rawPreTaxValue.amount, [setLine.exactRemainingAmount]) &&
        decimalSumEquals(line.rawPreTaxValue.amount, [
          line.prePromotionValue.amount,
          allocation?.amount.amount ?? '0',
        ]) &&
        (allocation === undefined
          ? line.promotionAllocation === undefined
          : line.promotionAllocation !== undefined && sameAllocation(line.promotionAllocation, allocation))
      );
    })
  );
};

export const PricingPromotionCompositionReadySchema = Schema.Struct({
  candidateRef: stableReference,
  completedPricingAllocationRefs: boundedReferences,
  currentnessEvidence: PricingPromotionCompositionCurrentnessSchema,
  decision: PricingDecisionSchema,
  lines: Schema.Array(PricingPromotionComposedLineSchema).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  outcome: Schema.Literal('PROMOTION_COMPOSITION_READY'),
  promotion: PricingPromotionApplicationSchema,
  stage: Schema.Literal('AFTER_PRICE_TIER_FEES_ALL_PRICING_DISCOUNTS_AND_PROMOTION'),
}).check(
  Schema.makeFilter(
    ({ candidateRef, completedPricingAllocationRefs, currentnessEvidence, decision, lines, promotion }) => {
      const { applicationSet } = promotion;
      if (
        candidateRef !== currentnessEvidence.candidateRef ||
        decision.tenantId !== applicationSet.tenantId ||
        decision.currencyCode !== applicationSet.currencyCode ||
        decision.operationTime !== currentnessEvidence.ownerEvidence.currentness.evaluatedAt ||
        !completedPricingAllocationRefs.includes(currentnessEvidence.pricingCompositionRef)
      ) {
        return 'Promotion composition evidence must bind the exact candidate Tenant and currency';
      }
      if (applicationSet.basisMode !== 'NET_TAX_EXCLUSIVE') {
        return 'Pricing composes only the NET basis it published; GROSS is never inferred from NET';
      }
      if (
        !sameOwnerEvidence(promotion.ownerEvidence, currentnessEvidence.ownerEvidence) ||
        promotion.ownerDecisionRevision !== promotion.ownerEvidence.ownerRevision
      ) {
        return 'Published Promotion evidence must bind the exact owner proof and decision Revision';
      }
      return exactDecisionLines(decision, lines) && linesBindSet(lines, promotion, decision.currencyCode)
        ? undefined
        : 'Each original Pricing Line must receive its exact owner allocations exactly once';
    },
  ),
);
export type PricingPromotionCompositionReady = typeof PricingPromotionCompositionReadySchema.Type;
