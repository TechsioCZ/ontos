/**
 * Pricing's consumption of the Promotion application set (#1171, adopted under #894).
 *
 * Pricing states its own pre-Promotion NET basis, asks the Promotion owner for the Current proof of
 * this purchase and applies the returned allocations exactly once. It decides no eligibility, ranking
 * or amount. Only the owner can say that no offer reaches the purchase; a missing owner is a typed
 * failure, never an absent Promotion.
 */
import type { PricingDecision } from '@app/pricing-contracts/pricing-decision';
import { trustedNow } from '@app/core-runtime';
import {
  addPricingExactDecimals,
  comparePricingExactDecimals,
  subtractPricingExactDecimals,
} from '@app/pricing-contracts/domain/exact-decimal';
import type {
  VerifiedPromotionApplicationSet,
  PricingGrossBasisEvidence,
} from '@app/pricing-contracts/domain/promotion-application-set';
import {
  convertGrossBenefitsToNet,
  roundedToPublicationScale,
} from '@app/pricing-contracts/domain/gross-benefit-conversion';
import { PricingPromotionCompositionReadySchema } from '@app/pricing-contracts/domain/promotion-composition';
import type {
  PricingPromotionCompositionReady,
  PricingPromotionGrossConversion,
  PricingPromotionMerchandiseAllocation,
  PricingPromotionReplay,
} from '@app/pricing-contracts/domain/promotion-composition';
import type { PricingPromotionCompositionSelection } from '@app/pricing-contracts/domain/line-composition';
import { PromotionEvaluationRequestSchema } from '@app/promotion-contracts/domain/promotion-evaluation-request';
import type { PromotionNoApplicableOffer } from '@app/promotion-contracts/verify-promotion-proof';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { Context, DateTime, Effect, Option, Schema } from 'effect';

import type { PricingDiscountFeeAllocationCompositionReady } from './discount-fee-allocation-composition.service.ts';
import type { PricingPromotionUnavailable } from './pricing-promotion-unavailable.ts';
import { PricingPromotionUnverifiable } from './pricing-promotion-unverifiable.ts';
import { PRICING_PURPOSE_DECISION_CONTEXT_PREFIX } from '@app/pricing-contracts/domain/purchase-purpose-pricing';
import { PricingGrossBasisEvidenceService } from './pricing-gross-basis-evidence.ts';
import { PricingVoucherChoicesAdmitted } from './pricing-voucher-choices-admitted.ts';
import {
  PRICING_PROMOTION_BASIS_MISSING,
  PRICING_VOUCHER_CHOICES_NOT_ADMITTED,
  PricingPromotionVoucherRejected,
} from './pricing-promotion-voucher-rejected.ts';

export { PricingPromotionUnavailable } from './pricing-promotion-unavailable.ts';
export { PricingPromotionUnverifiable } from './pricing-promotion-unverifiable.ts';
export { PricingPromotionVoucherRejected } from './pricing-promotion-voucher-rejected.ts';

export type PricingPromotionFailure =
  | PricingPromotionUnavailable
  | PricingPromotionUnverifiable
  | PricingPromotionVoucherRejected;
/**
 * How long Pricing states its own basis for one presentation to the owner. It is a request window,
 * not a price validity; the owner's `currentThrough` never extends beyond it.
 */
const PRICING_PROMOTION_BASIS_WINDOW_SECONDS = 60;

export interface PricingPromotionCandidate {
  readonly candidateRef: string;
  readonly decision: PricingDecision;
}

export type PricingPromotionOwnerAnswer = VerifiedPromotionApplicationSet | PromotionNoApplicableOffer;

export interface PricingPromotionOwnerQuestion {
  /** The encoded Promotion evaluation request for exactly this decision. */
  readonly ownerRequest: Schema.Json;
  /** Absent when no amount is at stake: the owner may then only answer that no offer reaches. */
  readonly pricingBasis?: PricingPromotionReplay['pricingBasis'];
}

