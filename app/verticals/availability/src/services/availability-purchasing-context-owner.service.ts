import type { OperationalScope } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { purchasingContextResolutionOperation } from '@app/commerce-customer-context/api/purchasing-context-resolution';
import { Effect, Match, Schema } from 'effect';

import type { AvailabilityMaterialEvidence } from '../../shared/domain/availability-currentness.ts';
import {
  AvailabilityOwnerEvidenceUnavailable,
  AvailabilityOwnerEvidenceUnverifiable,
} from '../../shared/domain/availability-owner-ports.ts';
import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import {
  AvailabilityPurchasingContextSchema,
  AvailabilityVerifiedPurchasingContextSchema,
} from '../../shared/domain/availability-subject.ts';

type VerifiedContext = typeof AvailabilityVerifiedPurchasingContextSchema.Type;
type PurchasingContextResolutionRequest = typeof purchasingContextResolutionOperation.request.Type;
type PurchasingContextResolutionResponse = typeof purchasingContextResolutionOperation.response.Type;

/** Customer Context's published resolution of a context it issued, by reference alone. */
export type AvailabilityPurchasingContextRead = (
  request: PurchasingContextResolutionRequest,
) => Effect.Effect<CallOutcome<PurchasingContextResolutionResponse>>;

const owner = 'COMMERCE_PURCHASING_CONTEXT' as const;
const withCause = <Failure extends object>(failure: Failure, cause: unknown) => {
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};
const unavailable = (cause: unknown) => withCause(new AvailabilityOwnerEvidenceUnavailable({ owner }), cause);
const unverifiable = (cause: unknown) => withCause(new AvailabilityOwnerEvidenceUnverifiable({ owner }), cause);

const materialEvidence = ({ evidence, request }: VerifiedContext): AvailabilityMaterialEvidence => {
  const { currentness, ownerRevisionRef, subjectAuthority, verificationRef } = evidence;
  const material = {
    businessAt: request.operationTime,
    contractRef: 'commerce.customer-context.api.purchasing-context-resolution@1',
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
    return yield* Match.valueTags(yield* resolveReference(request), {
      Forbidden: (refusal) => Effect.fail(unavailable(refusal)),
      NotFound: (absence) => Effect.fail(unverifiable(absence)),
      Ok: ({ value }) => Effect.succeed(value),
      Rejected: (rejection) => Effect.fail(unverifiable(rejection)),
      Unavailable: (outage) => Effect.fail(unavailable(outage)),
    });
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
        ? { _tag: 'CURRENT' as const, materialEvidence: materialEvidence(current) }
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
