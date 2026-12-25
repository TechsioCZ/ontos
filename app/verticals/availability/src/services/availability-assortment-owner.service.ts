import {
  STOREFRONT_PURCHASE_ELIGIBILITY_ITEMS_MAXIMUM,
  storefrontPurchaseEligibilityOperation,
} from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import type { StorefrontPurchaseEligibilityAnswer } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { DateTime, Effect, Schema } from 'effect';

import type { AvailabilityAssortmentOwner } from '../../shared/domain/availability-assortment-owner.ts';
import type { AvailabilityAttestationRequest } from '../../shared/domain/availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import { ownerFailures } from './availability-owner-failures.ts';
import { mapAnswer, ok, outcomesForSet } from './availability-owner-set-call.ts';
import type { AskOwnerTogether } from './availability-owner-set-call.ts';

type PurchaseEligibilityRequest = typeof storefrontPurchaseEligibilityOperation.request.Type;
type PurchaseEligibilityResponse = typeof storefrontPurchaseEligibilityOperation.response.Type;

/** Assortment's published PURCHASE eligibility of exact Selections for an anonymous storefront visitor. */
export type AvailabilityAssortmentRead = (
  request: PurchaseEligibilityRequest,
) => Effect.Effect<CallOutcome<PurchaseEligibilityResponse>>;

/** What Assortment says of the one Selection a request names. */
export type AvailabilityPurchaseDecisionRead = (
  request: PurchaseEligibilityRequest,
) => Effect.Effect<CallOutcome<StorefrontPurchaseEligibilityAnswer>>;

const sameMarket = (left: PurchaseEligibilityRequest, right: PurchaseEligibilityRequest) =>
  left.marketId === right.marketId;

/** The Selections of one set in one Market are put in one read; Assortment decides each of them on its own. */
export const purchaseDecisionsForSet = (readEligibility: AvailabilityAssortmentRead) => {
  const ask: AskOwnerTogether<PurchaseEligibilityRequest, StorefrontPurchaseEligibilityAnswer> = (askers) =>
    readEligibility({ items: askers.flatMap(({ items }) => items), marketId: askers[0].marketId }).pipe(
      Effect.map((outcome) => mapAnswer(outcome, ({ answers }) => answers.map(ok))),
    );
  return (requests: readonly PurchaseEligibilityRequest[]) =>
    outcomesForSet(requests, { ask, askersMaximum: STOREFRONT_PURCHASE_ELIGIBILITY_ITEMS_MAXIMUM, same: sameMarket });
};

const owner = 'ASSORTMENT' as const;
const { answerOf, unavailable, unverifiable } = ownerFailures(owner);

/**
 * Assortment's published answer speaks about an anonymous B2C visitor and is used for display only, because a Guest
 * context is not owner-backed (ADR-0036). Any other subject or use has no answer here.
 */
export const isAnswerable = ({ subject, useBoundary }: AvailabilityAttestationRequest): boolean => {
  const { request } = subject.purchasingContext.contextVerification;
  return (
    request.subject.kind === 'GUEST' &&
    request.purchasingContext.channelId === 'B2C' &&
    useBoundary.kind === 'INFORMATIONAL'
  );
};

/**
 * Commerce Assortment of one governed execution. It is asked for every use and nothing is kept. Only its own ELIGIBLE
 * attests the Selection; without such an answer Availability claims nothing.
 */
export const availabilityAssortmentOwnerService = (
  readDecision: AvailabilityPurchaseDecisionRead,
): AvailabilityAssortmentOwner => ({
  attest: Effect.fn('AvailabilityAssortmentOwner.attest')(function* attest(
    input: AvailabilityAttestationRequest,
  ): Effect.fn.Return<Effect.Success<ReturnType<AvailabilityAssortmentOwner['attest']>>, AvailabilityOwnerFailure> {
    if (!isAnswerable(input)) {
      return yield* unverifiable('Assortment answers only an anonymous visitor for display');
    }
    const { subject, useBoundary } = input;
    const request = yield* Schema.decodeUnknownEffect(Schema.toType(storefrontPurchaseEligibilityOperation.request))({
      items: [{ amount: subject.quantity.amount, selection: subject.selection, unitRef: subject.quantity.unitRef }],
      marketId: subject.purchasingContext.contextVerification.request.purchasingContext.marketId,
    }).pipe(Effect.mapError(unverifiable));
    const answer = yield* answerOf(yield* readDecision(request));
    if (answer.outcome === 'INDETERMINATE') {
      return yield* unverifiable(answer.outcome);
    }
    if (answer.outcome === 'UNAVAILABLE') {
      return yield* unavailable(answer.outcome);
    }
    if (answer.outcome === 'INELIGIBLE') {
      return { _tag: 'NOT_CURRENT' as const, reason: 'ASSORTMENT_INELIGIBLE' };
    }
    return {
      _tag: 'CURRENT' as const,
      materialEvidence: {
        businessAt: useBoundary.requiredAt,
        contractRef: 'commerce.assortment.api.storefront-purchase-eligibility@1',
        evidenceRef: answer.decisionEvidenceId,
        invalidationConditions: [
          'ASSORTMENT_CONFIGURATION_CHANGED',
          'CATALOG_CLASSIFICATION_CHANGED',
          'CATALOG_SELECTION_CHANGED',
        ],
        observedAt: DateTime.formatIso(answer.decidedAt),
        owner,
        sourceRevisionRefs: answer.sourceRevisionRefs,
        validFrom: useBoundary.requiredAt,
      },
    };
  }),
});
