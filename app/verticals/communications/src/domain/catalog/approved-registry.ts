import type { CounterpartyInvitationRefusal } from '@app/counterparty-invitation-contracts/counterparty-invitation';
import { COUNTERPARTY_INVITATION_COMMUNICATION as INVITATION } from '@app/counterparty-invitation-contracts/counterparty-invitation-communication';
import { Result, Schema } from 'effect';

import { TransactionalMessageTypeSchema } from './message-type.ts';
import type { TransactionalMessageType } from './message-type.ts';
import { SourceStopReasonSchema } from './vocabulary.ts';

const decodeType = Schema.decodeUnknownResult(TransactionalMessageTypeSchema, { onExcessProperty: 'error' });

/**
 * Source owner of the three Portal Auth message types: Commerce Portal Auth is the sole owner of issuance, token / OTP /
 * link, expiry, binding and recovery, and the only module that may issue a request for them (#1406, AUTH-COM-01).
 */
const PORTAL_AUTH_OWNER = 'commerce.customer-context';
/** What Portal Auth's assessment answers about an issuance: its own verdict, or that it is another account's. */
type SourceVerdict = 'CURRENT' | 'FOREIGN_RECIPIENT' | typeof SourceStopReasonSchema.Type;
/**
 * The source state an Auth answer reads as. Auth alone judges its issuance lifecycle and answers a verdict, so no state name
 * or transition of Auth exists here: only `CURRENT` is eligible, each of Auth's stop reasons stops with that same reason
 * (#1406), and an issuance of another account stays the generic ineligible state.
 */
export const sourceVerdictStateKey = (verdict: SourceVerdict) =>
  `communications.core.source-verdict.${verdict.toLowerCase().replaceAll('_', '-')}`;
/** Where the ORIGINAL recipient contact comes from: the endpoint Auth bound to the issuance, evidenced by its issuance-time snapshot. */
const PORTAL_AUTH_CONTACT = {
  contactOwner: PORTAL_AUTH_OWNER,
  contactResourceType: 'commerce.customer-context.portal-auth-endpoint',
  evidenceKinds: ['HISTORICAL_SNAPSHOT'],
} as const;

/**
 * One Portal Auth security message type. The three share every rule that is a security fact of Auth and differ only by
 * what they mean:
 * - REQUIRED: the account owner cannot proceed without it, so a stop is a failure to report and never a quiet skip;
 * - recovery `NONE` and resend `NOT_ALLOWED` (both absent = the defaults): only Auth itself may issue a NEW issuance or an
 *   Explicit Resend, and the Auth owner has approved neither, so no automatic second attempt and no resend exists;
 * - no documents: a security message never carries one.
 * The Privacy purpose reference is a PROPOSED name; its Privacy-owned values are an open input gate (see #1406 report).
 */
const portalAuthType = (flow: string, ownerRenderedSlot: string, meaning: string): TransactionalMessageType =>
  // an approved type that does not satisfy its own schema is a defect of this build: it fails at module load, never silently
  Result.getOrThrow(
    decodeType({
      audience: { mode: 'INDIVIDUAL' },
      currentness: { requireLatestSourceRevision: true },
      eligibleSourceStates: [sourceVerdictStateKey('CURRENT')],
      ineligibleSourceStates: SourceStopReasonSchema.literals.map((reason) => ({
        reason,
        state: sourceVerdictStateKey(reason),
      })),
      meaning,
      onboarding: 'ACTIVE',
      privacyPurposeRefs: [`commerce.customer-context.portal-auth.${flow}`],
      purpose: `commerce.customer-context.portal-auth.${flow}`,
      requiredness: 'REQUIRED',
      result: {
        kind: 'MESSAGE_INTENTS',
        slots: [
          {
            cardinality: 'EXACTLY_ONE',
            recipientRole: 'account-holder',
            slotKey: 'account-holder',
            source: { ...PORTAL_AUTH_CONTACT, evidenceKinds: [...PORTAL_AUTH_CONTACT.evidenceKinds] },
          },
        ],
      },
      revision: 1,
      sourceOwner: PORTAL_AUTH_OWNER,
      status: 'ACTIVE',
      // The one secret slot of the flow is Auth's to fill; no generic value exists for these types, so a revision may
      // carry that slot and nothing else, and activation refuses a revision that lacks it.
      placeholderContract: { placeholders: [{ kind: 'owner-rendered', name: ownerRenderedSlot, required: true }] },
      typeId: `commerce.customer-context.portal-auth.${flow}-message`,
    }),
  );

/**
 * What the invitation owner's assessment answers about one proof, read as the source states of its type (#1405): whether
 * it would be released, why not, or that it would be but no name of the inviting company is approved or no claim link
 * is configured.
 */
type InvitationVerdict = 'CLAIM_LINK_MISSING' | 'COMPANY_NAME_MISSING' | 'CURRENT' | CounterpartyInvitationRefusal;
export const invitationVerdictStateKey = (verdict: InvitationVerdict) =>
  `communications.core.invitation-verdict.${verdict.toLowerCase().replaceAll('_', '-')}`;

