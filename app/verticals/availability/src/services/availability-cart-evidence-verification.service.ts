import type {
  AvailabilityConsumerRequest,
  AvailabilityPurchaseContext,
  AvailabilityConsumerResponse,
  AvailabilityCartEvidenceVerifyRequest,
  AvailabilityCartEvidenceVerifyResponse,
} from '@app/availability-contracts/current-availability-values';
import { AvailabilityConsumerRequestSchema } from '@app/availability-contracts/current-availability-values';
import type { OperationalScope, ReadHandlerUnavailable } from '@app/core-runtime';
import { trustedNowAtLatest } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';

import type {
  CartEvidenceBinding,
  StoredCartPreparation,
} from '../../shared/domain/availability-cart-evidence-binding.ts';
import { bindingMismatch, loadCartEvidence, storedPreparationOf } from './availability-cart-evidence.service.ts';
import type { CartEvidenceTransactions } from './availability-cart-evidence.service.ts';
import { claimMatchesOperation } from './availability-cart-verifier.ts';
import { holderOfScope } from './availability-purchase-context.service.ts';

/**
 * What a verification of issued Cart evidence of one execution has: its transactions and the same decision asked again
 * now of Availability's own facts, the stored binding and the current stock evidence. Customer Context and Assortment are
 * not asked here: the Cart verifies each owner's reference with that owner itself.
 */
export interface CartEvidenceVerificationPorts {
  readonly decideAgain: (
    request: AvailabilityConsumerRequest,
    basis: {
      readonly binding: CartEvidenceBinding;
      readonly purchaseContext: AvailabilityPurchaseContext;
      readonly stored: StoredCartPreparation;
    },
  ) => Effect.Effect<AvailabilityConsumerResponse, ReadHandlerUnavailable>;
  readonly inTransaction: CartEvidenceTransactions;
  readonly scope: OperationalScope;
}

const UNAVAILABLE = { status: 'UNAVAILABLE' } as const;

const decodeRequest = Schema.decodeUnknownEffect(AvailabilityConsumerRequestSchema);

/**
 * Verifies an issued Cart availability reference: it must be this Tenant's and legal entity's, bound to exactly this
 * candidate, operation and holder, within its validity, and the stock proof it rests on must hold now for the exact use
 * it was issued for, which the answer states. The holder is the
 * one the claim names; the Cart has had the purchase-purpose context verified by its owner. What cannot be asked is
 * UNAVAILABLE; it is never stated CURRENT.
 */
export const verifyCartAvailabilityEvidence = Effect.fn('AvailabilityCartEvidence.verify')(function* verify(
  input: AvailabilityCartEvidenceVerifyRequest,
  ports: CartEvidenceVerificationPorts,
): Effect.fn.Return<AvailabilityCartEvidenceVerifyResponse> {
  const { claim } = input.purchaseContext;
  if (!claimMatchesOperation(claim.scope, ports.scope)) {
    return { reason: 'CONTEXT', status: 'MISMATCH' };
  }
  if (claim.candidateDigest !== input.candidateDigest) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  const loaded = yield* loadCartEvidence(ports.inTransaction, input.evidenceRef).pipe(Effect.option);
  if (Option.isNone(loaded)) {
    return UNAVAILABLE;
  }
  if (Option.isNone(loaded.value)) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  const binding = loaded.value.value;
  const holder = holderOfScope(claim.scope);
  const mismatch = bindingMismatch(binding, input, holder);
  if (mismatch !== undefined) {
    return mismatch;
  }
  const now = yield* trustedNowAtLatest.pipe(Effect.orDie);
  if (DateTime.isGreaterThanOrEqualTo(now, binding.validUntil)) {
    return { status: 'STALE' };
  }
  const stored = yield* storedPreparationOf(binding);
  if (Option.isNone(stored)) {
    return UNAVAILABLE;
  }
  const { requestedUse: storedUse, ...preparation } = stored.value.preparation;
  // The use the evidence was issued for is the use decided again: a preparation never answers for a submission.
  const requestedUse = storedUse ?? 'CART_PREPARATION';
  const request = yield* decodeRequest({
    ...preparation,
    contextResolutionRef: 'cart-evidence-verification',
    purchaseContext: input.purchaseContext,
    requestedUse,
  }).pipe(Effect.option);
  if (Option.isNone(request)) {
    return UNAVAILABLE;
  }
  // The same decision, asked again now over what Availability kept and the stock it rests on.
  const decided = yield* ports
    .decideAgain(request.value, { binding, purchaseContext: input.purchaseContext, stored: stored.value })
    .pipe(Effect.option);
  if (Option.isNone(decided)) {
    return UNAVAILABLE;
  }
  const current = decided.value.currentDecision;
  const known =
    current.authority === 'CURRENT_EXACT_USE' &&
    current.currentness === 'OWNER_VERIFIED_CURRENT' &&
    current.useBoundary.kind === requestedUse;
  if (known && current.outcome === binding.outcome) {
    return {
      candidateDigest: binding.candidateDigest,
      evidenceRef: input.evidenceRef,
      issuedTo: holder.issuedTo,
      operation: binding.operation,
      outcome: binding.outcome,
      quantity: preparation.quantity,
      requestedUse,
      selection: preparation.selection,
      status: 'CURRENT',
      validUntil: DateTime.formatIso(binding.validUntil),
    };
  }
  // Another known outcome, or a proof of the decision that no longer holds, is a decision that changed; an owner that
  // could not answer is not.
  const changed =
    (known && (current.outcome === 'AVAILABLE' || current.outcome === 'UNAVAILABLE')) ||
    current.reasons.includes('OWNER_EVIDENCE_INVALID') ||
    current.reasons.includes('STALE');
  return changed ? { status: 'STALE' } : UNAVAILABLE;
});
