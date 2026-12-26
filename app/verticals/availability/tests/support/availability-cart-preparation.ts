import type {
  AvailabilityCandidateUse,
  AvailabilityPurchaseContext,
} from '@app/availability-contracts/current-availability-values';
import {
  asksAboutPurchaseCandidate,
  sameAvailabilityQuantity,
  totalAvailabilityDemand,
} from '@app/availability-contracts/current-availability-values';
import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import { AvailabilityConsumerRequestSchema } from '../../shared/domain/availability-consumer-contract.ts';
import type { AvailabilityConsumerOwner } from '../../shared/domain/availability-consumer-owner-port.ts';
import type { AvailabilityEvaluationInput } from '../../shared/domain/availability-decision.ts';
import { tenantId } from './availability-decision.ts';
import { acceptanceLater, ownerProof } from './availability-owner-acceptance.ts';

/* The scripted owners of a Cart preparation: stock and every owner's proof are controlled, the use is the real one. */

export const seller = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const evidenceRef = 'assortment-decision-1';
/** The Market and Channel of the display context and of the purchase-purpose context of these Cart preparations. */
export const cartMarketId = '33333333-3333-4333-8333-333333333333';

/**
 * One candidate decision of a stock input (a Cart preparation unless another candidate use is named), in the seller's
 * company and one Market, with every owner's proof controlled.
 */
export const cartInputOf = (
  base: AvailabilityEvaluationInput,
  use: AvailabilityCandidateUse = 'CART_PREPARATION',
): AvailabilityEvaluationInput => {
  const verification = base.subject.purchasingContext.contextVerification;
  const subject = {
    ...base.subject,
    purchasingContext: {
      contextVerification: {
        ...verification,
        evidence: {
          ...verification.evidence,
          verifiedScope: {
            ...verification.evidence.verifiedScope,
            channelId: 'B2C',
            legalEntityId: seller,
            marketId: cartMarketId,
          },
        },
        request: {
          ...verification.request,
          purchasingContext: {
            ...verification.request.purchasingContext,
            channelId: 'B2C',
            marketId: cartMarketId,
            sellingLegalEntityId: seller,
          },
        },
      },
    },
  };
  const useBoundary = { kind: use, requiredAt: base.useBoundary.requiredAt };
  return {
    ...base,
    ownerQualification: { ...base.ownerQualification, subject, useBoundary },
    policy: { ...base.policy, subject, useBoundary },
    subject,
    useBoundary,
  };
};

export const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    authContextRef: 'cart-session',
    authMethod: 'session',
    legalEntityId: seller,
    principalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    tenantId,
  }),
  correlationId: 'cart-preparation',
};

export const occurrenceOf = (input: AvailabilityEvaluationInput, ref: string, amount: string) => ({
  occurrenceRef: ref,
  quantity: { amount, unitRef: input.subject.quantity.unitRef },
});
export const candidateDigest = 'a'.repeat(64);
export const purchaseContext = {
  claim: {
    candidateDigest,
    operation: 'PREPARE',
    purpose: 'PURCHASE',
    scope: {
      channelId: 'B2C',
      holder: {
        continuity: {
          guestEvidenceRef: 'ccc:guest-evidence:11111111-1111-4111-8111-111111111111',
          guestSessionRef: 'ccc:guest-session:22222222-2222-4222-8222-222222222222',
        },
        kind: 'GUEST',
      },
      marketId: '33333333-3333-4333-8333-333333333333',
      sellingLegalEntityId: seller,
      storefrontId: '44444444-4444-4444-8444-444444444444',
      tenantId: '55555555-5555-4555-8555-555555555555',
    },
  },
  contextRef: `ccc:purchase:${'x'.repeat(40)}`,
} as const;
export const preparationRequest = (
  input: AvailabilityEvaluationInput,
  amounts: readonly string[],
  context: AvailabilityPurchaseContext = purchaseContext,
  use: AvailabilityCandidateUse = 'CART_PREPARATION',
) =>
  Schema.decodeUnknownSync(AvailabilityConsumerRequestSchema)({
    assortmentEvidenceRef: evidenceRef,
    contextResolutionRef: 'trusted-commerce-request',
    demand: amounts.map((amount, index) => occurrenceOf(input, `occurrence-${index + 1}`, amount)),
    purchaseContext: context,
    quantity: input.subject.quantity,
    representedInBundle: false,
    requestedUse: use,
    selection: input.subject.selection,
  });

export const refused = () =>
  new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'refused by the owner' });

/**
 * An owner that checks what it is asked: the request must be a purchase candidate use whose quantity is the exact sum of
 * its occurrences and the very quantity of the stored subject, and the proof is given only for the subject it was asked
 * about.
 */
export const ownerOf = (input: AvailabilityEvaluationInput): typeof AvailabilityConsumerOwner.Service => ({
  readCurrent: () => Effect.succeed(input),
  resolve: (request) => {
    const total = request.demand === undefined ? Option.none() : totalAvailabilityDemand(request.demand);
    return asksAboutPurchaseCandidate(request) &&
      Option.isSome(total) &&
      sameAvailabilityQuantity(total.value, request.quantity) &&
      sameAvailabilityQuantity(request.quantity, input.subject.quantity)
      ? Effect.succeed({
          evaluatedAt: acceptanceLater,
          representedInBundle: request.representedInBundle,
          subject: { ...input.subject, quantity: request.quantity },
          useBoundary: { kind: request.requestedUse, requiredAt: acceptanceLater },
        })
      : Effect.fail(refused());
  },
  verify: ({ evidence, useBoundary }) =>
    Effect.succeed(
      sameAvailabilityQuantity(evidence.subject.quantity, input.subject.quantity)
        ? ownerProof(evidence, useBoundary)
        : { _tag: 'INVALID' as const, reason: 'The proof was not issued for this quantity' },
    ),
});