class PricingPromotionOwner extends Context.Service<
  PricingPromotionOwner,
  {
    /** Reads the owner's Current answer. It creates nothing. */
    readonly ask: (
      question: PricingPromotionOwnerQuestion,
      decision: PricingDecision,
    ) => Effect.Effect<PricingPromotionOwnerAnswer, PricingPromotionFailure>;
  }
>()('@app/pricing/services/promotion-application.service/PricingPromotionOwner') {}

export type PricingPromotionOwnerPort = PricingPromotionOwner['Service'];

export const unverifiablePricingPromotion = (reason: string, cause?: unknown) => {
  const failure = new PricingPromotionUnverifiable({ reason, retryable: true });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
};

const purchaseRefOf = (decision: PricingDecision): string =>
  `commerce.pricing:purchase:${computeCanonicalValueHash({
    context: decision.purchasingContext.contextRef,
    contextRevision: decision.purchasingContext.contextRevision,
    occurrences: decision.lines.map(({ occurrenceId }) => occurrenceId),
  })}`;

/**
 * The purchase Promotion evaluates, line for line from the decision, with exactly the Voucher choices the
 * candidate holds (#1957). Pricing enters no Voucher of its own: a choice-free candidate asks with none.
 *
 * This builder is NOT reachable from the display pair. ADR-0035's 19 December amendment reviewed that pair on
 * the premise that Pricing supplies no Voucher choice, and #898 keeps it only for its existing use, so
 * {@link pricingPromotionOwnerRequest} refuses a candidate that holds a choice before any owner call. The path that
 * carries a choice is the purchase-purpose Read under the Storefront workload, for a Guest or for a signed-in holder
 * whose own first hop this owner admitted; it never relays the customer, and Promotion asks the customer's own first
 * hop and the workload's confirmation too (#1957). The #1808 and #894 sign-off concerns the display pair only.
 */
export const pricingPromotionOwnerRequestWithChoices = (decision: PricingDecision) => {
  const purchaseRef = purchaseRefOf(decision);
  return Schema.decodeUnknownEffect(Schema.toType(PromotionEvaluationRequestSchema))({
    purchase: {
      commercialScope: decision.commercialScope,
      currencyCode: decision.currencyCode,
      occurrences: decision.lines.map(({ catalog, occurrenceId }) => ({
        occurrenceId,
        quantity: { amount: catalog.quantity.resulting, unitRef: catalog.unitRef },
        selection: catalog.selection,
      })),
      purchaseRef,
      purchasingContext: decision.purchasingContext,
      tenantId: decision.tenantId,
    },
    voucherChoices: decision.voucherChoices ?? { product: [] },
  }).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.toCodecJson(PromotionEvaluationRequestSchema))),
    Effect.map((ownerRequest) => ({ ownerRequest, purchaseRef })),
    Effect.mapError((cause) =>
      unverifiablePricingPromotion('The decision cannot be stated as a Promotion purchase', cause),
    ),
  );
};

/**
 * The display pair's request builder: a candidate holding a Voucher choice fails closed with a typed,
 * non-retryable refusal before the owner is asked (ADR-0035 amendment, #898), unless the purchase-purpose Read
 * admitted the choices (a Guest, or a signed-in holder Pricing itself admitted).
 */
export const pricingPromotionOwnerRequest = Effect.fn('PricingPromotionOwnerRequest.build')(function* build(
  decision: PricingDecision,
): Effect.fn.Return<
  { readonly ownerRequest: Schema.Json; readonly purchaseRef: string },
  PricingPromotionUnverifiable | PricingPromotionVoucherRejected
> {
  const admitted = yield* Effect.serviceOption(PricingVoucherChoicesAdmitted);
  if (decision.voucherChoices !== undefined && Option.isNone(admitted)) {
    return yield* new PricingPromotionVoucherRejected({
      reason:
        'Pricing carries a held Voucher choice to Promotion only in the purchase-purpose Read under the Storefront workload, for a Guest or for a signed-in holder admitted by their own first hop; this path is the Pricing to Promotion display pair, reviewed without a Voucher choice (ADR-0035)',
      reasonCode: PRICING_VOUCHER_CHOICES_NOT_ADMITTED,
      retryable: false,
    });
  }
  return yield* pricingPromotionOwnerRequestWithChoices(decision);
});

