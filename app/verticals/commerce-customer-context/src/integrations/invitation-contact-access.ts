import { requireModuleOperation, trustedNow } from '@app/core-runtime';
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
import { DateTime, Effect, Option, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { withSafeCause } from '../../api/portal-auth/provider/safe-failure.ts';
import type {
  CounterpartyPermissionScope,
  CounterpartyRef,
  PrincipalRef,
} from '../../shared/domain/access-contract.ts';
import { CounterpartyAccessContractViolation } from '../../shared/domain/counterparty-access-contract-violation.ts';
import { CounterpartyAccessUnavailable } from '../../shared/domain/counterparty-access-unavailable.ts';
import { invitationContactRuleOf } from '../../shared/domain/invitation-contact-reference.ts';
import type {
  InvitationContactPoint,
  InvitationContactRule,
} from '../../shared/domain/invitation-contact-reference.ts';
import type {
  INVITATION_CONTACT_LINK_REQUIREMENTS,
  INVITATION_CONTACT_READ_REQUIREMENTS,
} from '../portal-auth/communications/requirement-keys.ts';

/**
 * Whoever creates or resends an invitation may only use a contact they are entitled to (#1405), and Party Registry says
 * so, never this module. Two cases, chosen by the kind of inviter (owner decision 2026-12-02), both asked with the
 * inviter's own relayed identity, so no permission is added and the module never asks as itself:
 *
 * - a portal (customer) administrator may use only a contact tied to that Counterparty's company: Party Registry's
 *   `contact-point-counterparty-link` Read;
 * - staff keep the Party-read rule: they must be allowed to read the contact, Party Registry's Contact Point Read, which
 *   answers the address only to a caller who may read contact values.
 *
 * Either way the contact must be a Current, ACTIVE e-mail revision other than the e-mail for electronic documents, and
 * every refusal is one and the same answer, so none says whether a contact exists.
 */

/** The question of one Create or Resend: which contact, for which Counterparty, in which scope, by whom. */
export interface InvitationContactQuestion {
  readonly contactPoint: InvitationContactPoint;
  readonly counterpartyRef: CounterpartyRef;
  readonly inviter: PrincipalRef;
  readonly scope: CounterpartyPermissionScope;
}

/** Only the staff Read exposes a validity window. Neither the address nor the delegated credential leaves the Read. */
interface ContactWindow {
  readonly validFrom: number;
  readonly validUntil: number;
}

type ContactEvidence = { readonly rule: 'COMPANY_TIE' } | (ContactWindow & { readonly rule: 'PARTY_READ' });

type PrepareInvitationContact = (
  question: InvitationContactQuestion,
) => Effect.Effect<ContactEvidence, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable>;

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
): Effect.Effect<ContactWindow, CounterpartyAccessContractViolation | CounterpartyAccessUnavailable, Requirements> =>
  read({ contactPointRef: contactPointRefOf(tenantId, named) }).pipe(
    // a failed answer can repeat what it carried, so only its kind is kept
    Effect.mapError((cause) => (isFinalContactRefusal(cause) ? refused() : unavailable(cause))),
    Effect.flatMap((answer) =>
      answer.contactPointRef.resourceId === named.contactPointId &&
      answer.contactPointRef.tenantId === tenantId &&
      answer.current &&
      answer.state === 'ACTIVE' &&
      answer.revision === named.revision &&
      answer.value?.type === 'EMAIL' &&
      answer.value.usage === undefined
        ? Effect.succeed({
            validFrom: DateTime.toEpochMillis(answer.validFrom),
            validUntil: Math.min(
              answer.validTo === null ? Infinity : DateTime.toEpochMillis(answer.validTo),
              answer.end === null ? Infinity : DateTime.toEpochMillis(answer.end.effectiveEnd),
            ),
          })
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
      callingAppId: 'commerce-customer-context',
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
 * The contact of an approved B2B applicant (#2493), asked as the approving person: Party Registry must tie it to the
 * company of this Counterparty, so an approval never opens a company to an address that is not its own contact.
 */
export const requireTiedContactForScope = (
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
  requirement: ContactLinkRequirementKey,
  question: Pick<InvitationContactQuestion, 'contactPoint' | 'counterpartyRef'>,
) => requireTiedInvitationContact(scope.tenantId, question, askLinkAsInviter(scope, crypto, requirement));

/**
 * The rule of one Create or Resend: a portal administrator is held to the Counterparty's company contacts, staff to the
 * contacts they may read. Only the one Read the rule names is asked, and the rule that admitted the contact is answered.
 */
export const requireInvitationContactUsing =
  <ReadFailure, LinkFailure>(input: {
    readonly readContact: InvitationContactRead<ReadFailure, never>;
    readonly readLink: InvitationContactLinkRead<LinkFailure, never>;
    readonly rule: InvitationContactRule;
    readonly tenantId: string;
  }): PrepareInvitationContact =>
  (question) =>
    input.rule === 'COMPANY_TIE'
      ? requireTiedInvitationContact(input.tenantId, question, input.readLink).pipe(
          Effect.as({ rule: 'COMPANY_TIE' as const }),
        )
      : requireReadableInvitationContact(input.tenantId, question.contactPoint, input.readContact).pipe(
          Effect.map((window) => ({ ...window, rule: 'PARTY_READ' as const })),
        );

/** A Current answer must not outlive a known End while the Action waits for its write locks. */
export const currentInvitationContactRule = (evidence: ContactEvidence) =>
  trustedNow.pipe(
    Effect.mapError(unavailable),
    Effect.map(DateTime.toEpochMillis),
    Effect.flatMap((now) =>
      evidence.rule === 'COMPANY_TIE' || (now >= evidence.validFrom && now < evidence.validUntil)
        ? Effect.succeed(evidence.rule)
        : Effect.fail(refused()),
    ),
  );

/** An inviter that is neither a portal administrator nor staff: no rule admits any contact of theirs. */
const unknownInviter = () =>
  new CounterpartyAccessContractViolation({
    code: 'inviter_authority_denied',
    reason: 'This sign-in cannot choose an invitation contact',
  });

/**
 * The rule as the deployed Actions ask it: by the inviter's kind, with the inviter's own relayed identity. An inviter of
 * no known kind is refused before any Read is asked, so no proof is issued for them.
 */
export const invitationContactAccessForScope = (
  scope: OperationalScope,
  crypto: SecureRandom.SecureRandom['Service'],
  requirements: {
    readonly link: ContactLinkRequirementKey;
    readonly read: ContactReadRequirementKey;
  },
): PrepareInvitationContact =>
  Option.match(invitationContactRuleOf(scope), {
    onNone: () => () => Effect.fail(unknownInviter()),
    onSome: (rule) =>
      requireInvitationContactUsing({
        readContact: askAsInviter(scope, crypto, requirements.read),
        readLink: askLinkAsInviter(scope, crypto, requirements.link),
        rule,
        tenantId: scope.tenantId,
      }),
  });
