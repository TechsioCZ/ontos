import { requireModuleOperation } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import {
  PartyContactPointDetailForbiddenProblemSchema,
  PartyContactPointDetailInvalidProblemSchema,
  PartyContactPointDetailNotFoundProblemSchema,
  PartyContactPointDetailPolicyConflictProblemSchema,
  PartyContactPointDetailPolicyProblemSchema,
  executePartyContactPointDetailWithAuthorization,
} from '@app/party-registry/api/client';
import type { executePartyContactPointDetail } from '@app/party-registry/api/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/counterparty-access-contract-violation.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import type { InvitationContactPoint } from '../../shared/domain/invitation-contact-reference.ts';
import type { INVITATION_CONTACT_READ_REQUIREMENTS } from '../portal-auth/communications/requirement-keys.ts';

/**
 * Whoever creates or resends an invitation must already be allowed to read the contact it will be mailed to (#1405).
 * Party Registry decides that: this module relays the inviter's own identity to the public Contact Point Read, so it
 * adds no permission and never asks with its own authority. The Read answers the address only to a caller who may read
 * contact values, and the invitation needs exactly that.
 */

type ContactRequest = Parameters<typeof executePartyContactPointDetail>[0];
type ContactAnswer = Effect.Success<ReturnType<typeof executePartyContactPointDetail>>;

/** Succeeds only when whoever runs the Action may be mailed through that contact: they may read it. */
export type RequireReadableInvitationContact = (
  named: InvitationContactPoint,
) => Effect.Effect<void, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable>;

/** How the inviter's own question reaches Party Registry. */
export type InvitationContactRead<Failure, Requirements> = (
  request: ContactRequest,
) => Effect.Effect<ContactAnswer, Failure, Requirements>;

/**
 * One answer for a contact that does not exist, belongs to another Tenant, is no Current e-mail revision or is not the
 * inviter's to read: telling them apart would disclose which contacts exist.
 */
const refused = () =>
  new CounterpartyAccessContractViolation({
    code: 'invitation_invalid',
    reason: 'The delivery reference is not a Current e-mail Contact Point revision you may read',
  });

const unavailable = (cause: unknown) =>
  withSafeCause(
    new CounterpartyAccessUnavailable({
      code: 'counterparty_access_unavailable',
      reason: 'Party Registry could not say whether the delivery contact may be used',
    }),
    cause,
  );

/** Party Registry's own final answers about this caller and this question; anything else says nothing about either. */
const isFinalRefusal = Schema.is(
  Schema.Union([
    PartyContactPointDetailForbiddenProblemSchema,
    PartyContactPointDetailInvalidProblemSchema,
    PartyContactPointDetailNotFoundProblemSchema,
    PartyContactPointDetailPolicyConflictProblemSchema,
    PartyContactPointDetailPolicyProblemSchema,
  ]),
);

export const requireReadableInvitationContact = <Failure, Requirements>(
  tenantId: string,
  named: InvitationContactPoint,
  read: InvitationContactRead<Failure, Requirements>,
): Effect.Effect<void, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable, Requirements> =>
  read({
    contactPointRef: {
      moduleId: 'party.registry',
      resourceId: named.contactPointId,
      resourceType: 'party.registry.party-contact-point',
      tenantId,
    },
  }).pipe(
    // a failed answer can repeat what it carried, so only its kind is kept
    Effect.mapError((cause) => (isFinalRefusal(cause) ? refused() : unavailable(cause))),
    Effect.flatMap((answer) =>
      answer.contactPointRef.resourceId === named.contactPointId &&
      answer.contactPointRef.tenantId === tenantId &&
      answer.current &&
      answer.state === 'ACTIVE' &&
      answer.revision === named.revision &&
      answer.value?.type === 'EMAIL'
        ? Effect.void
        : Effect.fail(refused()),
    ),
  );

type InvitationContactReadRequirementKey =
  (typeof INVITATION_CONTACT_READ_REQUIREMENTS)[keyof typeof INVITATION_CONTACT_READ_REQUIREMENTS]['key'];

const askAsInviter = (
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
  requirementKey: InvitationContactReadRequirementKey,
) =>
  Effect.fn('CounterpartyInvitationContactAccess.askAsInviter')(function* ask(request: ContactRequest) {
    yield* requireModuleOperation(requirementKey);
    const issued = yield* acquireDelegatedGatewayContext(
      {
        audience: 'party-registry',
        legalEntityScope: 'subject',
        requestCorrelation: scope.correlationId,
        // the inviter's own verified request, so Party Registry judges the inviter's rights and no one else's
        subject: { _tag: 'Assertion', scope },
      },
      crypto,
    );
    return yield* executePartyContactPointDetailWithAuthorization(request, issued.authorization, scope.correlationId, {
      baseUrl: new URL(issued.apiBaseUrl),
      compositionRevision: issued.compositionRevision,
    });
  });

export const invitationContactAccessForScope = (
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
  requirementKey: InvitationContactReadRequirementKey,
): RequireReadableInvitationContact => {
  const read = askAsInviter(scope, crypto, requirementKey);
  return (named) => requireReadableInvitationContact(scope.tenantId, named, read);
};
