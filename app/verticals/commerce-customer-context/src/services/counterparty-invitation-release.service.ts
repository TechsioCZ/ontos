import type { CounterpartyInvitationRefusal } from '@app/counterparty-invitation-contracts/counterparty-invitation';
import { Effect, Schema } from 'effect';
import type { Redacted } from 'effect';

import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import type { CounterpartyAccessDomainError } from '../../shared/domain/access-error.ts';
import type { InvitationContactRule } from '../../shared/domain/invitation-contact-reference.ts';
import { InvitationClaimProofReferenceSchema } from '../../shared/domain/invitation-contract.ts';
import type {
  CounterpartyInvitationProofSealBinding,
  CounterpartyInvitationProofSealerService,
} from '../../shared/domain/invitation-proof-sealer.ts';
import { currentOwnerAccessForTransaction } from '../persistence/access-persistence.ts';
import type { CounterpartyAccessScopedRoutineInvoker } from '../persistence/access-persistence.ts';
import {
  invitationIssuedByB2bApproval,
  readInvitationProofRelease,
} from '../persistence/invitation-claim-authority-persistence.ts';
import type { CounterpartyInvitationReleaseSubject } from '../persistence/invitation-claim-authority-persistence.ts';

/**
 * The owner's one release judgement of an invitation proof (#326, #1662). A proof may leave only when its issuing
 * operation is committed, every part of the asked binding is the stored one, the invitation and proof are Current and the
 * inviter still manages the Counterparty's access (Create and Resend require it of every inviter, portal or staff), unless
 * the approval of a B2B registration issued the invitation (#2493). It is judged anew every time it is asked.
 *
 * Three answers are kept apart: a REFUSED proof is proven not deliverable; an UNCONFIRMED one is not (yet) visible as
 * committed work and is neither releasable nor invalid; an owner that cannot answer is unavailable.
 */
type CounterpartyInvitationNotReleasable =
  | { readonly kind: 'REFUSED'; readonly reason: CounterpartyInvitationRefusal }
  | { readonly kind: 'UNCONFIRMED' };

export type CounterpartyInvitationReleaseDecision =
  | CounterpartyInvitationNotReleasable
  | {
      /** Which rule admitted the delivery contact; every proof but a `PARTY_READ` one is asked the company tie again. */
      readonly contactRule: InvitationContactRule;
      readonly kind: 'RELEASABLE';
      readonly sealBinding: CounterpartyInvitationProofSealBinding;
      readonly sealed: string;
    };

export type CounterpartyInvitationProofRelease =
  | CounterpartyInvitationNotReleasable
  | {
      readonly contactRule: InvitationContactRule;
      /** The original delivery binding the invitation was issued for. */
      readonly deliveryMethod: CounterpartyInvitationProofSealBinding['deliveryMethod'];
      readonly deliveryReference: string;
      readonly kind: 'RELEASED';
      readonly proof: Redacted.Redacted;
    };

export interface CounterpartyInvitationReleaseScope {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

const unavailable = (cause?: unknown) => {
  const failure = new CounterpartyAccessUnavailable({
    code: 'counterparty_access_unavailable',
    reason: 'The invitation release cannot be judged',
  });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: cause });
};

const refused = (reason: CounterpartyInvitationRefusal) => ({ kind: 'REFUSED' as const, reason });

/** The judgement without the proof: nothing is opened and nothing protected is returned beyond the sealed value. */
export const decideCounterpartyInvitationRelease = Effect.fn('CounterpartyInvitationRelease.decide')(
  function* decideRelease(
    transaction: CounterpartyAccessScopedRoutineInvoker,
    scope: CounterpartyInvitationReleaseScope,
    subject: CounterpartyInvitationReleaseSubject,
  ): Effect.fn.Return<CounterpartyInvitationReleaseDecision, CounterpartyAccessDomainError> {
    const row = yield* readInvitationProofRelease(transaction, subject);
    if (row.verdict === 'UNCONFIRMED') {
      return { kind: 'UNCONFIRMED' };
    }
    if (row.verdict !== 'RELEASABLE') {
      return refused(row.verdict);
    }
    const inviterAccess = yield* currentOwnerAccessForTransaction(
      transaction,
      scope,
    )({
      counterpartyRef: {
        moduleId: 'party.registry',
        resourceId: subject.counterpartyResourceId,
        resourceType: 'party.registry.counterparty',
        tenantId: scope.tenantId,
      },
      legalEntityId: scope.legalEntityId,
      permission: 'counterparty.access.manage',
      principal: { principalId: row.inviterPrincipalId, tenantId: scope.tenantId },
      scope:
        subject.storefrontResourceId === null
          ? { kind: 'counterparty' }
          : { kind: 'storefront', storefrontKey: subject.storefrontResourceId },
    });
    if (inviterAccess === 'UNAVAILABLE') {
      return yield* unavailable();
    }
    if (inviterAccess === 'DENIED' && !(yield* invitationIssuedByB2bApproval(transaction, subject.invitationId))) {
      return refused('AUTHORITY_LOST');
    }
    const proofReference = yield* Schema.decodeEffect(InvitationClaimProofReferenceSchema)(subject.proofReference).pipe(
      Effect.mapError((failure) => unavailable(failure)),
    );
    return {
      contactRule: row.contactRule,
      kind: 'RELEASABLE',
      sealBinding: {
        counterpartyResourceId: subject.counterpartyResourceId,
        deliveryMethod: row.deliveryMethod,
        deliveryReference: row.deliveryReference,
        expiresAt: row.expiresAt,
        invitationId: subject.invitationId,
        issueActionInvocationId: subject.issueActionInvocationId,
        legalEntityId: scope.legalEntityId,
        proofReference,
        storefrontResourceId: subject.storefrontResourceId,
        tenantId: scope.tenantId,
      },
      sealed: row.sealed,
    };
  },
);

/** The single release result: the proof is opened only after the whole judgement allows it. */
export const releaseCounterpartyInvitationProof = Effect.fn('CounterpartyInvitationRelease.release')(
  function* releaseProof(
    transaction: CounterpartyAccessScopedRoutineInvoker,
    scope: CounterpartyInvitationReleaseScope,
    subject: CounterpartyInvitationReleaseSubject,
    proofSeal: { readonly open: CounterpartyInvitationProofSealerService['open'] },
  ) {
    const decision = yield* decideCounterpartyInvitationRelease(transaction, scope, subject);
    if (decision.kind !== 'RELEASABLE') {
      return decision satisfies CounterpartyInvitationProofRelease;
    }
    const proof = yield* proofSeal.open(decision.sealBinding, decision.sealed);
    const { deliveryMethod, deliveryReference } = decision.sealBinding;
    return {
      contactRule: decision.contactRule,
      deliveryMethod,
      deliveryReference,
      kind: 'RELEASED',
      proof,
    } satisfies CounterpartyInvitationProofRelease;
  },
);
