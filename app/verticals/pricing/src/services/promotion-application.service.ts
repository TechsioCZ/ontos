/**
 * Pricing's consumption of the Promotion application set (#1171, adopted under #894).
 *
 * Pricing states its own pre-Promotion NET basis, asks the Promotion owner for the Current proof of
 * this purchase and applies the returned allocations exactly once. It decides no eligibility, ranking
 * or amount. Only the owner can say that no offer reaches the purchase; a missing owner is a typed
 * failure, never an absent Promotion.
 */
import type { PricingDecision } from '@app/pricing-contracts/pricing-decision';
import { addPricingExactDecimals, comparePricingExactDecimals } from '@app/pricing-contracts/domain/exact-decimal';
import type { VerifiedPromotionApplicationSet } from '@app/pricing-contracts/domain/promotion-application-set';
import { PricingPromotionCompositionReadySchema } from '@app/pricing-contracts/domain/promotion-composition';
import type {
  PricingPromotionCompositionReady,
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

export { PricingPromotionUnavailable } from './pricing-promotion-unavailable.ts';
export { PricingPromotionUnverifiable } from './pricing-promotion-unverifiable.ts';

export type PricingPromotionFailure = PricingPromotionUnavailable | PricingPromotionUnverifiable;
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

/** The purchase Promotion evaluates, line for line from the decision. A price read enters no Voucher. */
export const pricingPromotionOwnerRequest = (decision: PricingDecision) => {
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
    voucherChoices: { product: [] },
  }).pipe(
    Effect.flatMap(Schema.encodeEffect(Schema.toCodecJson(PromotionEvaluationRequestSchema))),
    Effect.map((ownerRequest) => ({ ownerRequest, purchaseRef })),
    Effect.mapError((cause) =>
      unverifiablePricingPromotion('The decision cannot be stated as a Promotion purchase', cause),
    ),
  );
};

/** An absence answer is as bound to this Tenant and operation as a proof is. */
export const pricingPromotionAbsenceIsCurrent = (
  offer: PromotionNoApplicableOffer,
  decision: PricingDecision,
): boolean => {
  const operationTime = DateTime.make(decision.operationTime);
  return (
    offer.tenantId === decision.tenantId &&
    Option.isSome(operationTime) &&
    DateTime.isGreaterThanOrEqualTo(offer.verifiedAt, operationTime.value) &&
    DateTime.isGreaterThan(offer.currentThrough, offer.verifiedAt)
  );
};

const compositionRefOf = (candidateRef: string): string =>
  `commerce.pricing:composition:${computeCanonicalValueHash(candidateRef)}`;

/**
 * Pricing's NET line values after Price, Tier, Fees and all Pricing Discounts. Issue and every replay
 * state the same reference, revision and amounts; only the presentation window is new.
 */
export const pricingPromotionBasis = (input: {
  readonly allocation: PricingDiscountFeeAllocationCompositionReady;
  readonly candidate: PricingPromotionCandidate;
  readonly observedAt: DateTime.Utc;
  readonly purchaseRef: string;
}): Effect.Effect<PricingPromotionReplay['pricingBasis'], PricingPromotionUnverifiable> => {
  const { allocation, candidate, observedAt, purchaseRef } = input;
  const { decision } = candidate;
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
      unverifiablePricingPromotion('The pre-Promotion Pricing values do not cover every original line exactly once'),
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
    validUntil: observedAt.pipe(DateTime.add({ seconds: PRICING_PROMOTION_BASIS_WINDOW_SECONDS }), DateTime.formatIso),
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

const composePromotion = Effect.fn('PricingPromotionApplication.compose')(function* composePromotion(input: {
  readonly allocation: PricingDiscountFeeAllocationCompositionReady;
  readonly candidate: PricingPromotionCandidate;
  readonly replay: PricingPromotionReplay;
  readonly verified: VerifiedPromotionApplicationSet;
}): Effect.fn.Return<PricingPromotionCompositionReady, PricingPromotionUnverifiable> {
  const { allocation, candidate, replay, verified } = input;
  const { candidateRef, decision } = candidate;
  const { applicationSet: set, completenessEvidence } = verified;
  const operationTime = DateTime.make(decision.operationTime);
  if (
    set.purchaseRef !== replay.pricingBasis.purchaseRef ||
    set.tenantId !== decision.tenantId ||
    verified.proofId !== replay.proofId ||
    set.currencyCode !== decision.currencyCode ||
    set.basisMode !== 'NET_TAX_EXCLUSIVE'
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
  const lines = yield* Effect.forEach(
    decision.lines,
    Effect.fnUntraced(function* composeLine(decisionLine) {
      const { occurrenceId } = decisionLine;
      const total = yield* sumAmounts(
        set.applications.flatMap((application) =>
          application.allocations.flatMap((entry) => (entry.occurrenceId === occurrenceId ? [entry.amount] : [])),
        ),
      );
      const line = {
        catalogSelection: decisionLine.catalog.selection,
        occurrenceId,
        prePromotionValue: money(basisByOccurrence.get(occurrenceId) ?? '0', decision.currencyCode),
        rawPreTaxValue: money(setByOccurrence.get(occurrenceId)?.exactRemainingAmount ?? '0', decision.currencyCode),
        recipientKind: 'MERCHANDISE' as const,
      };
      if (comparePricingExactDecimals(total, '0') === 0) {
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
  const promotion =
    set.outcome === 'APPLIED'
      ? {
          ...shared,
          allocations,
          contribution: {
            amount: negated(yield* sumAmounts(set.applications.map((application) => application.appliedBenefit))),
            currencyCode: decision.currencyCode,
          },
          outcome: 'PROMOTION_APPLIED' as const,
        }
      : { ...shared, outcome: 'PROMOTION_NOT_APPLICABLE' as const };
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
  const pricingBasis = yield* pricingPromotionBasis({
    allocation,
    candidate,
    observedAt: yield* DateTime.now,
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
    replay: { ownerRequest, pricingBasis, proofId: answer.proofId },
    verified: answer,
  });
  return { composition, kind: 'PROMOTION_SELECTED' as const };
});
