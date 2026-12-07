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
import {
  ContactPointCounterpartyLinkForbiddenProblemSchema,
  ContactPointCounterpartyLinkInvalidProblemSchema,
  ContactPointCounterpartyLinkNotFoundProblemSchema,
  ContactPointCounterpartyLinkPolicyConflictProblemSchema,
  ContactPointCounterpartyLinkPolicyProblemSchema,
} from '@app/party-registry/apis/contact-point-counterparty-link';
import type { ContactPointCounterpartyLinkRequest } from '@app/party-registry/apis/contact-point-counterparty-link';
import { executeContactPointCounterpartyLinkWithAuthorization } from '@app/party-registry/apis/contact-point-counterparty-link/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import type {
  CounterpartyPermissionScope,
  CounterpartyRef,
  PrincipalRef,
} from '../../shared/domain/access-contract.ts';
import type { CounterpartyAccessPortService } from '../../shared/domain/access-port.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/counterparty-access-contract-violation.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import type { InvitationContactPoint } from '../../shared/domain/invitation-contact-reference.ts';
import type {
  INVITATION_CONTACT_LINK_REQUIREMENTS,
  INVITATION_CONTACT_READ_REQUIREMENTS,
} from '../portal-auth/communications/requirement-keys.ts';

/**
 * Whoever creates or resends an invitation may only use a contact they are entitled to (#1405), and Party Registry says
 * so, never this module. Two cases, both asked with the inviter's own relayed identity, so no permission is added and
 * the module never asks as itself:
 *
 * - a person who holds `counterparty.access.manage` for the Counterparty (a customer administrator) may use only a
 *   contact tied to that Counterparty's company: Party Registry's `contact-point-counterparty-link` Read;
 * - anyone else (staff) must be allowed to read the contact: Party Registry's Contact Point Read, which answers the
 *   address only to a caller who may read contact values.
 *
 * Either way the contact must be a Current, ACTIVE e-mail revision, and every refusal is one and the same answer, so none
 * says whether a contact exists.
 */

/** The question of one Create or Resend: which contact, for which Counterparty, in which scope, by whom. */
export interface InvitationContactQuestion {
  readonly contactPoint: InvitationContactPoint;
  readonly counterpartyRef: CounterpartyRef;
  readonly inviter: PrincipalRef;
  readonly scope: CounterpartyPermissionScope;
}

/** Succeeds only when the inviter is entitled to be mailed through that contact. */
export type RequireReadableInvitationContact = (
  question: InvitationContactQuestion,
) => Effect.Effect<void, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable>;

/** Whether the inviter holds `counterparty.access.manage` for the Counterparty in the scope. */
export type InviterManagesCounterparty = (
  question: InvitationContactQuestion,
) => Effect.Effect<boolean, CounterpartyAccessUnavailable>;

type ContactRequest = Parameters<typeof executePartyContactPointDetail>[0];
type ContactAnswer = Effect.Success<ReturnType<typeof executePartyContactPointDetail>>;
type LinkAnswer = Effect.Success<ReturnType<typeof executeContactPointCounterpartyLinkWithAuthorization>>;

/** How the inviter's own question reaches Party Registry's Contact Point Read. */
export type InvitationContactRead<Failure, Requirements> = (
  request: ContactRequest,
) => Effect.Effect<ContactAnswer, Failure, Requirements>;

/** How the inviter's own question reaches Party Registry's Contact Point link Read. */
export type InvitationContactLinkRead<Failure, Requirements> = (
  request: ContactPointCounterpartyLinkRequest,
) => Effect.Effect<LinkAnswer, Failure, Requirements>;

/**
 * One answer for a contact that does not exist, belongs to another Tenant or company, is no Current e-mail revision or is
 * not the inviter's to use: telling them apart would disclose which contacts exist.
 */
