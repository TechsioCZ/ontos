import { OperationContextUnavailable, trustedNow } from '@app/core-runtime';
import type { ActionServiceFactory, ActionServicePreparationContext, OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema, Struct } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import { CreateCounterpartyAccessInvitationPayloadSchema } from '../../shared/actions/create-counterparty-access-invitation.ts';
import type { CreateCounterpartyAccessInvitationPayload } from '../../shared/actions/create-counterparty-access-invitation.ts';
import { ResendCounterpartyAccessInvitationPayloadSchema } from '../../shared/actions/resend-counterparty-access-invitation.ts';
import type { ResendCounterpartyAccessInvitationPayload } from '../../shared/actions/resend-counterparty-access-invitation.ts';
import {
  CounterpartyAccessContractViolation,
  CounterpartyAccessUnavailable,
} from '../../shared/domain/access-error.ts';
import type { CounterpartyAccessPortService } from '../../shared/domain/access-port.ts';
import { CounterpartyAccessInvitationSchema } from '../../shared/domain/invitation-contract.ts';
import { invitationContactRuleOf } from '../../shared/domain/invitation-contact-reference.ts';
import type { InvitationContactRule } from '../../shared/domain/invitation-contact-reference.ts';
import { counterpartyAccessServicesForTransaction } from '../access-services.ts';
import {
  currentInvitationContactRule,
  invitationContactAccessForScope,
} from '../integrations/invitation-contact-access.ts';
import type { InvitationContactQuestion } from '../integrations/invitation-contact-access.ts';
import {
  readCounterpartyAccessInvitationForScope,
  snapshotCurrentOwnerAccess,
} from '../persistence/access-persistence.ts';
import type { CounterpartyAccessScopedRoutineInvoker } from '../persistence/access-persistence.ts';
import {
  CREATE_INVITATION_CONTACT_REQUIREMENTS,
  RESEND_INVITATION_CONTACT_REQUIREMENTS,
} from '../portal-auth/communications/requirement-keys.ts';
import { stableRevision } from '../stable-revision.ts';
import { principalRefFromContext, requireAccessLegalEntity, requireAccessScope } from './access-action-support.ts';
import {
  invitationMessageContactOf,
  recordInvitationMessageNotDeliverable,
  validateInvitationIntent,
} from './invitation-action-support.ts';

type InvitationOperation =
  | { readonly kind: 'CREATE'; readonly payload: CreateCounterpartyAccessInvitationPayload }
  | { readonly kind: 'RESEND'; readonly payload: ResendCounterpartyAccessInvitationPayload };
type Requirements = Effect.Services<ReturnType<typeof counterpartyAccessServicesForTransaction>>;
interface InvitationSnapshotReader extends CounterpartyAccessScopedRoutineInvoker {
  readonly scope: Pick<OperationalScope, 'tenantId' | 'legalEntityId'>;
}
interface InvitationServices {
  readonly recordMessageNotDeliverable: (
    input: Parameters<typeof recordInvitationMessageNotDeliverable>[1],
  ) => ReturnType<typeof recordInvitationMessageNotDeliverable>;
  readonly requireReadableContact: (
    question: InvitationContactQuestion,
  ) => Effect.Effect<InvitationContactRule, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable>;
}
export interface CreateInvitationServices extends InvitationServices {
  readonly create: CounterpartyAccessPortService['createInvitation'];
}
export interface ResendInvitationServices extends InvitationServices {
  readonly resend: CounterpartyAccessPortService['resendInvitation'];
}

const sameCreate = Schema.toEquivalence(Schema.toType(CreateCounterpartyAccessInvitationPayloadSchema));
const sameTarget = Schema.toEquivalence(
  Schema.toType(
    ResendCounterpartyAccessInvitationPayloadSchema.mapFields(
      Struct.pick(['counterpartyRef', 'invitationRef', 'scope']),
    ),
  ),
);
const sameInvitation = Schema.toEquivalence(Schema.toType(CounterpartyAccessInvitationSchema));
const unavailable = () =>
  new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'Invitation preparation is absent or no longer matches the verified scope or owner state',
  });
const mismatch = () =>
  new CounterpartyAccessUnavailable({
    code: 'counterparty_access_unavailable',
    reason: 'Invitation evidence does not match the operation',
  });

// A bare factory must never offer a live Party reader or a way to issue a proof without preparation.
export const missingInvitationPreparation = () => Effect.fail(unavailable());

