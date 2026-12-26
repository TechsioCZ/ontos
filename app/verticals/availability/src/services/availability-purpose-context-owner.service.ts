import type { AvailabilityPurchaseContext } from '@app/availability-contracts/current-availability-values';
import type { PurchasePurposeContextEvidence } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchasePurposePurchasingContextRequest,
  PurchasePurposePurchasingContextResponse,
} from '@app/commerce-customer-context/api/purchase-purpose-purchasing-context';
import type { OperationalScope } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Option, Ref, Schema } from 'effect';

import type { AvailabilityPurchasingContextOwner } from '../../shared/domain/availability-purchasing-context-owner.ts';
import {
  AvailabilityPurchasingContextSchema,
  AvailabilityVerifiedPurchasingContextSchema,
} from '../../shared/domain/availability-subject.ts';
import { sameCommerceScope } from './availability-cart-context-owner.ts';
import { ownerFailures } from './availability-owner-failures.ts';
import { verifiedContextMaterialEvidence } from './availability-purchasing-context-owner.service.ts';

type DisplayContext = typeof AvailabilityPurchasingContextSchema.Type;
type VerifiedContext = typeof AvailabilityVerifiedPurchasingContextSchema.Type;

/** Customer Context's published Purchasing Context of a purchase-purpose context, by the claim it was verified for. */
export type PurchasePurposePurchasingContextRead = (
  request: PurchasePurposePurchasingContextRequest,
) => Effect.Effect<CallOutcome<PurchasePurposePurchasingContextResponse>>;

const PURPOSE_CONTEXT_CONTRACT_REF = 'commerce.customer-context.api.purchase-purpose-purchasing-context@1';

const { answerOf, unverifiable } = ownerFailures('COMMERCE_PURCHASING_CONTEXT');

const sameRequest = Schema.toEquivalence(AvailabilityVerifiedPurchasingContextSchema.fields.request);

/**
 * Whether the context states exactly the holder the verified purchase-purpose context names: the Principal and its
 * Retail Profile or Counterparty (with that Counterparty's Purchasing Profile as the owner states it), or the Guest
 * continuity. A context of another holder is never the context of this purchase.
 */
export const statesHolder = (context: VerifiedContext, { scope }: Pick<PurchasePurposeContextEvidence, 'scope'>) => {
  const { holder } = scope;
  const { actor, subject } = context.request;
  if (holder.kind === 'GUEST') {
    return (
      actor.kind === 'GUEST' &&
      subject.kind === 'GUEST' &&
      subject.guestEvidenceRef === holder.continuity.guestEvidenceRef &&
      subject.guestSessionRef === holder.continuity.guestSessionRef
    );
  }
  if (
    actor.kind !== 'AUTHENTICATED_CUSTOMER' ||
    actor.principalId !== holder.principalId ||
    subject.kind !== 'PROFILE'
  ) {
    return false;
  }
  const { authorizationSubject, profileRef } = subject;
  return holder.purchasingSubject.kind === 'RETAIL_PROFILE'
    ? authorizationSubject.kind === 'RETAIL' && profileRef.resourceId === holder.purchasingSubject.profileResourceId
    : authorizationSubject.kind === 'COUNTERPARTY' &&
        authorizationSubject.counterpartyRef.resourceId === holder.purchasingSubject.counterpartyResourceId;
};

/**
 * The purchasing context of a Cart preparation, from the owner of the holder's facts (E29 #1954): Customer Context
 * states the Channel, Market, Profile (a Counterparty's Purchasing Profile included) or Guest continuity of the holder
 * of the purchase-purpose context, bound to its candidate digest and operation, and is asked again before the decision
 * is used. No display context is opened, because one opens only for the Principal it was issued to, and no Principal of
 * this request is taken for the holder. A context that is not the holder's, scope or Storefront is unverifiable; an
 * owner that cannot answer is an outage, and neither is replaced by another answer.
 */
export const availabilityPurposeContextOwnerService = (
  read: PurchasePurposePurchasingContextRead,
  purchaseContext: AvailabilityPurchaseContext,
  verified: PurchasePurposeContextEvidence,
  scope: OperationalScope,
  resolved: Ref.Ref<Option.Option<DisplayContext>>,
): AvailabilityPurchasingContextOwner => {
  const ask = Effect.fn('AvailabilityPurposeContextOwner.ask')(function* ask(operationTime?: string) {
    const stated = { contextRef: purchaseContext.contextRef, request: purchaseContext.claim };
    const request: PurchasePurposePurchasingContextRequest =
      operationTime === undefined ? stated : { ...stated, operationTime };
    const answer = yield* answerOf(yield* read(request));
    if (answer.outcome !== 'PURCHASE_CONTEXT_VERIFIED') {
      return Option.none<VerifiedContext>();
    }
    const current = yield* Schema.decodeUnknownEffect(AvailabilityVerifiedPurchasingContextSchema)(answer).pipe(
      Effect.mapError(unverifiable),
    );
    return statesHolder(current, verified) ? Option.some(current) : Option.none<VerifiedContext>();
  });

  return {
    attest: Effect.fn('AvailabilityPurposeContextOwner.attest')(function* attest({ subject, useBoundary }) {
      const { request } = subject.purchasingContext.contextVerification;
      const current = yield* ask(useBoundary.requiredAt);
      if (Option.isNone(current)) {
        return { _tag: 'NOT_CURRENT' as const, reason: 'PURCHASING_CONTEXT_NOT_CURRENT' };
      }
      return sameRequest(current.value.request, request)
        ? {
            _tag: 'CURRENT' as const,
            materialEvidence: verifiedContextMaterialEvidence(current.value, PURPOSE_CONTEXT_CONTRACT_REF),
          }
        : { _tag: 'NOT_CURRENT' as const, reason: 'PURCHASING_CONTEXT_CHANGED' };
    }),
    resolve: Effect.fn('AvailabilityPurposeContextOwner.resolve')(function* resolve() {
      const current = yield* ask();
      if (Option.isNone(current)) {
        return yield* unverifiable('The purchase-purpose context has no current purchasing context of its holder');
      }
      const { ownerRef, ownerRevisionRef } = current.value.evidence;
      const dimensions = { ownerRef, ownerRevisionRef };
      // Customer Context answers a context only for the trusted Storefront it was issued to.
      const storefrontRef = scope.trustedStorefrontId;
      const context = yield* Schema.decodeUnknownEffect(Schema.toType(AvailabilityPurchasingContextSchema))({
        contextVerification: current.value,
        dimensions: storefrontRef === undefined ? dimensions : { ...dimensions, storefrontRef },
      }).pipe(Effect.mapError(unverifiable));
      if (!sameCommerceScope(context, verified)) {
        return yield* unverifiable('The purchasing context is not the commerce scope of the purchase');
      }
      yield* Ref.set(resolved, Option.some(context));
      return context;
    }),
  };
};
