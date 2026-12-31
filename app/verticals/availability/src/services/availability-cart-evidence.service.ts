import { AVAILABILITY_CART_EVIDENCE_REF_PREFIX } from '@app/availability-contracts/current-availability-values';
import type {
  AvailabilityCartEvidence,
  AvailabilityCartEvidenceVerifyRequest,
  AvailabilityCartEvidenceVerifyResponse,
  AvailabilityConsumerRequest,
  AvailabilityConsumerResponse,
} from '@app/availability-contracts/current-availability-values';
import type { PurchasePurposeContextEvidence } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNowAtEarliest } from '@app/core-runtime';
import type { TransactionAborted } from '@app/core-runtime/sdk';
import { DateTime, Effect, Option, Schema } from 'effect';

import { StoredCartPreparationSchema } from '../../shared/domain/availability-cart-evidence-binding.ts';
import type {
  CartEvidenceBinding,
  StoredCartPreparation,
} from '../../shared/domain/availability-cart-evidence-binding.ts';
import { findCartEvidenceBinding, insertCartEvidenceBinding } from './availability-cart-evidence.repository.ts';
import { holderOfScope } from './availability-purchase-context.service.ts';
import type { CartEvidenceHolder } from './availability-purchase-context.service.ts';

const encodeStored = Schema.encodeUnknownEffect(StoredCartPreparationSchema);
const decodeStored = Schema.decodeUnknownEffect(Schema.toType(StoredCartPreparationSchema));

const bindingIdOf = (evidenceRef: string) => evidenceRef.slice(AVAILABILITY_CART_EVIDENCE_REF_PREFIX.length);
const toInstant = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const epochOf = (instant: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(instant));

/** The one transaction of an execution: its executor and trusted scope. */
export interface AvailabilityCartEvidenceTransaction {
  readonly scope: OperationalScope;
  readonly transaction: ScopedTransactionExecutor;
}

/** The transactions of one execution: each is its own, and none overlaps a call to another owner. */
export type CartEvidenceTransactions = <A, E>(
  body: (services: AvailabilityCartEvidenceTransaction) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | TransactionAborted>;

/** What the evidence is valid until: the earliest end of every owner proof it rests on, and of the context itself. */
const validUntilOf = (
  decision: AvailabilityConsumerResponse['currentDecision'],
  verified: PurchasePurposeContextEvidence,
  displayValidTo: string | null,
) =>
  Math.min(
    epochOf(verified.currentness.validTo),
    ...(displayValidTo === null ? [] : [epochOf(displayValidTo)]),
    ...decision.materialEvidence.flatMap(({ validUntil }) => (validUntil === undefined ? [] : [epochOf(validUntil)])),
  );

/**
 * Binds the known outcome of one candidate decision (a Cart preparation, or a checkout submission of the candidate) to
 * the candidate it was asked for: AVAILABLE or UNAVAILABLE on exact current authority of exactly that use, for the holder
 * Customer Context verified. An undecided or merely informational answer binds nothing, and no reservation is made. A
 * binding that cannot be stored is no evidence: the answer stays, unbound.
 */
export const issueCartEvidence = Effect.fn('AvailabilityCartEvidence.issue')(function* issue(facts: {
  readonly context: StoredCartPreparation['purchasingContext'];
  readonly inTransaction: CartEvidenceTransactions;
  readonly request: AvailabilityConsumerRequest;
  readonly result: AvailabilityConsumerResponse;
  readonly verified: PurchasePurposeContextEvidence;
}): Effect.fn.Return<Option.Option<AvailabilityCartEvidence>> {
  const { context, request, result, verified } = facts;
  const decision = result.currentDecision;
  const outcome = decision.outcome === 'AVAILABLE' || decision.outcome === 'UNAVAILABLE' ? decision.outcome : undefined;
  if (
    outcome === undefined ||
    decision.authority !== 'CURRENT_EXACT_USE' ||
    decision.currentness !== 'OWNER_VERIFIED_CURRENT' ||
    decision.useBoundary.kind !== request.requestedUse ||
    (request.requestedUse !== 'CART_PREPARATION' && request.requestedUse !== 'CHECKOUT_SUBMISSION') ||
    request.demand === undefined ||
    request.assortmentEvidenceRef === undefined
  ) {
    return Option.none();
  }
  const issuedAt = yield* trustedNowAtEarliest.pipe(Effect.orDie);
  const validUntil = validUntilOf(decision, verified, context.contextVerification.evidence.currentness.validTo);
  if (validUntil <= DateTime.toEpochMillis(issuedAt)) {
    return Option.none();
  }
  const holder = holderOfScope(verified.scope);
  const preparation = {
    assortmentEvidenceRef: request.assortmentEvidenceRef,
    demand: request.demand,
    quantity: request.quantity,
    representedInBundle: request.representedInBundle,
    selection: request.selection,
  };
  const stored = yield* encodeStored({
    preparation:
      request.requestedUse === 'CHECKOUT_SUBMISSION'
        ? { ...preparation, requestedUse: 'CHECKOUT_SUBMISSION' as const }
        : preparation,
    purchasingContext: context,
  }).pipe(Effect.option);
  if (Option.isNone(stored)) {
    return Option.none();
  }
  const binding: CartEvidenceBinding = {
    candidateDigest: verified.candidateDigest,
    contextDigest: computeCanonicalValueHash(verified.contextRef),
    issuedAt,
    operation: verified.operation,
    outcome,
    request: stored.value,
    subjectKind: holder.kind,
    subjectRef: holder.ref,
    validUntil: DateTime.makeUnsafe(validUntil),
  };
  const bindingId = yield* facts
    .inTransaction(({ scope, transaction }) => insertCartEvidenceBinding(transaction, scope, binding))
    .pipe(Effect.option);
  return bindingId.pipe(
    Option.map((id) => ({
      candidateDigest: verified.candidateDigest,
      evidenceRef: `${AVAILABILITY_CART_EVIDENCE_REF_PREFIX}${id}`,
      validUntil: toInstant(validUntil),
    })),
  );
});

/** The kept binding of a reference: `None` for one this owner never issued, a failure for a store that cannot answer. */
export const loadCartEvidence = (inTransaction: CartEvidenceTransactions, evidenceRef: string) =>
  inTransaction(({ scope, transaction }) => findCartEvidenceBinding(transaction, scope, bindingIdOf(evidenceRef)));

/** What the binding kept, decoded; `None` when it cannot be read as the preparation it was issued for. */
export const storedPreparationOf = ({ request }: CartEvidenceBinding) => decodeStored(request).pipe(Effect.option);

/** Why a kept binding is not the use being verified: another candidate, operation or holder. */
export const bindingMismatch = (
  binding: CartEvidenceBinding,
  input: AvailabilityCartEvidenceVerifyRequest,
  holder: CartEvidenceHolder,
): AvailabilityCartEvidenceVerifyResponse | undefined => {
  if (binding.candidateDigest !== input.candidateDigest) {
    return { reason: 'CANDIDATE', status: 'MISMATCH' };
  }
  if (binding.contextDigest !== computeCanonicalValueHash(input.purchaseContext.contextRef)) {
    return { reason: 'CONTEXT', status: 'MISMATCH' };
  }
  if (binding.operation !== input.purchaseContext.claim.operation) {
    return { reason: 'OPERATION', status: 'MISMATCH' };
  }
  return binding.subjectKind === holder.kind && binding.subjectRef === holder.ref
    ? undefined
    : { reason: 'SUBJECT', status: 'MISMATCH' };
};