/** Validate before asking Party and again at write time (in particular, expiry may have passed). */
export const validateInvitationOperation = Effect.fn('Invitation.validateOperation')(function* validate(
  { kind, payload }: InvitationOperation,
  scope: OperationalScope,
) {
  const legalEntityId = yield* requireAccessLegalEntity(scope);
  const actor = principalRefFromContext(scope);
  if (kind === 'RESEND') {
    if (payload.invitationRef.tenantId !== scope.tenantId || payload.counterpartyRef.tenantId !== scope.tenantId) {
      return yield* new CounterpartyAccessContractViolation({
        code: 'counterparty_scope_mismatch',
        reason: 'The invitation must belong to the trusted Tenant',
      });
    }
  } else {
    yield* validateInvitationIntent(payload);
    yield* Effect.forEach(
      payload.intendedPermissions,
      (permission) =>
        requireAccessScope({
          counterpartyRef: payload.counterpartyRef,
          grantor: 'customer',
          permission,
          principalRefs: [actor],
          reason: payload.reason,
          scope: payload.scope,
          tenantId: scope.tenantId,
        }),
      { concurrency: 15, discard: true },
    );
  }
  if (payload.scope.kind === 'storefront' && payload.scope.storefrontKey !== scope.trustedStorefrontId) {
    return yield* new CounterpartyAccessContractViolation({
      code: kind === 'RESEND' ? 'invitation_invalid' : 'counterparty_scope_mismatch',
      reason: 'The invitation is outside the trusted scope',
    });
  }
  return { actor, legalEntityId };
});

const prepareInvitation = Effect.fn('Invitation.prepare')(function* prepare(
  operation: InvitationOperation,
  context: ActionServicePreparationContext,
) {
  const { actionInvocationId, compositionRevision, scope } = context;
  const { kind, payload } = operation;
  const { actor, legalEntityId } = yield* validateInvitationOperation(operation, scope);
  const owner = Effect.fn('Invitation.ownerGrant')(function* ownerGrant(transaction: InvitationSnapshotReader) {
    if (transaction.scope.tenantId !== scope.tenantId || transaction.scope.legalEntityId !== legalEntityId) {
      return yield* unavailable();
    }
    return yield* snapshotCurrentOwnerAccess(
      transaction,
      { legalEntityId, tenantId: scope.tenantId },
      {
        counterpartyRef: payload.counterpartyRef,
        legalEntityId,
        permission: 'counterparty.access.manage',
        principal: actor,
        scope: payload.scope,
      },
    );
  });
  // Core's locking owner overlay runs at commit, not before service preparation. Do not even look up a
  // stored binding or ask Party until the inviter has the same owner-local grant here.
  const snapshot = Effect.fn('Invitation.snapshot')(function* snapshot(transaction: InvitationSnapshotReader) {
    const authority = yield* owner(transaction);
    if (authority.decision !== 'ALLOWED') {
      return null;
    }
    const revision = stableRevision(authority);
    if (kind === 'CREATE') {
      return { authority: revision, invitation: null };
    }
    const invitation = yield* readCounterpartyAccessInvitationForScope(transaction, scope.tenantId, {
      counterpartyRef: payload.counterpartyRef,
      invitationId: payload.invitationRef.resourceId,
      scope: payload.scope,
    });
    if (!sameTarget(payload, invitation)) {
      return yield* unavailable();
    }
    return { authority: revision, invitation: structuredClone(invitation) };
  });
  const before = yield* context.transaction(snapshot);
  if (before === null) {
    // Leave the actual refusal and its audit to Core. If a grant appears meanwhile, the bare factory still refuses.
    return null;
  }
  const { invitation } = before;
  const now = DateTime.formatIso(yield* trustedNow);
  // SQL alone settles replay, expiry and CAS conflicts. None of those outcomes needs a new contact decision.
  const delivery = kind === 'RESEND' ? invitation : payload;
  const canIssue =
    kind === 'CREATE' ||
    (invitation?.state === 'PENDING' && invitation.revision === payload.expectedRevision && invitation.expiresAt > now);
  const named = delivery !== null && canIssue ? invitationMessageContactOf(delivery) : Option.none();
  const question = Option.isSome(named)
    ? {
        contactPoint: named.value,
        counterpartyRef: payload.counterpartyRef,
        inviter: actor,
        scope: payload.scope,
      }
    : undefined;
  // Only here, after the snapshot transaction has released its connection, with the original verified carrier.
  const evidence =
    question === undefined
      ? undefined
      : yield* invitationContactAccessForScope(
          scope,
          yield* SecureRandom.SecureRandom,
          kind === 'RESEND' ? RESEND_INVITATION_CONTACT_REQUIREMENTS : CREATE_INVITATION_CONTACT_REQUIREMENTS,
        )(question);
  const contactRule = Option.getOrElse(invitationContactRuleOf(scope), () => 'COMPANY_TIE' as const);
  const expected = stableRevision({
    ...payload,
    actionInvocationId,
    actor,
    contactRule,
    legalEntityId,
    reason: payload.reason,
  });
  const questionRevision = question === undefined ? undefined : stableRevision(question);
  const currentRule: ReturnType<InvitationServices['requireReadableContact']> =
    evidence !== undefined && evidence.rule === contactRule
      ? currentInvitationContactRule(evidence)
      : Effect.fail(mismatch());
  const requireReadableContact: InvitationServices['requireReadableContact'] = (candidate) =>
    questionRevision === stableRevision(candidate) ? currentRule : Effect.fail(mismatch());
  const checkCurrent = question === undefined ? Effect.void : Effect.asVoid(currentRule);
  const checkCommand = (
    input: Parameters<CreateInvitationServices['create']>[0] | Parameters<ResendInvitationServices['resend']>[0],
  ) => {
    if (stableRevision({ ...input, reason: input.reason }) !== expected) {
      return Effect.fail(mismatch());
    }
    return checkCurrent;
  };
  const bind: ActionServiceFactory<
    {
      readonly port: Pick<CounterpartyAccessPortService, 'createInvitation' | 'getInvitation' | 'resendInvitation'>;
      readonly services: InvitationServices;
    },
    Requirements
  > = Effect.fn('Invitation.bind')(function* bindServices(transaction, verified, revision) {
    // Core passes the very same frozen carrier, including its non-serializable gateway provenance.
    if (verified !== scope || revision !== compositionRevision) {
      return yield* unavailable();
    }
    const current = yield* owner(transaction).pipe(Effect.mapError((cause) => withSafeCause(unavailable(), cause)));
    if (stableRevision(current) !== before.authority) {
      return yield* unavailable();
    }
    const port = yield* counterpartyAccessServicesForTransaction(transaction, verified);
    const services: InvitationServices = {
      recordMessageNotDeliverable: (input) => recordInvitationMessageNotDeliverable(transaction, input),
      requireReadableContact,
    };
    return { port, services };
  });
  return { bind, canIssue, checkCommand, checkCurrent, invitation };
});

