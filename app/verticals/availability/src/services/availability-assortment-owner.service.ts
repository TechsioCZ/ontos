import { storefrontPurchaseEligibilityOperation } from '@app/assortment-storefront-contracts/storefront-purchase-eligibility';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { DateTime, Effect, Schema } from 'effect';

import type { AvailabilityAssortmentOwner } from '../../shared/domain/availability-assortment-owner.ts';
import type { AvailabilityAttestationRequest } from '../../shared/domain/availability-owner-attestation.ts';
import type { AvailabilityOwnerFailure } from '../../shared/domain/availability-owner-ports.ts';
import { ownerFailures } from './availability-owner-failures.ts';

type PurchaseEligibilityRequest = typeof storefrontPurchaseEligibilityOperation.request.Type;
type PurchaseEligibilityResponse = typeof storefrontPurchaseEligibilityOperation.response.Type;

/** Assortment's published PURCHASE eligibility of one exact Selection for an anonymous storefront visitor. */
export type AvailabilityAssortmentRead = (
  request: PurchaseEligibilityRequest,
) => Effect.Effect<CallOutcome<PurchaseEligibilityResponse>>;

const owner = 'ASSORTMENT' as const;
const { answerOf, unverifiable } = ownerFailures(owner);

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
  readEligibility: AvailabilityAssortmentRead,
): AvailabilityAssortmentOwner => ({
  attest: Effect.fn('AvailabilityAssortmentOwner.attest')(function* attest(
    input: AvailabilityAttestationRequest,
  ): Effect.fn.Return<Effect.Success<ReturnType<AvailabilityAssortmentOwner['attest']>>, AvailabilityOwnerFailure> {
    if (!isAnswerable(input)) {
      return yield* unverifiable('Assortment answers only an anonymous visitor for display');
    }
    const { subject, useBoundary } = input;
    const request = yield* Schema.decodeUnknownEffect(Schema.toType(storefrontPurchaseEligibilityOperation.request))({
      amount: subject.quantity.amount,
      marketId: subject.purchasingContext.contextVerification.request.purchasingContext.marketId,
      selection: subject.selection,
      unitRef: subject.quantity.unitRef,
    }).pipe(Effect.mapError(unverifiable));
    const answer = yield* answerOf(yield* readEligibility(request));
    if (answer.outcome === 'INDETERMINATE') {
      return yield* unverifiable(answer.outcome);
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
