import type { OperationalScope } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { purchasingContextResolutionOperation } from '@app/commerce-customer-context-contracts/purchasing-context-resolution';
import { Effect, Schema } from 'effect';

import type { AvailabilityMaterialEvidence } from '../../shared/domain/availability-currentness.ts';
import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import {
  AvailabilityPurchasingContextSchema,
  AvailabilityVerifiedPurchasingContextSchema,
} from '../../shared/domain/availability-subject.ts';
import { ownerFailures } from './availability-owner-failures.ts';
import { outcomesForSet, sameAnswerForAll } from './availability-owner-set-call.ts';
import type { AskOwnerTogether } from './availability-owner-set-call.ts';

type VerifiedContext = typeof AvailabilityVerifiedPurchasingContextSchema.Type;
type PurchasingContextResolutionRequest = typeof purchasingContextResolutionOperation.request.Type;
type PurchasingContextResolutionResponse = typeof purchasingContextResolutionOperation.response.Type;

/** Customer Context's published resolution of a context it issued, by reference alone. */
export type AvailabilityPurchasingContextRead = (
  request: PurchasingContextResolutionRequest,
) => Effect.Effect<CallOutcome<PurchasingContextResolutionResponse>>;

const sameReference = Schema.toEquivalence(purchasingContextResolutionOperation.request);

/** The items of one set rest on one purchasing context: one resolution answers all who ask for it in the same round. */
export const purchasingContextForSet = (resolveReference: AvailabilityPurchasingContextRead) => {
  // One resolution, handed to everyone who asked for it.
  const ask: AskOwnerTogether<PurchasingContextResolutionRequest, PurchasingContextResolutionResponse> = (askers) =>
    resolveReference(askers[0]).pipe(Effect.map((outcome) => sameAnswerForAll(askers, outcome)));
  return (requests: readonly PurchasingContextResolutionRequest[]) =>
    outcomesForSet(requests, { ask, askersMaximum: requests.length, same: sameReference });
};

const owner = 'COMMERCE_PURCHASING_CONTEXT' as const;
const { answerOf, unverifiable } = ownerFailures(owner);

/** The verified purchasing context as the Availability material evidence of its owner, by the contract that answered. */
export const verifiedContextMaterialEvidence = (
  { evidence, request }: VerifiedContext,
  contractRef = 'commerce.customer-context.api.purchasing-context-resolution@1',
): AvailabilityMaterialEvidence => {
  const { currentness, ownerRevisionRef, subjectAuthority, verificationRef } = evidence;
  const material = {
    businessAt: request.operationTime,
    contractRef,
    evidenceRef: verificationRef,
    invalidationConditions: ['PURCHASING_CONTEXT_EXPIRED', 'PURCHASING_CONTEXT_NO_LONGER_CURRENT'],
    observedAt: currentness.observedAt,
    owner,
    sourceRevisionRefs: [ownerRevisionRef, subjectAuthority.subjectAuthorityRevisionRef],
    validFrom: currentness.validFrom,
  };
  return currentness.validTo === null ? material : { ...material, validUntil: currentness.validTo };
};

const sameRequest = Schema.toEquivalence(AvailabilityVerifiedPurchasingContextSchema.fields.request);

/** The published answer is accepted only as the complete owner-verified context Availability's subject requires. */
const verifiedContext = (answer: PurchasingContextResolutionResponse) =>
  Schema.decodeUnknownEffect(AvailabilityVerifiedPurchasingContextSchema)(answer).pipe(Effect.mapError(unverifiable));

/**
 * Commerce Customer Context of one governed execution: it resolves the reference the caller was issued, as the same
 * Principal and trusted Storefront, and is asked again before the decision is used. The reference proves nothing.
 */
export const availabilityPurchasingContextOwnerService = (
  resolveReference: AvailabilityPurchasingContextRead,
  scope: OperationalScope,
): AvailabilityPurchasingContextOwner => {
  const ask = Effect.fn('AvailabilityPurchasingContextOwner.ask')(function* ask(
    contextRef: string,
    operationTime?: string,
  ) {
    const reference = operationTime === undefined ? { contextRef } : { contextRef, operationTime };
    const request = yield* Schema.decodeUnknownEffect(Schema.toType(purchasingContextResolutionOperation.request))(
      reference,
    ).pipe(Effect.mapError(unverifiable));
    return yield* answerOf(yield* resolveReference(request));
  });

  return {
    attest: Effect.fn('AvailabilityPurchasingContextOwner.attest')(function* attest({ subject, useBoundary }) {
      const { request } = subject.purchasingContext.contextVerification;
      const answer = yield* ask(request.purchasingContext.contextRef, useBoundary.requiredAt);
      if (answer.outcome !== 'PURCHASE_CONTEXT_VERIFIED') {
        return { _tag: 'NOT_CURRENT' as const, reason: 'PURCHASING_CONTEXT_NOT_CURRENT' };
      }
      const current = yield* verifiedContext(answer);
      return sameRequest(current.request, request)
        ? { _tag: 'CURRENT' as const, materialEvidence: verifiedContextMaterialEvidence(current) }
        : { _tag: 'NOT_CURRENT' as const, reason: 'PURCHASING_CONTEXT_CHANGED' };
    }),
    resolve: Effect.fn('AvailabilityPurchasingContextOwner.resolve')(function* resolve({ contextResolutionRef }) {
      const answer = yield* ask(contextResolutionRef);
      if (answer.outcome !== 'PURCHASE_CONTEXT_VERIFIED') {
        return yield* unverifiable(answer.outcome);
      }
      const contextVerification = yield* verifiedContext(answer);
      const { ownerRef, ownerRevisionRef } = contextVerification.evidence;
      const dimensions = { ownerRef, ownerRevisionRef };
      // Customer Context answers a reference only for the trusted Storefront it was issued to.
      const storefrontRef = scope.trustedStorefrontId;
      return yield* Schema.decodeUnknownEffect(Schema.toType(AvailabilityPurchasingContextSchema))({
        contextVerification,
        dimensions: storefrontRef === undefined ? dimensions : { ...dimensions, storefrontRef },
      }).pipe(Effect.mapError(unverifiable));
    }),
  };
};
