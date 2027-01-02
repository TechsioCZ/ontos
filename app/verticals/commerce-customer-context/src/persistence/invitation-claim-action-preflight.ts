import {
  ActionAuthorizationPreflight,
  ActionAuthorizationPreflightDatabase,
  ActionPermissionCheckError,
  makeActionAuthorizationPreflightPermit,
  PrincipalEligibility,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import type {
  ActionAuthorizationPreflightDatabaseService,
  ActionAuthorizationPreflightInput,
  ActionAuthorizationPreflightService,
  ActionAuthorizationPreflightTransaction,
  ActionTransactionError,
} from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { Effect, Layer, Result, Schema } from 'effect';

import { ClaimCounterpartyAccessInvitationPayloadSchema } from '../../shared/actions/claim-counterparty-access-invitation.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/access-error.ts';
import {
  invitationIssuedByB2bApproval,
  readVerifiedInvitationClaimProof,
} from './invitation-claim-authority-persistence.ts';
import { readCounterpartyAccessInvitationForScope, snapshotCurrentOwnerAccess } from './access-persistence.ts';
import { stableRevision } from '../stable-revision.ts';
import type { CounterpartyAccessDomainError } from '../../shared/domain/access-error.ts';

const claimActionKey = 'commerce.customer-context.claim-counterparty-access-invitation';

type InvitationClaimPreflightFailure =
  | CounterpartyAccessDomainError
  | ActionPermissionCheckError
  | ActionTransactionError
  | EffectDrizzleQueryError;

const actionPermissionCheckUnavailable = (cause?: unknown) => {
  const error = new ActionPermissionCheckError({
    code: 'action_permission_check_failed',
    reason: 'The invitation claim authorization service could not determine permission safely',
  });
  return cause === undefined
    ? error
    : Object.defineProperty(error, 'cause', {
        configurable: false,
        enumerable: false,
        value: cause,
      });
};

const isContractDenial = (failure: InvitationClaimPreflightFailure): boolean =>
  Schema.is(CounterpartyAccessContractViolation)(failure);

const payloadMatchesTrustedClaim = (
  payload: typeof ClaimCounterpartyAccessInvitationPayloadSchema.Type,
  input: ActionAuthorizationPreflightInput,
): boolean => {
  const { principal, scope } = input;
  if (
    payload.claimant.principalId !== principal.principalId ||
    payload.claimant.tenantId !== principal.tenantId ||
    payload.claimant.tenantId !== scope.tenantId ||
    payload.counterpartyRef.tenantId !== scope.tenantId ||
    payload.invitationRef.tenantId !== scope.tenantId ||
    principal.tenantId !== scope.tenantId ||
    scope.legalEntityId === undefined
  ) {
    return false;
  }
  // A Counterparty-wide invitation is claimable on any Storefront of the inviting company (product owner, 8 December
  // 2026): the company is the scope's own, and the claimant's redemption already bound the invitation to it. An
  // enrollment claimant acts through no Storefront at all. A Storefront invitation is claimable only on its Storefront.
  return payload.scope.kind === 'counterparty' || scope.trustedStorefrontId === payload.scope.storefrontKey;
};

const decodedClaimPayload = (
  input: ActionAuthorizationPreflightInput,
): typeof ClaimCounterpartyAccessInvitationPayloadSchema.Type | undefined => {
  const decoded = Schema.decodeUnknownResult(ClaimCounterpartyAccessInvitationPayloadSchema)(input.payload);
  return Result.isSuccess(decoded) ? decoded.success : undefined;
};

/** Recheck current principal status between two exact, independently released owner snapshots. */
export const verifyInvitationClaimSnapshotSequence = Effect.fn('InvitationClaimActionPreflight.verifySnapshotSequence')(
  function* verifySnapshotSequence<Snapshot, ReadFailure, CheckFailure>(
    load: () => Effect.Effect<Snapshot, ReadFailure>,
    check: (snapshot: Snapshot) => Effect.Effect<void, CheckFailure>,
  ) {
    const snapshot = yield* load();
    yield* check(snapshot);
    const current = yield* load();
    if (stableRevision(snapshot) !== stableRevision(current)) {
      return yield* actionPermissionCheckUnavailable();
    }
    return yield* Effect.void;
  },
);

const runInvitationClaimPreflight = Effect.fn('InvitationClaimActionPreflight.run')(
  function* runInvitationClaimPreflight(
    // oxlint-disable-next-line effect-native/no-dependency-parameters -- The operation captures the already-yielded Core preflight database seam; expires: 2027-03-31.
    database: ActionAuthorizationPreflightDatabaseService,
    // oxlint-disable-next-line effect-native/no-dependency-parameters -- The operation captures the already-yielded eligibility service for this owner-local preflight; expires: 2027-03-31.
    eligibility: (typeof PrincipalEligibility)['Service'],
    input: ActionAuthorizationPreflightInput,
    payload: typeof ClaimCounterpartyAccessInvitationPayloadSchema.Type,
  ): Effect.fn.Return<
    void,
    CounterpartyAccessDomainError | ActionPermissionCheckError | ActionTransactionError | EffectDrizzleQueryError
  > {
    const { legalEntityId } = input.scope;
    if (legalEntityId === undefined) {
      return yield* actionPermissionCheckUnavailable();
    }
    const eligible = yield* eligibility.resolve(payload.claimant);
    if (eligible.decision === 'unavailable') {
      return yield* actionPermissionCheckUnavailable();
    }
    if (eligible.decision !== 'eligible') {
      return yield* new CounterpartyAccessContractViolation({
        code: 'principal_not_eligible',
        reason: 'The target Principal is not active and eligible in the trusted Tenant',
      });
    }

    const claim = {
      claimant: payload.claimant,
      claimProofReference: payload.claimProofReference,
      counterpartyRef: payload.counterpartyRef,
      invitationRef: payload.invitationRef,
      legalEntityId,
      scope: payload.scope,
    };
    const snapshotInScopedTransaction = Effect.fn('InvitationClaimActionPreflight.snapshotInScopedTransaction')(
      function* snapshotInScopedTransaction(transaction: ActionAuthorizationPreflightTransaction) {
        yield* transaction.execute(
          sql`select set_config('ontos.tenant_id', ${input.scope.tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
          'objects',
        );
        const execute = (statement: Parameters<typeof transaction.execute>[0]) =>
          transaction.execute(statement, 'objects');
        const invoker = scopedRoutineInvokerFromTransaction(execute, input.scope);
        const [proof, invitation] = yield* Effect.all(
          [
            readVerifiedInvitationClaimProof(invoker, claim),
            readCounterpartyAccessInvitationForScope(invoker, input.scope.tenantId, {
              counterpartyRef: payload.counterpartyRef,
              invitationId: payload.invitationRef.resourceId,
              scope: payload.scope,
            }),
          ],
          { concurrency: 1 },
        );
        if (
          invitation.invitedBy.principalId !== proof.inviter.principalId ||
          invitation.invitedBy.tenantId !== proof.inviter.tenantId
        ) {
          return yield* actionPermissionCheckUnavailable();
        }
        const owner = yield* snapshotCurrentOwnerAccess(
          invoker,
          { legalEntityId, tenantId: input.scope.tenantId },
          {
            counterpartyRef: payload.counterpartyRef,
            legalEntityId,
            permission: 'counterparty.access.manage',
            principal: proof.inviter,
            scope: payload.scope,
          },
        );
        const approved =
          owner.decision === 'DENIED' &&
          (yield* invitationIssuedByB2bApproval(invoker, payload.invitationRef.resourceId));
        if (owner.decision === 'DENIED' && !approved) {
          return yield* new CounterpartyAccessContractViolation({
            code: 'inviter_authority_denied',
            reason: 'The invitation grantor no longer has current administrative authority',
          });
        }
        if (owner.decision !== 'ALLOWED' && !approved) {
          return yield* actionPermissionCheckUnavailable();
        }
        return { approved, invitation, owner, proof };
      },
    );
    const load = () => database.transaction(snapshotInScopedTransaction);
    yield* verifyInvitationClaimSnapshotSequence(load, (snapshot) =>
      eligibility.resolve(snapshot.proof.inviter).pipe(
        Effect.flatMap(
          (current): Effect.Effect<void, ActionPermissionCheckError | CounterpartyAccessContractViolation> => {
            if (current.decision === 'unavailable') {
              return Effect.fail(actionPermissionCheckUnavailable());
            }
            if (
              current.decision !== 'eligible' ||
              current.principal.principalId !== snapshot.proof.inviter.principalId ||
              current.principal.tenantId !== snapshot.proof.inviter.tenantId
            ) {
              return Effect.fail(
                new CounterpartyAccessContractViolation({
                  code: 'inviter_authority_denied',
                  reason: 'The invitation grantor is no longer an active principal',
                }),
              );
            }
            return Effect.void;
          },
        ),
      ),
    );
    const rechecked = yield* eligibility.resolve(payload.claimant);
    if (rechecked.decision === 'unavailable') {
      return yield* actionPermissionCheckUnavailable();
    }
    if (rechecked.decision !== 'eligible') {
      return yield* new CounterpartyAccessContractViolation({
        code: 'principal_not_eligible',
        reason: 'The target Principal is not active and eligible in the trusted Tenant',
      });
    }
    return yield* Effect.void;
  },
);

export const makeInvitationClaimActionAuthorizationPreflight = (
  // oxlint-disable-next-line effect-native/no-dependency-parameters -- The factory captures the already-yielded Core preflight database seam; expires: 2027-03-31.
  database: ActionAuthorizationPreflightDatabaseService,
  // oxlint-disable-next-line effect-native/no-dependency-parameters -- The factory captures the already-yielded eligibility service for this owner-local preflight; expires: 2027-03-31.
  eligibility: (typeof PrincipalEligibility)['Service'],
): ActionAuthorizationPreflightService =>
  Object.freeze({
    prepare: (input: ActionAuthorizationPreflightInput) => {
      if (input.actionKey !== claimActionKey) {
        return Effect.succeed({ outcome: 'not_applicable' } as const);
      }
      const payload = decodedClaimPayload(input);
      if (payload === undefined || !payloadMatchesTrustedClaim(payload, input)) {
        return Effect.succeed({ outcome: 'denied' } as const);
      }
      return runInvitationClaimPreflight(database, eligibility, input, payload).pipe(
        Effect.map(() => ({
          outcome: 'allowed' as const,
          permit: makeActionAuthorizationPreflightPermit({
            actionInvocationId: input.actionInvocationId,
            actionKey: input.actionKey,
            principalId: input.principal.principalId,
          }),
        })),
        // oxlint-disable-next-line promise/prefer-await-to-callbacks, promise/prefer-await-to-then -- Effect's typed catch combinator is not Promise chaining.
        Effect.catch((error: InvitationClaimPreflightFailure) =>
          isContractDenial(error)
            ? Effect.succeed({ outcome: 'denied' } as const)
            : error.pipe(actionPermissionCheckUnavailable, Effect.fail),
        ),
      );
    },
  });

export const commerceCustomerContextInvitationClaimActionAuthorizationPreflightLive = Layer.effect(
  ActionAuthorizationPreflight,
  Effect.gen(function* makeInvitationClaimPreflightLive() {
    const [database, eligibility] = yield* Effect.all(
      [ActionAuthorizationPreflightDatabase, PrincipalEligibility] as const,
      { concurrency: 1 },
    );
    return makeInvitationClaimActionAuthorizationPreflight(database, eligibility);
  }),
);