/**
 * An absence answer is as bound to this Tenant and operation as a proof is. The owner answers absence only
 * when the buyer entered nothing, so a candidate that holds a Voucher choice can never be absent: that
 * answer contradicts the request and is not evidence (#1957).
 */
export const pricingPromotionAbsenceIsCurrent = (
  offer: PromotionNoApplicableOffer,
  decision: PricingDecision,
): boolean => {
  const operationTime = DateTime.make(decision.operationTime);
  return (
    decision.voucherChoices === undefined &&
    offer.tenantId === decision.tenantId &&
    Option.isSome(operationTime) &&
    DateTime.isGreaterThanOrEqualTo(offer.verifiedAt, operationTime.value) &&
    DateTime.isGreaterThan(offer.currentThrough, offer.verifiedAt)
  );
};

const compositionRefOf = (candidateRef: string): string =>
  `commerce.pricing:composition:${computeCanonicalValueHash(candidateRef)}`;

const basisWindowOf = (observedAt: DateTime.Utc) =>
  observedAt.pipe(DateTime.add({ seconds: PRICING_PROMOTION_BASIS_WINDOW_SECONDS }));

/** The candidate digest the decision's purchase-purpose context names, or none for any other context. */
const candidateDigestOf = (decision: PricingDecision): string | undefined => {
  const { contextRef } = decision.purchasingContext;
  return contextRef.startsWith(PRICING_PURPOSE_DECISION_CONTEXT_PREFIX)
    ? contextRef.slice(PRICING_PURPOSE_DECISION_CONTEXT_PREFIX.length)
    : undefined;
};

/**
 * TAX's GROSS basis, handed on as TAX stated it (PO decision H4, #1957, #894, #1808): Pricing computes no GROSS value and
 * relabels none of its NET. It states the evidence only when it names every original occurrence of this decision exactly
 * once and is still valid; Promotion verifies the reference with TAX before it takes any amount of it.
 */
const grossPromotionBasis = (input: {
  readonly candidate: PricingPromotionCandidate;
  readonly gross: PricingGrossBasisEvidence;
  readonly observedAt: DateTime.Utc;
  readonly purchaseRef: string;
}): Effect.Effect<PricingPromotionReplay['pricingBasis'], PricingPromotionVoucherRejected> => {
  const { candidate, gross, observedAt, purchaseRef } = input;
  const { decision } = candidate;
  const stated = new Map(gross.lines.map((line) => [line.occurrenceId, line.amount]));
  const lines = decision.lines.flatMap(({ occurrenceId }) => {
    const amount = stated.get(occurrenceId);
    return amount === undefined ? [] : [{ amount, occurrenceId }];
  });
  const validUntil = observedAt.pipe(basisWindowOf, DateTime.min(gross.validUntil));
  if (
    decision.currencyCode !== 'CZK' ||
    gross.candidateDigest !== candidateDigestOf(decision) ||
    stated.size !== decision.lines.length ||
    lines.length !== decision.lines.length ||
    !DateTime.isGreaterThan(validUntil, observedAt)
  ) {
    return Effect.fail(
      new PricingPromotionVoucherRejected({
        reason: 'The GROSS basis TAX stated does not cover every original line of this candidate and is not Current',
        reasonCode: PRICING_PROMOTION_BASIS_MISSING,
        retryable: false,
      }),
    );
  }
  return Effect.succeed({
    amountBasis: 'GROSS',
    currencyCode: 'CZK',
    grossEvidence: {
      candidateDigest: gross.candidateDigest,
      evidenceRef: gross.evidenceRef,
      validUntil: DateTime.formatIso(gross.validUntil),
    },
    lines,
    observedAt: DateTime.formatIso(observedAt),
    pricingCompositionRef: compositionRefOf(candidate.candidateRef),
    pricingCompositionRevision: computeCanonicalValueHash({ evidenceRef: gross.evidenceRef, lines }),
    purchaseRef,
    validUntil: DateTime.formatIso(validUntil),
  });
};

