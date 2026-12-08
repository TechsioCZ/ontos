import { DateTime, Effect } from 'effect';
import type { CounterpartyAccessInvitation } from '../../shared/domain/invitation-contract.ts';
import { invitationHasUniquePermissions } from '../../shared/domain/invitation-contract.ts';
import { invitationContactPointOf } from '../../shared/domain/invitation-contact-reference.ts';
import type { InvitationContactPoint } from '../../shared/domain/invitation-contact-reference.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/access-port.ts';
import type { CounterpartyInvitationDeliveryRequest } from '../../shared/domain/access-port.ts';
import { permissionAllowsScope, permissionDescriptor } from '../../shared/domain/permission-catalog.ts';

/** An invitation that lapses no later than now is no invitation: refused as invalid input, never as unavailable. */
const requireFutureExpiry = (expiresAt: string): Effect.Effect<void, CounterpartyAccessContractViolation> =>
  DateTime.now.pipe(
    Effect.flatMap((now) =>
      // both are canonical UTC instants (`2026-12-15T10:00:00.000Z`), so they order as strings, as the owner's own checks do
      DateTime.formatIso(now) < expiresAt
        ? Effect.void
        : Effect.fail(
            new CounterpartyAccessContractViolation({
              code: 'invitation_invalid',
              reason: 'An invitation must expire in the future',
            }),
          ),
    ),
  );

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
  invitation: Pick<CounterpartyAccessInvitation, 'expiresAt' | 'intendedPermissions' | 'scope'>,
): Effect.Effect<void, CounterpartyAccessContractViolation> =>
  validatePermissionIntent(invitation).pipe(Effect.andThen(requireFutureExpiry(invitation.expiresAt)));

/**
 * Create and Resend refuse a delivery binding no message could ever be sent to (#1405), so none is queued for it, and
 * name the one contact the inviter must be allowed to read. A Resend keeps the stored binding: an invitation with an
 * unusable one is revoked and replaced.
 */
export const validateInvitationDelivery = (
  delivery: Pick<CounterpartyAccessInvitation, 'deliveryMethod' | 'deliveryReference'>,
): Effect.Effect<InvitationContactPoint, CounterpartyAccessContractViolation> =>
  Effect.fromOption(invitationContactPointOf(delivery)).pipe(
    Effect.catchTag('NoSuchElementError', () =>
      Effect.fail(
        new CounterpartyAccessContractViolation({
          code: 'invitation_invalid',
          reason:
            'An invitation is delivered to one e-mail Contact Point revision: VERIFIED_CONTACT_POINT with the reference <contact point id>:<revision>',
        }),
      ),
    ),
  );

/** This module's own worker takes the delivery reference to Communications (#1405). */
export const INVITATION_DELIVERY_COMPLETION = { consumerModuleKey: 'commerce.customer-context' } as const;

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