/**
 * Why each answer other than `CURRENT` stops the invitation message. `BINDING_MISMATCH` is declared nowhere, so it stays
 * the generic `SOURCE_STATE_INELIGIBLE`: the request names a proof its own contact is not of.
 */
const INVITATION_STOPS = [
  ['AUTHORITY_LOST', 'SOURCE_NO_LONGER_VALID'],
  ['CLAIM_LINK_MISSING', 'SOURCE_CONTENT_NOT_APPROVED'],
  ['CLAIMED', 'SOURCE_CONSUMED'],
  ['COMPANY_NAME_MISSING', 'SOURCE_CONTENT_NOT_APPROVED'],
  ['CONTACT_NOT_CURRENT', 'SOURCE_NO_LONGER_VALID'],
  ['CONTACT_NOT_TIED', 'SOURCE_NO_LONGER_VALID'],
  ['EXPIRED', 'SOURCE_EXPIRED'],
  ['REVOKED', 'SOURCE_REVOKED'],
  ['SUPERSEDED', 'SOURCE_SUPERSEDED'],
] as const;

/** The two placeholders of the invitation message, and nothing else may ever be in it (PO 1B). */
export const INVITATION_PLACEHOLDERS = {
  /** The owner-approved name of the inviting company, supplied by the owner with its release. */
  companyName: 'inviting_company_name',
  /** The link that carries the proof: owner-rendered, so no preview, history or log ever holds it. */
  link: 'invitation_link',
} as const;

/**
 * The Counterparty Access Invitation message (#1405). The invitation owner (#326) is the sole source owner: it alone
 * states whether the proof is Current and alone releases the original address, the claim link and the company name.
 * - REQUIRED: the invited person cannot continue without it, so a stop is a failure to report;
 * - recovery `NONE` and resend `NOT_ALLOWED` (both absent): only a new invitation operation of the owner may send again;
 * - the recipient is the invitation itself, on the contact of the proof's own delivery binding, never a later contact;
 * - before verification the message names the inviting company only, never the intended Permissions, the target
 *   Counterparty or anything else of the invitation (PO 1B). No document.
 * The Privacy purpose reference is a PROPOSED name, as for the Portal Auth types.
 */
export const counterpartyInvitationType: TransactionalMessageType = Result.getOrThrow(
  decodeType({
    audience: { mode: 'INDIVIDUAL' },
    currentness: { requireLatestSourceRevision: true },
    eligibleSourceStates: [invitationVerdictStateKey('CURRENT')],
    ineligibleSourceStates: INVITATION_STOPS.map(([verdict, reason]) => ({
      reason,
      state: invitationVerdictStateKey(verdict),
    })),
    meaning: 'Invites a person to continue securely to OntOS Commerce on behalf of the named inviting company.',
    onboarding: 'ACTIVE',
    placeholderContract: {
      placeholders: [
        { kind: 'text', name: INVITATION_PLACEHOLDERS.companyName, ownerSupplied: true, required: true },
        { kind: 'owner-rendered', name: INVITATION_PLACEHOLDERS.link, required: true },
      ],
    },
    privacyPurposeRefs: [INVITATION.purpose],
    purpose: INVITATION.purpose,
    requiredness: 'REQUIRED',
    result: {
      kind: 'MESSAGE_INTENTS',
      slots: [
        {
          cardinality: 'EXACTLY_ONE',
          recipientRole: INVITATION.recipientRole,
          slotKey: INVITATION.recipientRole,
          source: {
            contactOwner: INVITATION.sourceModule,
            contactResourceType: INVITATION.contactResourceType,
            evidenceKinds: ['HISTORICAL_SNAPSHOT'],
          },
        },
      ],
    },
    revision: 1,
    sourceOwner: INVITATION.sourceModule,
    status: 'ACTIVE',
    typeId: INVITATION.messageType,
  }),
);

/**
 * The explicit approved set of Transactional Message Types. A type enters only through an approved owner activation
 * together with its source onboarding contract; nothing is discovered and nothing is a default.
 *
 * Today the approved set is the three Commerce Portal Auth e-mails (#1406): the verification link, the password reset
 * link and the second-factor one-time code, and the Counterparty Access Invitation (#1405, PROPOSED until the product
 * owner approves it). Their text lives in approved Template Revisions, never here, and the secret (link, code) is
 * owner-rendered by its owner and never part of any request, intent, history or preview.
 *
 * An invalid list is never replaced by an empty registry, which would silently drop every other approved type
 * (BR-05/AC-04): the production decision layer fails to build with MessageTypeRegistryInvalid, and a unit test builds
 * this exact list so CI fails too. Test fixtures live in the unit tests, never here.
 */
export const approvedMessageTypes: readonly TransactionalMessageType[] = [
  portalAuthType(
    'verify-email',
    'verification_link',
    'Asks the account holder to confirm the e-mail address of a newly created Portal account.',
  ),
  portalAuthType(
    'reset-password',
    'reset_link',
    'Gives the account holder the one-time link to choose a new Portal password.',
  ),
  portalAuthType('otp', 'otp_code', 'Gives the account holder the one-time code of the second sign-in step.'),
  counterpartyInvitationType,
];
