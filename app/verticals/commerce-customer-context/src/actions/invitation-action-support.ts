import { trustedNow } from '@app/core-runtime';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { DateTime, Effect } from 'effect';
import type { Option } from 'effect';
import type { CreateCounterpartyAccessInvitationPayload } from '../../shared/actions/create-counterparty-access-invitation.ts';
import type { CounterpartyAccessInvitation } from '../../shared/domain/invitation-contract.ts';
import { invitationHasUniquePermissions } from '../../shared/domain/invitation-contract.ts';
import { invitationContactPointOf } from '../../shared/domain/invitation-contact-reference.ts';
import type { InvitationContactPoint } from '../../shared/domain/invitation-contact-reference.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/access-port.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import { recordInvitationCommunicationOutcome } from '../invitation-communications/communication-outcome.ts';
import type { InvitationCommunicationObservation } from '../invitation-communications/communication-outcome.ts';
import type { CounterpartyInvitationDeliveryRequest } from '../../shared/domain/access-port.ts';
import { permissionAllowsScope, permissionDescriptor } from '../../shared/domain/permission-catalog.ts';

/** Product-owner decision of 8 December 2026: an invitation lives at most this long from the moment it is created. */
const INVITATION_MAX_LIFETIME = { days: 7 } as const;

const invalidExpiry = (reason: string) =>
  Effect.fail(new CounterpartyAccessContractViolation({ code: 'invitation_invalid', reason }));

/**
 * A chosen end lies after now and no later than 7 days from now. Any other expiry is refused as invalid input, never as
 * unavailable. The now is the database's own, the clock the owner routine judges the end by again.
 */
const requireExpiryWithinLifetime = Effect.fnUntraced(function* requireExpiryWithinLifetime(expiresAt: string) {
  const now = yield* trustedNow.pipe(
    Effect.mapError((cause) =>
      withSafeCause(
        new CounterpartyAccessUnavailable({
          code: 'counterparty_access_unavailable',
          reason: 'The invitation lifetime could not be checked',
        }),
        cause,
      ),
    ),
  );
  // all are canonical UTC instants (`2026-12-15T10:00:00.000Z`), so they order as strings, as the owner's own checks do
  if (expiresAt <= DateTime.formatIso(now)) {
    return yield* invalidExpiry('An invitation must expire in the future');
  }
  return expiresAt > now.pipe(DateTime.add(INVITATION_MAX_LIFETIME), DateTime.formatIso)
    ? yield* invalidExpiry('An invitation must expire no later than 7 days from now')
    : yield* Effect.void;
});

const validatePermissionIntent = (
  invitation: Pick<CounterpartyAccessInvitation, 'intendedPermissions' | 'scope'>,
): Effect.Effect<void, CounterpartyAccessContractViolation> => {
  if (!invitationHasUniquePermissions(invitation.intendedPermissions)) {
    return Effect.fail(
      new CounterpartyAccessContractViolation({
        code: 'invitation_invalid',
        reason: 'An invitation must contain a non-empty set of unique permissions',
      }),
    );
  }
  if (
    invitation.intendedPermissions.some(
      (permission) =>
        !permissionDescriptor(permission).customerDelegable ||
        !permissionAllowsScope(permission, invitation.scope.kind),
    )
  ) {
    return Effect.fail(
      new CounterpartyAccessContractViolation({
        code: 'permission_not_delegable',
        reason: 'Every invited permission must be customer-delegable in the intended scope',
      }),
    );
  }
  return Effect.void;
};

export const validateInvitationIntent = (
  invitation: Pick<CreateCounterpartyAccessInvitationPayload, 'expiresAt' | 'intendedPermissions' | 'scope'>,
): Effect.Effect<void, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable> =>
  validatePermissionIntent(invitation).pipe(
    Effect.andThen(
      invitation.expiresAt === undefined ? Effect.void : requireExpiryWithinLifetime(invitation.expiresAt),
    ),
  );

/**
 * The contact an invitation MESSAGE can be sent to, when the delivery binding names one (#1405). Create and Resend accept
 * every binding #326 publishes, as before D22 (AD-2): an `APPROVED_RECIPIENT_DISCOVERY` binding or a reference not shaped
 * `<contact point id>:<revision>` is a valid invitation whose D22 message alone stops, with
 * {@link INVITATION_MESSAGE_NOT_DELIVERABLE}.
 */
export const invitationMessageContactOf = (
  delivery: Pick<CounterpartyAccessInvitation, 'deliveryMethod' | 'deliveryReference'>,
): Option.Option<InvitationContactPoint> => invitationContactPointOf(delivery);

/**
 * The closed reason an invitation without a message contact records instead of a delivery message: nothing is submitted
 * to Communications and nothing of the invitation changes. It is the owner's own outcome record of the proof.
 */
export const INVITATION_MESSAGE_NOT_DELIVERABLE = {
  codes: ['DELIVERY_BINDING_NOT_MESSAGEABLE'],
  final: true,
  outcome: 'NOT_SUBMITTED',
} as const satisfies InvitationCommunicationObservation;

/** Records that stop on the proof row of the action's own company, in the transaction that issued the proof. */
export const recordInvitationMessageNotDeliverable = (
  invoker: ScopedRoutineInvoker,
  input: { readonly invitationId: string; readonly proofReference: string },
) =>
  recordInvitationCommunicationOutcome(invoker, { ...input, observation: INVITATION_MESSAGE_NOT_DELIVERABLE }).pipe(
    Effect.flatMap((recorded) =>
      recorded === 'RECORDED'
        ? Effect.void
        : Effect.fail(
            new CounterpartyAccessUnavailable({
              code: 'counterparty_access_unavailable',
              reason: 'The invitation proof to record the message stop on was not found',
            }),
          ),
    ),
    Effect.catchTag('ScopedRoutineInvocationError', (cause) =>
      Effect.fail(
        withSafeCause(
          new CounterpartyAccessUnavailable({
            code: 'counterparty_access_unavailable',
            reason: 'The invitation message stop could not be recorded',
          }),
          cause,
        ),
      ),
    ),
  );

/** The reference-only content of the owner's delivery message: nothing of the proof, address or Permissions. */
export const invitationDeliveryRequestedPayload = (input: {
  readonly deliveryRequest: CounterpartyInvitationDeliveryRequest;
  readonly invitation: CounterpartyAccessInvitation;
  readonly issueActionInvocationId: string;
  readonly legalEntityId: string;
}) => {
  const { counterpartyRef, expiresAt, invitationRef, scope } = input.invitation;
  const payload = {
    counterpartyRef,
    expiresAt,
    invitationRef,
    issueActionInvocationId: input.issueActionInvocationId,
    issuedAt: input.deliveryRequest.issuedAt,
    legalEntityId: input.legalEntityId,
    proofReference: input.deliveryRequest.proofReference,
  };
  return scope.kind === 'storefront' ? { ...payload, storefrontId: scope.storefrontKey } : payload;
};