/**
 * Pricing's NET line values after Price, Tier, Fees and all Pricing Discounts. Issue and every replay
 * state the same reference, revision and amounts; only the presentation window is new. When the candidate carries TAX's
 * GROSS basis, that evidence is stated instead and Pricing's NET stays NET.
 */
export const pricingPromotionBasis = (input: {
  readonly allocation: PricingDiscountFeeAllocationCompositionReady;
  readonly candidate: PricingPromotionCandidate;
  readonly gross?: PricingGrossBasisEvidence | undefined;
  readonly observedAt: DateTime.Utc;
  readonly purchaseRef: string;
}): Effect.Effect<PricingPromotionReplay['pricingBasis'], PricingPromotionVoucherRejected> => {
  const { allocation, candidate, gross, observedAt, purchaseRef } = input;
  const { decision } = candidate;
  if (gross !== undefined) {
    return grossPromotionBasis({ candidate, gross, observedAt, purchaseRef });
  }
  const composed = new Map(allocation.composedLines.map((line) => [line.occurrenceId, line]));
  const lines = decision.lines.flatMap(({ occurrenceId }) => {
    const line = composed.get(occurrenceId);
    return line === undefined || line.rawPostAllocationValue.currencyCode !== decision.currencyCode
      ? []
      : [{ amount: line.rawPostAllocationValue.amount, occurrenceId }];
  });
  if (
    decision.currencyCode !== 'CZK' ||
    composed.size !== decision.lines.length ||
    lines.length !== decision.lines.length
  ) {
    return Effect.fail(
      new PricingPromotionVoucherRejected({
        reason: 'The pre-Promotion Pricing values do not cover every original line exactly once',
        reasonCode: PRICING_PROMOTION_BASIS_MISSING,
        retryable: false,
      }),
    );
  }
  return Effect.succeed({
    amountBasis: 'NET_TAX_EXCLUSIVE',
    currencyCode: 'CZK',
    lines,
    observedAt: DateTime.formatIso(observedAt),
    pricingCompositionRef: compositionRefOf(candidate.candidateRef),
    pricingCompositionRevision: computeCanonicalValueHash(lines),
    purchaseRef,
    validUntil: observedAt.pipe(basisWindowOf, DateTime.formatIso),
  });
};

export const pricingPromotionProofRef = (proofId: string): string => `commerce.promotion:proof:${proofId}`;

const sumAmounts = (amounts: readonly string[]) =>
  Effect.reduce(
    amounts,
    () => '0',
    (total: string, amount) => addPricingExactDecimals(total, amount),
  ).pipe(
    Effect.mapError((cause) =>
      unverifiablePricingPromotion('Promotion allocations exceed the exact decimal profile', cause),
    ),
  );

const negated = (amount: string): string => (comparePricingExactDecimals(amount, '0') === 0 ? '0' : `-${amount}`);

const money = <Currency extends string>(amount: string, currencyCode: Currency) => ({ amount, currencyCode });

/**
 * The NET effect of the GROSS benefit Promotion decided on TAX's lines (w81), or none for a NET set. It takes TAX's NET and
 * GROSS of each line and nothing of Pricing's own, except that TAX's NET must be the NET Pricing itself holds for that line:
 * evidence stated for other terms is never converted, and a conversion TAX's numbers cannot carry is a failure, not a guess.
 */
