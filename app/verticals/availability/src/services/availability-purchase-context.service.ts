import type { AvailabilityPurchaseContext } from '@app/availability-contracts/current-availability-values';
import { PurchasePurposeScopeSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  PurchasePurposeContextEvidence,
  PurchasePurposeContextRequest,
  PurchasePurposeScope,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import type {
  VerifyPurchasePurposeContextRequest,
  VerifyPurchasePurposeContextResponse,
} from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { Effect, Match, Option, Result, Schema } from 'effect';

import type { AvailabilityCartAssortmentSubject } from '../../shared/domain/availability-cart-assortment-evidence.ts';

/**
 * Customer Context's verification of a purchase-purpose context, asked once: answered or not at all (an outage is no
 * answer). It is a typed port: Availability decides nothing about a customer from a context it has not had verified.
 */
export type PurchaseContextVerifyCall = (
  request: VerifyPurchasePurposeContextRequest,
) => Effect.Effect<Option.Option<VerifyPurchasePurposeContextResponse>>;

const sameScope = Schema.toEquivalence(PurchasePurposeScopeSchema);

/** Why a purchase-purpose context is not usable: an owner that could not answer, or one that refused it. */
export const PurchaseContextRefusalSchema = Schema.Literals(['UNAVAILABLE', 'MISMATCH', 'NOT_AUTHORIZED']);
export type PurchaseContextRefusal = typeof PurchaseContextRefusalSchema.Type;

const matchesClaim = (evidence: PurchasePurposeContextEvidence, claim: PurchasePurposeContextRequest) =>
  evidence.candidateDigest === claim.candidateDigest &&
  evidence.operation === claim.operation &&
  evidence.purpose === claim.purpose &&
  sameScope(evidence.scope, claim.scope);

const refuse = (reason: PurchaseContextRefusal) => Result.fail<PurchaseContextRefusal>(reason);

/**
 * The purchase-purpose context of one Cart candidate, verified by its owner from its own facts at this use. The subject
 * of the purchase is the holder this verified evidence names; nothing the caller states, and no display context, is
 * taken for it. A context verified for another candidate, operation or scope than the claim is a mismatch.
 */
export const verifyPurchaseContext = (
  call: PurchaseContextVerifyCall,
  { claim, contextRef }: AvailabilityPurchaseContext,
): Effect.Effect<Result.Result<PurchasePurposeContextEvidence, PurchaseContextRefusal>> =>
  call({ contextRef, request: claim }).pipe(
    Effect.map((answered) =>
      Option.match(answered, {
        onNone: () => refuse('UNAVAILABLE'),
        onSome: (outcome) =>
          Match.value(outcome).pipe(
            Match.tag('PURCHASE_CONTEXT_MISMATCH', () => refuse('MISMATCH')),
            Match.tag('PURCHASE_CONTEXT_NOT_AUTHORIZED', () => refuse('NOT_AUTHORIZED')),
            Match.tag('PURCHASE_CONTEXT_UNAVAILABLE', () => refuse('UNAVAILABLE')),
            Match.tag('PURCHASE_CONTEXT_VERIFIED', ({ evidence }) =>
              matchesClaim(evidence, claim) ? Result.succeed(evidence) : refuse('MISMATCH'),
            ),
            Match.exhaustive,
          ),
      }),
    ),
  );

/** The verified holder of a purchase, by the kind and reference Availability stores and states. */
export interface CartEvidenceHolder {
  readonly issuedTo:
    | { readonly guestEvidenceRef: string; readonly kind: 'GUEST' }
    | { readonly kind: 'RETAIL_PROFILE'; readonly principalId: string; readonly profileRef: string }
    | { readonly counterpartyRef: string; readonly kind: 'COUNTERPARTY'; readonly principalId: string };
  readonly kind: 'GUEST' | 'RETAIL_PROFILE' | 'COUNTERPARTY';
  readonly ref: string;
}

export const holderOfScope = ({ holder }: PurchasePurposeScope): CartEvidenceHolder => {
  if (holder.kind === 'GUEST') {
    const { guestEvidenceRef } = holder.continuity;
    return { issuedTo: { guestEvidenceRef, kind: 'GUEST' }, kind: 'GUEST', ref: guestEvidenceRef };
  }
  const { principalId, purchasingSubject } = holder;
  return purchasingSubject.kind === 'RETAIL_PROFILE'
    ? {
        issuedTo: { kind: 'RETAIL_PROFILE', principalId, profileRef: purchasingSubject.profileResourceId },
        kind: 'RETAIL_PROFILE',
        ref: `${principalId}:${purchasingSubject.profileResourceId}`,
      }
    : {
        issuedTo: { counterpartyRef: purchasingSubject.counterpartyResourceId, kind: 'COUNTERPARTY', principalId },
        kind: 'COUNTERPARTY',
        ref: `${principalId}:${purchasingSubject.counterpartyResourceId}`,
      };
};

/** The purchasing subject as Assortment names it, from the verified holder (never from a display context). */
export const assortmentSubjectOfScope = ({ holder }: PurchasePurposeScope): AvailabilityCartAssortmentSubject => {
  if (holder.kind === 'GUEST') {
    return { guestEvidenceRef: holder.continuity.guestEvidenceRef, kind: 'GUEST' };
  }
  return holder.purchasingSubject.kind === 'RETAIL_PROFILE'
    ? { kind: 'RETAIL_PROFILE', profileRef: holder.purchasingSubject.profileResourceId }
    : { counterpartyRef: holder.purchasingSubject.counterpartyResourceId, kind: 'COUNTERPARTY' };
};
