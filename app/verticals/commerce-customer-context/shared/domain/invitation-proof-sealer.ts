import { Context, Effect } from 'effect';
import type { Redacted } from 'effect';
import type { AccessInstant } from './access-contract.ts';
import { CounterpartyAccessUnavailable } from './counterparty-access-unavailable.ts';
import type { InvitationClaimProofReference } from './invitation-contract.ts';

/**
 * The immutable identity one sealed invitation proof belongs to (#326, #1661). It is authenticated together with the proof:
 * a sealed value moved to another invitation, proof, issuing invocation, scope, delivery binding or expiry does not open.
 */
export interface CounterpartyInvitationProofSealBinding {
  readonly counterpartyResourceId: string;
  readonly deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY';
  readonly deliveryReference: string;
  readonly expiresAt: AccessInstant;
  readonly invitationId: string;
  readonly issueActionInvocationId: string;
  readonly legalEntityId: string;
  readonly proofReference: InvitationClaimProofReference;
  readonly storefrontResourceId: string | null;
  readonly tenantId: string;
}

/**
 * The owner's own sealer. Only the sealed form is ever stored; the raw proof exists in memory while it is issued and while
 * the owner releases it. A missing or unusable key, and a value that does not open as exactly this binding, are typed
 * unavailable: there is no plaintext fallback and nothing is guessed.
 */
export interface CounterpartyInvitationProofSealerService {
  readonly open: (
    binding: CounterpartyInvitationProofSealBinding,
    sealed: string,
  ) => Effect.Effect<Redacted.Redacted, CounterpartyAccessUnavailable>;
  readonly seal: (
    binding: CounterpartyInvitationProofSealBinding,
    rawProof: Redacted.Redacted,
  ) => Effect.Effect<string, CounterpartyAccessUnavailable>;
}

export class CounterpartyInvitationProofSealer extends Context.Service<
  CounterpartyInvitationProofSealer,
  CounterpartyInvitationProofSealerService
>()('@app/commerce-customer-context/shared/domain/invitation-proof-sealer/CounterpartyInvitationProofSealer') {}

export const unavailableCounterpartyInvitationProofSealer = (
  reason = 'The invitation proof seal is unavailable',
): CounterpartyInvitationProofSealerService => {
  const unavailable = () =>
    Effect.fail(new CounterpartyAccessUnavailable({ code: 'counterparty_access_unavailable', reason }));
  return Object.freeze({ open: unavailable, seal: unavailable });
};