const grossConversionOf = Effect.fnUntraced(function* grossConversionOf(input: {
  readonly allocation: PricingDiscountFeeAllocationCompositionReady;
  readonly decision: PricingDecision;
  readonly gross: PricingGrossBasisEvidence | undefined;
  readonly ownedBenefit: ReadonlyMap<string, string>;
  readonly set: VerifiedPromotionApplicationSet['applicationSet'];
}): Effect.fn.Return<PricingPromotionGrossConversion | undefined, PricingPromotionUnverifiable> {
  const { allocation, decision, gross, ownedBenefit, set } = input;
  if (gross === undefined || set.outcome !== 'APPLIED') {
    return undefined;
  }
  const stated = new Map(gross.lines.map((line) => [line.occurrenceId, line]));
  const pricingNet = new Map(allocation.composedLines.map((line) => [line.occurrenceId, line.rawPostAllocationValue]));
  const inputs = set.lines.flatMap(({ inputAmount, occurrenceId }) => {
    const tax = stated.get(occurrenceId);
    const own = pricingNet.get(occurrenceId);
    return tax === undefined ||
      own === undefined ||
      own.currencyCode !== decision.currencyCode ||
      comparePricingExactDecimals(tax.amount, inputAmount) !== 0 ||
      comparePricingExactDecimals(roundedToPublicationScale(own.amount), tax.netAmount) !== 0
      ? []
      : [
          {
            grossAmount: tax.amount,
            grossBenefit: ownedBenefit.get(occurrenceId) ?? '0',
            netAmount: tax.netAmount,
            occurrenceId,
          },
        ];
  });
  const converted = inputs.length === set.lines.length ? convertGrossBenefitsToNet(inputs) : undefined;
  if (converted === undefined) {
    return yield* unverifiablePricingPromotion(
      "The GROSS benefit cannot be converted to NET from TAX's amounts of these lines",
    );
  }
  return { evidenceRef: gross.evidenceRef, lines: converted.map((line) => ({ ...line })) };
});

