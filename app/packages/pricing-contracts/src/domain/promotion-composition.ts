import { OwnerVerifiableSetCompletenessEvidenceSchema } from '@app/shared-contracts';
import { Schema } from 'effect';

import { PricingCurrencyCodeSchema, PricingInstantSchema } from '../apis/current-supported-currencies.ts';
import { decimalSumEquals, PricingExactNonNegativeDecimalSchema } from './exact-decimal.ts';
import { convertGrossBenefitsToNet, roundedToPublicationScale } from './gross-benefit-conversion.ts';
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
  TAX_GROSS_BASIS_EVIDENCE_REF_PATTERN,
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
 * What Pricing did with a GROSS benefit (w81): the line-by-line NET effect of the benefit Promotion decided on TAX's
 * GROSS lines. Both numbers stay: the GROSS benefit and the exact GROSS after it are Promotion's, the NET benefit is
 * Pricing's deterministic conversion from TAX's NET and GROSS of the same line. The record is accepted only when running
 * the conversion again on its own inputs gives exactly its own NET amounts, so a hand-made number is never evidence.
 */
export const PricingPromotionGrossConversionSchema = Schema.Struct({
  evidenceRef: Schema.String.check(Schema.isPattern(TAX_GROSS_BASIS_EVIDENCE_REF_PATTERN)),
  lines: Schema.Array(
    Schema.Struct({
      grossAfter: PricingExactNonNegativeDecimalSchema,
      grossBefore: PricingExactNonNegativeDecimalSchema,
      grossBenefit: PricingExactNonNegativeDecimalSchema,
      netAfter: PricingExactNonNegativeDecimalSchema,
      netBefore: PricingExactNonNegativeDecimalSchema,
      netBenefit: PricingExactNonNegativeDecimalSchema,
      occurrenceId: PricingPurchaseDemandOccurrenceIdSchema,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
}).check(
  Schema.makeFilter(({ lines }) => {
    const again = convertGrossBenefitsToNet(
      lines.map(({ grossBefore, grossBenefit, netBefore, occurrenceId }) => ({
        grossAmount: grossBefore,
        grossBenefit,
        netAmount: netBefore,
        occurrenceId,
      })),
    );
    return again !== undefined &&
      again.length === lines.length &&
      again.every((entry, index) => {
        const stated = lines[index];
        return (
          stated !== undefined &&
          stated.occurrenceId === entry.occurrenceId &&
          stated.grossAfter === entry.grossAfter &&
          stated.grossBefore === entry.grossBefore &&
          stated.grossBenefit === entry.grossBenefit &&
          stated.netAfter === entry.netAfter &&
          stated.netBefore === entry.netBefore &&
          stated.netBenefit === entry.netBenefit
        );
      })
      ? undefined
      : 'The NET effect must be the deterministic conversion of the GROSS benefit from the TAX amounts of each line';
  }),
);
export type PricingPromotionGrossConversion = typeof PricingPromotionGrossConversionSchema.Type;

/**
 * A GROSS set is composed through its conversion: the conversion names exactly the set's lines, each at the GROSS the owner
 * took as input and with exactly the GROSS benefit the owner allocated to it, and each Pricing reduction is the negated NET
 * benefit of its line, with no line reduced that the conversion did not reduce.
 */
const grossReductionsMatchSet = (
  set: PromotionMerchandiseApplicationSet,
  allocations: readonly PricingPromotionMerchandiseAllocation[],
  conversion: PricingPromotionGrossConversion,
): boolean => {
  const byOccurrence = new Map(allocations.map((allocation) => [allocation.occurrenceId, allocation]));
  return (
    byOccurrence.size === allocations.length &&
    conversion.lines.length === set.lines.length &&
    set.lines.every((line) => {
      const converted = conversion.lines.find((entry) => entry.occurrenceId === line.occurrenceId);
      const reduction = byOccurrence.get(line.occurrenceId)?.amount.amount ?? '0';
      return (
        converted !== undefined &&
        decimalSumEquals(converted.grossBefore, [line.inputAmount]) &&
        decimalSumEquals(converted.grossBenefit, appliedAmounts(set, line.occurrenceId)) &&
        decimalSumEquals(reduction, [`-${converted.netBenefit}`])
      );
    }) &&
    allocations.every(({ occurrenceId }) => set.lines.some((line) => line.occurrenceId === occurrenceId))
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
    /** Present exactly when the owner decided on TAX's GROSS lines: the NET effect of that GROSS benefit. */
    grossConversion: Schema.optionalKey(PricingPromotionGrossConversionSchema),
    outcome: Schema.Literal('PROMOTION_APPLIED'),
    ownerDecisionRevision: stableReference,
    ownerEvidence: PricingPromotionOwnerCurrentnessEvidenceSchema,
  }).check(
    Schema.makeFilter(({ allocations, applicationSet, contribution, grossConversion }) => {
      if (
        applicationSet.outcome !== 'APPLIED' ||
        contribution.currencyCode !== applicationSet.currencyCode ||
        !allocations.every(({ amount }) => amount.currencyCode === applicationSet.currencyCode)
      ) {
        return 'Line reductions must equal the exact sum of every owner application, once';
      }
      if (applicationSet.basisMode === 'NET_TAX_EXCLUSIVE') {
        return grossConversion === undefined &&
          lineReductionsMatchSet(applicationSet, allocations) &&
          decimalSumEquals(contribution.amount, reductions(applicationSet))
          ? undefined
          : 'Line reductions must equal the exact sum of every owner application, once';
      }
      return grossConversion !== undefined &&
        grossReductionsMatchSet(applicationSet, allocations, grossConversion) &&
        decimalSumEquals(
          contribution.amount,
          grossConversion.lines.map(({ netBenefit }) => `-${netBenefit}`),
        )
        ? undefined
        : 'A GROSS benefit must reach Pricing as the NET effect of every owner allocation, once';
    }),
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

/** Where the owner's amounts and Pricing's own meet on one line: directly for NET, through the conversion for GROSS. */
const lineBindsOwnerAmounts = (input: {
  readonly conversion: PricingPromotionGrossConversion | undefined;
  readonly converted: PricingPromotionGrossConversion['lines'][number] | undefined;
  readonly gross: boolean;
  readonly line: PricingPromotionComposedLine;
  readonly setLine: PromotionMerchandiseApplicationSet['lines'][number];
}): boolean => {
  const { conversion, converted, gross, line, setLine } = input;
  if (!gross) {
    return (
      decimalSumEquals(line.prePromotionValue.amount, [setLine.inputAmount]) &&
      decimalSumEquals(line.rawPreTaxValue.amount, [setLine.exactRemainingAmount])
    );
  }
  if (converted === undefined) {
    return conversion === undefined && decimalSumEquals(line.rawPreTaxValue.amount, [line.prePromotionValue.amount]);
  }
  return roundedToPublicationScale(line.prePromotionValue.amount) === converted.netBefore;
};

const linesBindSet = (
  lines: readonly PricingPromotionComposedLine[],
  promotion: PricingPromotionApplication,
  currencyCode: string,
): boolean => {
  const { applicationSet } = promotion;
  const allocations = promotion.outcome === 'PROMOTION_APPLIED' ? promotion.allocations : [];
  const conversion = promotion.outcome === 'PROMOTION_APPLIED' ? promotion.grossConversion : undefined;
  const gross = applicationSet.basisMode === 'GROSS_TAX_INCLUSIVE';
  return (
    applicationSet.lines.length === lines.length &&
    lines.every((line) => {
      const setLine = applicationSet.lines.find(({ occurrenceId }) => occurrenceId === line.occurrenceId);
      const allocation = allocations.find(({ occurrenceId }) => occurrenceId === line.occurrenceId);
      const converted = conversion?.lines.find(({ occurrenceId }) => occurrenceId === line.occurrenceId);
      return (
        setLine !== undefined &&
        line.prePromotionValue.currencyCode === currencyCode &&
        line.rawPreTaxValue.currencyCode === currencyCode &&
        // The owner's amounts are GROSS for a GROSS set: Pricing's own lines are NET and are bound by the conversion.
        lineBindsOwnerAmounts({ conversion, converted, gross, line, setLine }) &&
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

/** The monetary basis Pricing stated is the one the owner answered on: a GROSS answer is never read as NET, nor the reverse. */
const sameMonetaryBasis = (
  promotion: PricingPromotionApplication,
  { replay }: PricingPromotionCompositionCurrentness,
): boolean => {
  const { pricingBasis } = replay;
  const { applicationSet } = promotion;
  if (applicationSet.basisMode === 'NET_TAX_EXCLUSIVE') {
    return pricingBasis.amountBasis === 'NET_TAX_EXCLUSIVE';
  }
  const conversion = promotion.outcome === 'PROMOTION_APPLIED' ? promotion.grossConversion : undefined;
  return (
    pricingBasis.amountBasis === 'GROSS' &&
    pricingBasis.lines.length === applicationSet.lines.length &&
    applicationSet.lines.every((line) =>
      pricingBasis.lines.some(
        ({ amount, occurrenceId }) =>
          occurrenceId === line.occurrenceId && decimalSumEquals(amount, [line.inputAmount]),
      ),
    ) &&
    (conversion === undefined || conversion.evidenceRef === pricingBasis.grossEvidence.evidenceRef)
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
      if (!sameMonetaryBasis(promotion, currentnessEvidence)) {
        return 'The owner must answer on the monetary basis Pricing stated: GROSS only from TAX evidence, never inferred from NET';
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