const refused = () =>
  new CounterpartyAccessContractViolation({
    code: 'invitation_invalid',
    reason: 'The delivery reference is not a Current e-mail Contact Point revision you may use',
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
const isFinalContactRefusal = Schema.is(
  Schema.Union([
    PartyContactPointDetailForbiddenProblemSchema,
    PartyContactPointDetailInvalidProblemSchema,
    PartyContactPointDetailNotFoundProblemSchema,
    PartyContactPointDetailPolicyConflictProblemSchema,
    PartyContactPointDetailPolicyProblemSchema,
  ]),
);
const isFinalLinkRefusal = Schema.is(
  Schema.Union([
    ContactPointCounterpartyLinkForbiddenProblemSchema,
    ContactPointCounterpartyLinkInvalidProblemSchema,
    ContactPointCounterpartyLinkNotFoundProblemSchema,
    ContactPointCounterpartyLinkPolicyConflictProblemSchema,
    ContactPointCounterpartyLinkPolicyProblemSchema,
  ]),
);

const contactPointRefOf = (tenantId: string, named: InvitationContactPoint) => ({
  moduleId: 'party.registry' as const,
  resourceId: named.contactPointId,
  resourceType: 'party.registry.party-contact-point' as const,
  tenantId,
});

/** The staff rule: the inviter may read this contact's address themselves. */
export const requireReadableInvitationContact = <Failure, Requirements>(
  tenantId: string,
  named: InvitationContactPoint,
  read: InvitationContactRead<Failure, Requirements>,
): Effect.Effect<void, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable, Requirements> =>
  read({ contactPointRef: contactPointRefOf(tenantId, named) }).pipe(
    // a failed answer can repeat what it carried, so only its kind is kept
    Effect.mapError((cause) => (isFinalContactRefusal(cause) ? refused() : unavailable(cause))),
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

/** The customer administrator rule: Party Registry ties this contact to this Counterparty's company. */
export const requireTiedInvitationContact = <Failure, Requirements>(
  tenantId: string,
  question: Pick<InvitationContactQuestion, 'contactPoint' | 'counterpartyRef'>,
  read: InvitationContactLinkRead<Failure, Requirements>,
): Effect.Effect<void, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable, Requirements> =>
  read({
    contactPointRef: contactPointRefOf(tenantId, question.contactPoint),
    counterpartyRef: question.counterpartyRef,
  }).pipe(
    Effect.mapError((cause) => (isFinalLinkRefusal(cause) ? refused() : unavailable(cause))),
    Effect.flatMap((answer) =>
      answer.outcome === 'TIED' && answer.revision === question.contactPoint.revision && answer.type === 'EMAIL'
        ? Effect.void
        : Effect.fail(refused()),
    ),
  );

type ContactReadRequirementKey =
  (typeof INVITATION_CONTACT_READ_REQUIREMENTS)[keyof typeof INVITATION_CONTACT_READ_REQUIREMENTS]['key'];
type ContactLinkRequirementKey =
  (typeof INVITATION_CONTACT_LINK_REQUIREMENTS)[keyof typeof INVITATION_CONTACT_LINK_REQUIREMENTS]['key'];

/** The inviter's own verified request, so Party Registry judges the inviter and no one else. */
const delegation = (scope: OperationalScope, crypto: SecureRandom.SecureRandom['Service']) =>
  acquireDelegatedGatewayContext(
    {
      audience: 'party-registry',
      legalEntityScope: 'subject',
      requestCorrelation: scope.correlationId,
      subject: { _tag: 'Assertion', scope },
    },
    crypto,
  );

const askAsInviter = (
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
  requirementKey: ContactReadRequirementKey,
) =>
  Effect.fn('CounterpartyInvitationContactAccess.askAsInviter')(function* ask(request: ContactRequest) {
    yield* requireModuleOperation(requirementKey);
    const issued = yield* delegation(scope, crypto);
    return yield* executePartyContactPointDetailWithAuthorization(request, issued.authorization, scope.correlationId, {
      baseUrl: new URL(issued.apiBaseUrl),
      compositionRevision: issued.compositionRevision,
    });
  });

const askLinkAsInviter = (
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
  requirementKey: ContactLinkRequirementKey,
) =>
  Effect.fn('CounterpartyInvitationContactAccess.askLinkAsInviter')(function* ask(
    request: ContactPointCounterpartyLinkRequest,
  ) {
    yield* requireModuleOperation(requirementKey);
    const issued = yield* delegation(scope, crypto);
    return yield* executeContactPointCounterpartyLinkWithAuthorization(
      request,
      issued.authorization,
      scope.correlationId,
      { baseUrl: new URL(issued.apiBaseUrl), compositionRevision: issued.compositionRevision },
    );
  });

/**
 * The rule of one Create or Resend: a customer administrator of the Counterparty is held to its company's contacts,
 * anyone else to the contacts they may read. Only the one Read that applies is asked.
 */
export const requireInvitationContactUsing =
  <ReadFailure, LinkFailure>(rule: {
    readonly manages: InviterManagesCounterparty;
    readonly readContact: InvitationContactRead<ReadFailure, never>;
    readonly readLink: InvitationContactLinkRead<LinkFailure, never>;
    readonly tenantId: string;
  }): RequireReadableInvitationContact =>
  (question) =>
    rule
      .manages(question)
      .pipe(
        Effect.flatMap((administers) =>
          administers
            ? requireTiedInvitationContact(rule.tenantId, question, rule.readLink)
            : requireReadableInvitationContact(rule.tenantId, question.contactPoint, rule.readContact),
        ),
      );

/** The rule as the deployed Actions ask it: both Reads go to Party Registry with the inviter's own relayed identity. */
export const invitationContactAccessForScope = (
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
  requirements: {
    readonly link: ContactLinkRequirementKey;
    readonly read: ContactReadRequirementKey;
  },
  manages: InviterManagesCounterparty,
): RequireReadableInvitationContact =>
  requireInvitationContactUsing({
    manages,
    readContact: askAsInviter(scope, crypto, requirements.read),
    readLink: askLinkAsInviter(scope, crypto, requirements.link),
    tenantId: scope.tenantId,
  });

/** Whether the port's own access check says the inviter holds `counterparty.access.manage` for the Counterparty. */
export const inviterManagesCounterpartyOver =
  (check: CounterpartyAccessPortService['check']): InviterManagesCounterparty =>
  ({ counterpartyRef, inviter, scope }) =>
    check({ counterpartyRef, permission: 'counterparty.access.manage', principal: inviter, scope }).pipe(
      Effect.flatMap((decision) =>
        decision === 'UNAVAILABLE' ? Effect.fail(unavailable(decision)) : Effect.succeed(decision === 'ALLOWED'),
      ),
    );