const composePromotion = Effect.fn('PricingPromotionApplication.compose')(function* composePromotion(input: {
  readonly allocation: PricingDiscountFeeAllocationCompositionReady;
  readonly candidate: PricingPromotionCandidate;
  readonly gross?: PricingGrossBasisEvidence | undefined;
  readonly replay: PricingPromotionReplay;
  readonly verified: VerifiedPromotionApplicationSet;
}): Effect.fn.Return<PricingPromotionCompositionReady, PricingPromotionUnverifiable> {
  const { allocation, candidate, gross, replay, verified } = input;
  const { candidateRef, decision } = candidate;
  const { applicationSet: set, completenessEvidence } = verified;
  const operationTime = DateTime.make(decision.operationTime);
  if (
    set.purchaseRef !== replay.pricingBasis.purchaseRef ||
    set.tenantId !== decision.tenantId ||
    verified.proofId !== replay.proofId ||
    set.currencyCode !== decision.currencyCode ||
    // Promotion answers on the basis Pricing stated: a GROSS answer is never read as NET, nor the reverse.
    (set.basisMode === 'GROSS_TAX_INCLUSIVE') !== (replay.pricingBasis.amountBasis === 'GROSS') ||
    (gross !== undefined) !== (replay.pricingBasis.amountBasis === 'GROSS')
  ) {
    return yield* unverifiablePricingPromotion(
      'Promotion answered for another purchase, Tenant, currency or monetary basis',
    );
  }
  if (
    Option.isNone(operationTime) ||
    !DateTime.isGreaterThanOrEqualTo(verified.verifiedAt, operationTime.value) ||
    !DateTime.isGreaterThan(verified.currentThrough, verified.verifiedAt)
  ) {
    return yield* unverifiablePricingPromotion('Promotion evidence is not Current for this Pricing operation');
  }
  const basisByOccurrence = new Map(replay.pricingBasis.lines.map((line) => [line.occurrenceId, line.amount]));
  const setByOccurrence = new Map(set.lines.map((line) => [line.occurrenceId, line]));
  if (
    set.lines.length !== decision.lines.length ||
    !decision.lines.every(({ occurrenceId }) => {
      const stated = basisByOccurrence.get(occurrenceId);
      const returned = setByOccurrence.get(occurrenceId);
      return (
        stated !== undefined &&
        returned !== undefined &&
        comparePricingExactDecimals(returned.inputAmount, stated) === 0
      );
    })
  ) {
    return yield* unverifiablePricingPromotion('Promotion did not evaluate exactly the stated pre-Promotion lines');
  }
  const allocations: PricingPromotionMerchandiseAllocation[] = [];
  const ownedBenefit = new Map(
    yield* Effect.forEach(
      decision.lines,
      ({ occurrenceId }) =>
        sumAmounts(
          set.applications.flatMap((application) =>
            application.allocations.flatMap((entry) => (entry.occurrenceId === occurrenceId ? [entry.amount] : [])),
          ),
        ).pipe(Effect.map((benefit): [string, string] => [occurrenceId, benefit])),
      { concurrency: 1 },
    ),
  );
  const conversion = yield* grossConversionOf({ allocation, decision, gross, ownedBenefit, set });
  const pricingNet = new Map(allocation.composedLines.map((line) => [line.occurrenceId, line.rawPostAllocationValue]));
  const lines = yield* Effect.forEach(
    decision.lines,
    Effect.fnUntraced(function* composeLine(decisionLine) {
      const { occurrenceId } = decisionLine;
      const grossMode = gross !== undefined;
      // A GROSS set reduces Pricing's own NET line by the NET effect of the GROSS benefit; a NET set reduces it directly.
      const netBefore = grossMode
        ? (pricingNet.get(occurrenceId)?.amount ?? '0')
        : (basisByOccurrence.get(occurrenceId) ?? '0');
      const benefit = ownedBenefit.get(occurrenceId) ?? '0';
      const total = grossMode
        ? (conversion?.lines.find((entry) => entry.occurrenceId === occurrenceId)?.netBenefit ?? '0')
        : benefit;
      const netAfter = yield* subtractPricingExactDecimals(netBefore, total).pipe(
        Effect.mapError((cause) =>
          unverifiablePricingPromotion('Promotion allocations exceed the exact decimal profile', cause),
        ),
      );
      if (grossMode && netAfter.startsWith('-')) {
        return yield* unverifiablePricingPromotion('The NET effect of a GROSS benefit would make a line negative');
      }
      const line = {
        catalogSelection: decisionLine.catalog.selection,
        occurrenceId,
        prePromotionValue: money(netBefore, decision.currencyCode),
        rawPreTaxValue: money(
          grossMode ? netAfter : (setByOccurrence.get(occurrenceId)?.exactRemainingAmount ?? '0'),
          decision.currencyCode,
        ),
        recipientKind: 'MERCHANDISE' as const,
      };
      // A positive GROSS allocation can round to zero NET. Keep its explicit zero reduction and the owner's
      // evidence, without adding allocations to lines that received no benefit.
      if (comparePricingExactDecimals(benefit, '0') === 0) {
        return line;
      }
      const promotionAllocation = {
        amount: money(negated(total), decision.currencyCode),
        catalogSelection: decisionLine.catalog.selection,
        occurrenceId,
        recipientKind: 'MERCHANDISE' as const,
      };
      allocations.push(promotionAllocation);
      return { ...line, promotionAllocation };
    }),
    { concurrency: 1 },
  );
  const ownerEvidence = {
    completenessEvidence: {
      // The replay confirmed the set at `verifiedAt`, so that is the observation Pricing retains.
      nextApplicabilityBoundary: DateTime.formatIso(verified.currentThrough),
      observedAt: DateTime.formatIso(verified.verifiedAt),
      ownerRevision: verified.ownerRevision,
      scope: completenessEvidence.scope,
    },
    currentness: {
      evaluatedAt: decision.operationTime,
      observedAt: DateTime.formatIso(verified.verifiedAt),
      revalidatedAt: DateTime.formatIso(verified.verifiedAt),
      status: 'CURRENT' as const,
    },
    exactPredicateRef: completenessEvidence.scope.predicateRef,
    ownerModuleId: 'commerce.promotion' as const,
    ownerRevision: verified.ownerRevision,
    provenanceRef: pricingPromotionProofRef(verified.proofId),
  };
  const shared = { applicationSet: set, ownerDecisionRevision: verified.ownerRevision, ownerEvidence };
  const appliedContribution = {
    amount: negated(
      yield* sumAmounts(
        conversion === undefined
          ? set.applications.map((application) => application.appliedBenefit)
          : conversion.lines.map(({ netBenefit }) => netBenefit),
      ),
    ),
    currencyCode: decision.currencyCode,
  };
  const applied = { ...shared, allocations, contribution: appliedContribution, outcome: 'PROMOTION_APPLIED' as const };
  const promotionOf = () => {
    if (set.outcome !== 'APPLIED') {
      return { ...shared, outcome: 'PROMOTION_NOT_APPLICABLE' as const };
    }
    return conversion === undefined ? applied : { ...applied, grossConversion: conversion };
  };
  const promotion = promotionOf();
  const completedPricingAllocationRefs = [
    ...new Set([
      replay.pricingBasis.pricingCompositionRef,
      ...allocation.allocationResults.map(
        ({ request: { source } }) => `${source.ownerModuleId}:${source.logicalFactRef}:${source.revisionRef}`,
      ),
    ]),
  ];
  return yield* Schema.decodeUnknownEffect(Schema.toType(PricingPromotionCompositionReadySchema), {
    onExcessProperty: 'error',
  })({
    candidateRef,
    completedPricingAllocationRefs,
    currentnessEvidence: {
      candidateRef,
      exactPredicateRef: ownerEvidence.exactPredicateRef,
      ownerEvidence,
      pricingCompositionRef: replay.pricingBasis.pricingCompositionRef,
      pricingCompositionRevision: replay.pricingBasis.pricingCompositionRevision,
      replay,
    },
    decision,
    lines,
    outcome: 'PROMOTION_COMPOSITION_READY',
    promotion,
    stage: 'AFTER_PRICE_TIER_FEES_ALL_PRICING_DISCOUNTS_AND_PROMOTION',
  }).pipe(
    Effect.mapError((cause) =>
      unverifiablePricingPromotion('The Promotion application set cannot be composed exactly', cause),
    ),
  );
});

