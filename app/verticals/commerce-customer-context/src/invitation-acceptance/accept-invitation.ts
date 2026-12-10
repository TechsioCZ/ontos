import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Option, Result, Schema } from 'effect';
import type { Redacted } from 'effect';

import type { ClaimCounterpartyAccessInvitationPayload } from '../../shared/actions/claim-counterparty-access-invitation.ts';
import type { CounterpartyPermissionScope, CounterpartyRef } from '../../shared/domain/access-contract.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/access-error.ts';
import type { CounterpartyAccessDomainError } from '../../shared/domain/access-error.ts';
import type { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import type { InvitationClaimProofReference } from '../../shared/domain/invitation-contract.ts';
import type { CounterpartyPermissionCode } from '../../shared/domain/permission-catalog.ts';
import { readCounterpartyAccessInvitationForScope } from '../persistence/access-persistence.ts';
import {
  readInvitationAcceptanceReplay,
  verifyInvitationProofRecipient,
} from '../persistence/invitation-acceptance-persistence.ts';
import { counterpartyInvitationClaimRedemptionForTransaction } from '../persistence/invitation-claim-authority-persistence.ts';
import type { InvitationClaimScopedRoutineInvoker } from '../persistence/invitation-claim-authority-persistence.ts';
import type { CommerceAuthSha256 } from '../portal-auth/sha256.ts';
import { AcceptedMeanwhile } from './accepted-meanwhile.ts';
import { invitationRecipientDigest, invitationSecretDigest } from './recipient-digest.ts';

/**
 * Accepting a Counterparty access invitation as an already signed-in storefront customer (product owner, 8 December 2026).
 *
 * The enrollment journey's pattern, for a session that already exists: the presented secret is redeemed for the customer,
 * the redeemed recipient is admitted as an invitee, and the governed claim Action grants the invited Permissions. What the
 * enrollment journey does not need, this one adds before anything stays redeemed:
 *
 * - the customer's own verified address must be the one the invitation message was released to;
 * - a Storefront invitation is accepted only on its Storefront; a Counterparty-wide one on any Storefront of the inviting
 *   company (the customer's assertion names that company, and an invitation of another one is not found).
 *
 * Redemption, those two checks and the replay check share one owner transaction. A wrong, unknown, revoked or used secret
 * commits only its attempt count and is not found; an expired one commits the proof's expiry. A refusal after the secret
 * was verified rolls the redemption back, so a customer who is not the recipient never holds the proof for anybody else.
 * The same customer accepting again with the same secret is answered from the claimed invitation, counting no attempt;
 * so is a repeat that waited on the invitation while the first request's claim committed (ADR-0037 decision 4).
 */

export interface AcceptedInvitation {
  readonly counterpartyResourceId: string;
  readonly invitationId: string;
  /**
   * `ALREADY_ACCEPTED` answers an earlier acceptance of this customer again; `REPLAYED` is that earlier request itself
   * again, under the Idempotency-Key its claim Action committed with.
   */
  readonly outcome: 'ACCEPTED' | 'ALREADY_ACCEPTED' | 'REPLAYED';
  readonly permissions: readonly CounterpartyPermissionCode[];
  readonly scope: CounterpartyPermissionScope;
}

/** A refusal decided by the owner. `NOT_FOUND` is every invitation the presented secret does not open. */
export class InvitationAcceptanceRefused extends Schema.TaggedError<InvitationAcceptanceRefused>()(
  'InvitationAcceptanceRefused',
  {
    reason: Schema.Literals([
      'EMAIL_UNVERIFIED',
      'EXPIRED',
      'KEY_REUSED',
      'NOT_FOUND',
      'RATE_LIMITED',
      'RECIPIENT_MISMATCH',
    ]),
  },
) {}

/** One owner transaction in the customer's company. A failure rolls everything it wrote back. */
export type InvitationAcceptanceTransaction = <Value, Failure>(
  operation: (transaction: InvitationClaimScopedRoutineInvoker) => Effect.Effect<Value, Failure>,
) => Effect.Effect<Value, Failure | CounterpartyAccessUnavailable>;

export interface InvitationAcceptanceSeams<ClaimFailure> {
  /** Core gives the redeemed recipient the invitee portal role until the proof expires or the claim consumes it. */
  readonly admitRecipient: (redeemed: {
    readonly invitationId: string;
    readonly proofReference: InvitationClaimProofReference;
    readonly validUntil: Date;
  }) => Effect.Effect<void, CounterpartyAccessUnavailable>;
  /** The claim Action invocation this request's Idempotency-Key already committed, if any. */
  readonly claimCommittedUnderKey: Effect.Effect<Option.Option<string>, CounterpartyAccessUnavailable>;
  readonly digest: CommerceAuthSha256['Service'];
  /**
   * The module-state gate of the claim Action's entrypoint, answered inside the redeem transaction after the replay
   * read found nothing and before the secret is redeemed or anybody is admitted: the claim Action checks it too, but
   * only after both, so a disabled Customer Context would leave them behind. A repeat of an accepted invitation is
   * answered from the claimed invitation without it, as it was before the gate existed.
   */
  readonly moduleStateGate: Effect.Effect<void, ClaimFailure>;
  /** The governed claim Action, as the customer, for the invitation's scope. */
  readonly runClaimAction: (
    payload: ClaimCounterpartyAccessInvitationPayload,
  ) => Effect.Effect<unknown, ClaimFailure | CounterpartyAccessContractViolation>;
  readonly transaction: InvitationAcceptanceTransaction;
}

export interface InvitationAcceptanceInput {
  /** The customer, from the verified assertion: its company is the inviting company the invitation must belong to. */
  readonly customer: OperationalScope & { readonly legalEntityId: string };
  /** The customer's own address, only when its owner holds it as verified. */
  readonly customerVerifiedEmail: Option.Option<Redacted.Redacted>;
  readonly invitationId: string;
  readonly proofReference: InvitationClaimProofReference;
  readonly secret: Redacted.Redacted;
}

const refused = (reason: InvitationAcceptanceRefused['reason']) => new InvitationAcceptanceRefused({ reason });

/** Redemption refusals that commit what the routine wrote: the attempt count, or the proof's expiry. */
const committedRefusal = (failure: CounterpartyAccessDomainError) => {
  if (!Schema.is(CounterpartyAccessContractViolation)(failure)) {
    return Effect.fail(failure);
  }
  if (failure.code === 'invitation_expired') {
    return Effect.succeed({ kind: 'REFUSED' as const, refusal: refused('EXPIRED') });
  }
  if (failure.code === 'invitation_rate_limited') {
    return Effect.succeed({ kind: 'REFUSED' as const, refusal: refused('RATE_LIMITED') });
  }
  return Effect.succeed({ kind: 'REFUSED' as const, refusal: refused('NOT_FOUND') });
};

/** The claim Action's own refusals of an invitation the redemption just found current: it changed meanwhile. */
const goneSinceRedemption: ReadonlySet<string> = new Set([
  'invitation_claim_proof_consumed',
  'invitation_claim_proof_invalid',
  'invitation_claimant_mismatch',
  'invitation_invalid',
]);

const claimRefusal = <ClaimFailure>(
  failure: ClaimFailure | CounterpartyAccessContractViolation,
): Effect.Effect<never, ClaimFailure | CounterpartyAccessContractViolation | InvitationAcceptanceRefused> => {
  if (Schema.is(CounterpartyAccessContractViolation)(failure)) {
    if (failure.code === 'invitation_expired') {
      return Effect.fail(refused('EXPIRED'));
    }
    if (goneSinceRedemption.has(failure.code)) {
      return Effect.fail(refused('NOT_FOUND'));
    }
  }
  return Effect.fail(failure);
};

const storefrontAllows = (customer: InvitationAcceptanceInput['customer'], scope: CounterpartyPermissionScope) =>
  scope.kind === 'counterparty' || customer.trustedStorefrontId === scope.storefrontKey;

export const acceptCounterpartyAccessInvitation = Effect.fn('CounterpartyInvitationAcceptance.accept')(function* accept<
  ClaimFailure,
>(
  seams: InvitationAcceptanceSeams<ClaimFailure>,
  input: InvitationAcceptanceInput,
): Effect.fn.Return<
  AcceptedInvitation,
  ClaimFailure | CounterpartyAccessContractViolation | CounterpartyAccessUnavailable | InvitationAcceptanceRefused
> {
  const { customer, invitationId, proofReference, secret } = input;
  const { principalId, tenantId } = customer;
  const invitationRef = {
    moduleId: 'commerce.customer-context' as const,
    resourceId: invitationId,
    resourceType: 'commerce.customer-context.counterparty-access-invitation' as const,
    tenantId,
  };
  const secretDigest = yield* invitationSecretDigest(seams.digest, secret);
  // computed before the transaction from the customer's own address; compared only once the secret was verified
  const recipientDigest = yield* Option.match(input.customerVerifiedEmail, {
    onNone: () => Effect.succeedNone,
    onSome: (email) => invitationRecipientDigest(seams.digest, secret, email).pipe(Effect.map(Option.some)),
  });

  const phase = yield* seams
    .transaction(
      Effect.fn('CounterpartyInvitationAcceptance.redeemPhase')(function* redeemPhase(transaction) {
        const readReplay = readInvitationAcceptanceReplay(transaction, {
          claimantPrincipalId: principalId,
          invitationId,
          proofReference,
          secretDigest,
        });
        const replay = yield* readReplay;
        if (replay !== undefined) {
          return { kind: 'REPLAYED' as const, replay };
        }
        // Nothing is redeemed or written yet: a refusing module state ends the phase before the redemption routine.
        const gate = yield* Effect.result(seams.moduleStateGate);
        if (Result.isFailure(gate)) {
          return { failure: gate.failure, kind: 'MODULE_STATE_REFUSED' as const };
        }
        const redemption = yield* counterpartyInvitationClaimRedemptionForTransaction(
          transaction,
          seams.digest,
          customer,
        )
          .redeem({ invitationRef, proofReference, rawProof: secret })
          .pipe(
            Effect.map((redeemed) => ({ kind: 'REDEEMED' as const, redeemed })),
            Effect.catch(committedRefusal),
          );
        if (redemption.kind === 'REFUSED') {
          if (redemption.refusal.reason === 'NOT_FOUND') {
            // The redemption waited on the invitation's lock; the first request's claim may have committed meanwhile.
            // Read again with the lock held: this customer's own acceptance answers as a replay and counts no attempt.
            const settled = yield* readReplay;
            if (settled !== undefined) {
              return yield* new AcceptedMeanwhile({ replay: settled });
            }
          }
          return redemption;
        }
        const { redeemed } = redemption;
        // From here the secret is verified. Every refusal fails the transaction, so the redemption does not stay.
        if (!storefrontAllows(customer, redeemed.scope)) {
          return yield* refused('NOT_FOUND');
        }
        // A customer whose own address the provider does not hold as verified cannot be compared with the recipient.
        if (Option.isNone(recipientDigest)) {
          return yield* refused('EMAIL_UNVERIFIED');
        }
        const matches = yield* verifyInvitationProofRecipient(transaction, {
          invitationId,
          proofReference: redeemed.proofReference,
          recipientDigest: recipientDigest.value,
        });
        if (!matches) {
          return yield* refused('RECIPIENT_MISMATCH');
        }
        // This customer's acceptance of this invitation was not found above, so a claim this Idempotency-Key already
        // committed was another acceptance: the same key with another body, refused before anything stays redeemed.
        if (Option.isSome(yield* seams.claimCommittedUnderKey)) {
          return yield* refused('KEY_REUSED');
        }
        const invitation = yield* readCounterpartyAccessInvitationForScope(transaction, tenantId, {
          counterpartyRef: redeemed.counterpartyRef,
          invitationId,
          scope: redeemed.scope,
        }).pipe(Effect.catchTag('CounterpartyAccessContractViolation', () => Effect.fail(refused('NOT_FOUND'))));
        return { invitation, kind: 'CLAIMABLE' as const, redeemed };
      }),
    )
    .pipe(Effect.catchTag('AcceptedMeanwhile', ({ replay }) => Effect.succeed({ kind: 'REPLAYED' as const, replay })));

  if (phase.kind === 'MODULE_STATE_REFUSED') {
    return yield* Effect.fail(phase.failure);
  }
  if (phase.kind === 'REFUSED') {
    return yield* phase.refusal;
  }
  if (phase.kind === 'REPLAYED') {
    const { replay } = phase;
    const thisRequest = Option.contains(yield* seams.claimCommittedUnderKey, replay.claimInvocationId);
    return {
      counterpartyResourceId: replay.counterpartyResourceId,
      invitationId,
      outcome: thisRequest ? 'REPLAYED' : 'ALREADY_ACCEPTED',
      permissions: replay.intendedPermissions,
      scope:
        replay.storefrontResourceId === null
          ? { kind: 'counterparty' }
          : { kind: 'storefront', storefrontKey: replay.storefrontResourceId },
    };
  }

  const { invitation, redeemed } = phase;
  yield* seams.admitRecipient({
    invitationId,
    proofReference: redeemed.proofReference,
    validUntil: DateTime.toDateUtc(DateTime.makeUnsafe(redeemed.expiresAt)),
  });
  yield* seams
    .runClaimAction({
      claimant: { principalId, tenantId },
      claimProofReference: redeemed.proofReference,
      counterpartyRef: redeemed.counterpartyRef satisfies CounterpartyRef,
      expectedRevision: invitation.revision,
      invitationRef,
      scope: redeemed.scope,
    })
    .pipe(Effect.catch(claimRefusal));
  return {
    counterpartyResourceId: redeemed.counterpartyRef.resourceId,
    invitationId,
    outcome: 'ACCEPTED',
    permissions: redeemed.intendedPermissions,
    scope: redeemed.scope,
  };
});
