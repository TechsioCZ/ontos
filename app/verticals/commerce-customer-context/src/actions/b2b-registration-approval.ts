import { OperationContextUnavailable, trustedNow } from '@app/core-runtime';
import type { ActionServiceFactory, ActionServicePreparationContext, OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { B2B_APPROVAL_PERMISSIONS } from '../../shared/domain/b2b-registration-approval.ts';
import type { ApproveB2bRegistrationPayload } from '../../shared/domain/b2b-registration-approval.ts';
import { CreateCounterpartyAccessInvitationPayloadSchema } from '../../shared/actions/create-counterparty-access-invitation.ts';
import type { CreateCounterpartyAccessInvitationPayload } from '../../shared/actions/create-counterparty-access-invitation.ts';
import {
  CounterpartyAccessContractViolation,
  CounterpartyAccessUnavailable,
} from '../../shared/domain/access-error.ts';
import type {
  CounterpartyAccessDomainError,
  CreateCounterpartyAccessInvitationOutcome,
} from '../../shared/domain/access-port.ts';
import { invitationContactPointOf } from '../../shared/domain/invitation-contact-reference.ts';
import { counterpartyAccessServicesForTransaction } from '../access-services.ts';
import { requireTiedContactForScope } from '../integrations/invitation-contact-access.ts';
import { APPROVE_B2B_REGISTRATION_CONTACT_REQUIREMENT } from '../portal-auth/communications/requirement-keys.ts';
import { accessGrantorOf } from './access-action-support.ts';
import { recordInvitationMessageNotDeliverable } from './invitation-action-support.ts';
import { validateInvitationOperation } from './invitation-contact-preflight.ts';
import type { CreateInvitationServices } from './invitation-contact-preflight.ts';

export interface B2bApprovalServices extends Pick<CreateInvitationServices, 'recordMessageNotDeliverable'> {
  /** Invites exactly the applicant this approval was prepared for. */
  readonly invite: Effect.Effect<CreateCounterpartyAccessInvitationOutcome, CounterpartyAccessDomainError>;
}
type Requirements = Effect.Services<ReturnType<typeof counterpartyAccessServicesForTransaction>>;

/** The one invitation an approval may issue: the applicant's contact, the whole company, the fixed buyer access. */
export const b2bApprovalInvitationOf = (
  payload: ApproveB2bRegistrationPayload,
): CreateCounterpartyAccessInvitationPayload => ({
  counterpartyRef: payload.counterpartyRef,
  deliveryMethod: 'VERIFIED_CONTACT_POINT',
  deliveryReference: payload.deliveryReference,
  intendedPermissions: B2B_APPROVAL_PERMISSIONS,
  reason: `Schválení B2B registrace, žádost ${payload.requestReference}`,
  scope: { kind: 'counterparty' },
});

/**
 * The approval is the seller's own decision: a customer, a Storefront or another module acting for somebody never
 * makes it, whatever capability they carry.
 */
export const validateB2bApproval = Effect.fn('B2bRegistrationApproval.validate')(function* validate(
  invitation: CreateCounterpartyAccessInvitationPayload,
  scope: OperationalScope,
) {
  if (accessGrantorOf(scope) !== 'seller_staff') {
    return yield* new CounterpartyAccessContractViolation({
      code: 'inviter_authority_denied',
      reason: 'Only the seller’s own staff may approve a B2B registration',
    });
  }
  return yield* validateInvitationOperation({ kind: 'CREATE', payload: invitation }, scope);
});

/**
 * The owner keeps one pending invitation per contact, whoever issued it and for whatever access. Only one that still
 * lets the applicant in as the approved buyer answers this approval.
 */
const answersApproval = (
  pending: CreateCounterpartyAccessInvitationOutcome['invitation'],
  approved: CreateCounterpartyAccessInvitationPayload,
  now: DateTime.Utc,
): boolean =>
  pending.scope.kind === approved.scope.kind &&
  pending.deliveryMethod === approved.deliveryMethod &&
  approved.intendedPermissions.every((permission) => pending.intendedPermissions.includes(permission)) &&
  DateTime.isGreaterThan(DateTime.makeUnsafe(pending.expiresAt), now);

const unavailable = (reason: string) =>
  new CounterpartyAccessUnavailable({ code: 'counterparty_access_unavailable', reason });

const unprepared = () =>
  new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'The B2B approval was not prepared for this verified scope',
  });
export const missingB2bApprovalPreparation = () => Effect.fail(unprepared());

const sameInvitation = Schema.toEquivalence(Schema.toType(CreateCounterpartyAccessInvitationPayloadSchema));

/**
 * Runs after Core admitted the approval capability and before the owner transaction, because Party Registry is asked
 * over the network. The approver needs no right on the company: the capability of this Action is the authority, and the
 * proof records it as `B2B_APPROVAL` for every later check.
 */
export const prepareB2bApprovalServices = Effect.fn('B2bRegistrationApproval.prepare')(function* prepare(
  payload: ApproveB2bRegistrationPayload,
  { actionInvocationId, compositionRevision, scope }: ActionServicePreparationContext,
) {
  const invitation = b2bApprovalInvitationOf(structuredClone(payload));
  const { actor, legalEntityId } = yield* validateB2bApproval(invitation, scope);
  const contactPoint = invitationContactPointOf(invitation);
  if (Option.isNone(contactPoint)) {
    return yield* new CounterpartyAccessContractViolation({
      code: 'invitation_invalid',
      reason: 'A B2B approval must name one e-mail Contact Point revision',
    });
  }
  yield* requireTiedContactForScope(
    scope,
    yield* SecureRandom.SecureRandom,
    APPROVE_B2B_REGISTRATION_CONTACT_REQUIREMENT,
    { contactPoint: contactPoint.value, counterpartyRef: invitation.counterpartyRef },
  );
  const factory: ActionServiceFactory<B2bApprovalServices, Requirements> = Effect.fn('B2bRegistrationApproval.bind')(
    function* bind(transaction, verified, revision) {
      if (verified !== scope || revision !== compositionRevision) {
        return yield* unprepared();
      }
      const port = yield* counterpartyAccessServicesForTransaction(transaction, verified);
      const invite = port
        .createInvitation({ ...invitation, actionInvocationId, actor, contactRule: 'B2B_APPROVAL', legalEntityId })
        .pipe(
          Effect.tap(({ invitation: pending, outcome }) =>
            outcome === 'ALREADY_PENDING'
              ? trustedNow.pipe(
                  Effect.catchTag('OperationContextUnavailable', ({ reason }) => Effect.fail(unavailable(reason))),
                  Effect.filterOrFail(
                    (now) => answersApproval(pending, invitation, now),
                    () =>
                      new CounterpartyAccessContractViolation({
                        code: 'invitation_revision_conflict',
                        reason: 'Another pending invitation of this contact does not give the approved buyer access',
                      }),
                  ),
                )
              : Effect.void,
          ),
          Effect.filterOrFail(
            (result) =>
              result.outcome === 'ALREADY_PENDING' ||
              sameInvitation({ ...invitation, expiresAt: result.invitation.expiresAt }, result.invitation),
            () => unavailable('The stored invitation is not the approved one'),
          ),
        );
      return {
        invite,
        recordMessageNotDeliverable: (input) => recordInvitationMessageNotDeliverable(transaction, input),
      };
    },
  );
  return factory;
});