/**
 * One question per calculation; the final fence asks again. An absence answer leaves the price
 * composed without Promotion.
 */
export const evaluatePricingPromotion = Effect.fn('PricingPromotionApplication.evaluate')(function* evaluate(input: {
  readonly allocation: PricingDiscountFeeAllocationCompositionReady;
  readonly candidate: PricingPromotionCandidate;
  readonly owner: PricingPromotionOwnerPort;
}): Effect.fn.Return<PricingPromotionCompositionSelection, PricingPromotionFailure> {
  const { allocation, candidate, owner } = input;
  const { ownerRequest, purchaseRef } = yield* pricingPromotionOwnerRequest(candidate.decision);
  const gross = yield* Effect.serviceOption(PricingGrossBasisEvidenceService);
  const pricingBasis = yield* pricingPromotionBasis({
    allocation,
    candidate,
    gross: Option.getOrUndefined(gross),
    observedAt: yield* trustedNow.pipe(
      Effect.mapError((cause) => unverifiablePricingPromotion('The database clock is unavailable', cause)),
    ),
    purchaseRef,
  });
  const answer = yield* owner.ask({ ownerRequest, pricingBasis }, candidate.decision);
  if (answer.claim === 'NO_APPLICABLE_OFFER') {
    return pricingPromotionAbsenceIsCurrent(answer, candidate.decision)
      ? { kind: 'PROMOTION_NOT_SELECTED' as const }
      : yield* unverifiablePricingPromotion('Promotion evidence is not Current for this Pricing operation');
  }
  const composition = yield* composePromotion({
    allocation,
    candidate,
    gross: Option.getOrUndefined(gross),
    replay: { ownerRequest, pricingBasis, proofId: answer.proofId },
    verified: answer,
  });
  return { composition, kind: 'PROMOTION_SELECTED' as const };
});