export const prepareCreateInvitationServices = Effect.fn('Invitation.prepareCreate')(function* prepareCreate(
  payload: CreateCounterpartyAccessInvitationPayload,
  context: ActionServicePreparationContext,
) {
  const selector = structuredClone(payload);
  const prepared = yield* prepareInvitation({ kind: 'CREATE', payload: selector }, context);
  if (prepared === null) {
    return missingInvitationPreparation;
  }
  const factory: ActionServiceFactory<CreateInvitationServices, Requirements> = Effect.fn('Invitation.bindCreate')(
    function* bindCreate(transaction, scope, revision) {
      const { port, services } = yield* prepared.bind(transaction, scope, revision);
      const create: CreateInvitationServices['create'] = Effect.fn('Invitation.create')(function* create(input) {
        yield* prepared.checkCommand(input);
        const result = yield* port.createInvitation(input);
        if (result.outcome === 'CREATED') {
          if (
            // An omitted end is the owner's to choose; everything asked for must be what was stored.
            !sameCreate({ expiresAt: result.invitation.expiresAt, ...selector }, result.invitation) ||
            result.invitation.invitedBy.principalId !== input.actor.principalId
          ) {
            return yield* mismatch();
          }
          // Creating can wait on the profile lock. Roll back if the known contact window ended there.
          yield* prepared.checkCurrent;
        }
        return result;
      });
      return { ...services, create };
    },
  );
  return factory;
});

export const prepareResendInvitationServices = Effect.fn('Invitation.prepareResend')(function* prepareResend(
  payload: ResendCounterpartyAccessInvitationPayload,
  context: ActionServicePreparationContext,
) {
  const prepared = yield* prepareInvitation({ kind: 'RESEND', payload: structuredClone(payload) }, context);
  if (prepared === null || prepared.invitation === null) {
    return missingInvitationPreparation;
  }
  const before = prepared.invitation;
  const factory: ActionServiceFactory<ResendInvitationServices, Requirements> = Effect.fn('Invitation.bindResend')(
    function* bindResend(transaction, scope, revision) {
      const { port, services } = yield* prepared.bind(transaction, scope, revision);
      const resend: ResendInvitationServices['resend'] = Effect.fn('Invitation.resend')(function* resend(input) {
        yield* prepared.checkCommand(input);
        const current = yield* port.getInvitation(input);
        if (!sameInvitation(before, current)) {
          return yield* new CounterpartyAccessContractViolation({
            code: 'invitation_revision_conflict',
            reason: 'The invitation changed concurrently',
          });
        }
        const result = yield* port.resendInvitation(input);
        // CAS holds the row lock. A rotation must be the exact prepared row with only its revision advanced.
        if (
          result.outcome === 'RESENT' &&
          (!prepared.canIssue || !sameInvitation({ ...before, revision: before.revision + 1 }, result.invitation))
        ) {
          return yield* mismatch();
        }
        return result;
      });
      return { ...services, resend };
    },
  );
  return factory;
});
