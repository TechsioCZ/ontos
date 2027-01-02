import { registerSystemWorkload } from '@app/core-runtime';

const RELEASABLE_PROOF_CONDITION = 'commerce.customer-context.condition.releasable-invitation-proof';
const COMMITTED_PROOF_DELIVERY_CONDITION = 'commerce.customer-context.condition.committed-invitation-proof-delivery';
const COMMITTED_PROOF_DELIVERY_EVIDENCE =
  'commerce.customer-context.evidence.counterparty-invitation.committed-proof-delivery';
const COMPANY_CONTACT_EVIDENCE = 'commerce.customer-context.evidence.counterparty-invitation.company-contact';

/**
 * The operation requirements of the Portal Auth source worker (#1618): the manifest declares them, and the gateways name
 * one on every delegated call, so the Shell issues an assertion only for the provider operation the worker declares. The
 * condition and evidence names are PROPOSED: no owner has confirmed them, and Core never evaluates them.
 */
export const PORTAL_AUTH_SOURCE_WORKER_KEY = 'commerce.customer-context.submit-portal-auth-communication-request';

/**
 * The system workload the Tenant enrols for the source worker: the Shell runs its bind and submit under that Principal.
 * Without this declaration no Tenant can create it.
 */
export const portalAuthSourceWorkload = registerSystemWorkload({ jobKey: PORTAL_AUTH_SOURCE_WORKER_KEY });

export const PORTAL_AUTH_SOURCE_REQUIREMENTS = {
  BIND_SUBJECT: {
    condition: 'commerce.customer-context.condition.portal-auth-pre-verification-subject',
    evidence: ['commerce.customer-context.evidence.portal-auth.committed-communication-request'],
    key: 'commerce.customer-context.requirement.portal-auth-bind-pre-verification-subject',
    provider: {
      entrypointKey: 'privacy.core.bind-pre-verification-subject',
      moduleId: 'privacy.core',
      schemaVersion: '1',
    },
  },
  SUBMIT_REQUEST: {
    condition: 'commerce.customer-context.condition.portal-auth-committed-communication-request',
    evidence: ['commerce.customer-context.evidence.portal-auth.committed-communication-request'],
    key: 'commerce.customer-context.requirement.portal-auth-submit-communication-request',
    provider: {
      entrypointKey: 'communications.core.submit-communication-request',
      moduleId: 'communications.core',
      schemaVersion: '1',
    },
  },
} as const;

/**
 * The invitation source worker (#1405) asks the same public Action under the same system workload: a second job would give
 * `communications.core.request-source` a second holder, which every call would refuse. Its requirement is its own, because
 * Core binds a requirement to exactly one consuming entrypoint.
 */
export const INVITATION_SOURCE_WORKER_KEY =
  'commerce.customer-context.submit-counterparty-invitation-communication-request';

export const INVITATION_SOURCE_REQUIREMENT = {
  condition: COMMITTED_PROOF_DELIVERY_CONDITION,
  evidence: [COMMITTED_PROOF_DELIVERY_EVIDENCE],
  key: 'commerce.customer-context.requirement.invitation-submit-communication-request',
  provider: PORTAL_AUTH_SOURCE_REQUIREMENTS.SUBMIT_REQUEST.provider,
} as const;

/**
 * The invitation outcome observer (#1405 INV-COM-12, HR-12) asks the public Communications outcome feed what became of the
 * request of one committed proof, under the same system workload as the source worker, in its own genuine delivery. Core binds
 * a requirement to one consuming entrypoint, so it names its own.
 */
export const INVITATION_OUTCOME_WORKER_KEY =
  'commerce.customer-context.observe-counterparty-invitation-communication-outcome';

export const INVITATION_OUTCOME_REQUIREMENT = {
  condition: COMMITTED_PROOF_DELIVERY_CONDITION,
  evidence: [COMMITTED_PROOF_DELIVERY_EVIDENCE],
  key: 'commerce.customer-context.requirement.invitation-communication-outcome-feed',
  provider: {
    entrypointKey: 'communications.core.api.communication-outcome-feed',
    moduleId: 'communications.core',
    schemaVersion: '1',
  },
} as const;

/**
 * Before it submits, the invitation source worker binds the Privacy subject of the invitation's recipient, who has
 * verified no address (#1405), through the same public Privacy Action and the same system workload as the Portal Auth
 * bind, under a requirement of its own entrypoint.
 */
export const INVITATION_BIND_REQUIREMENT = {
  condition: 'commerce.customer-context.condition.counterparty-invitation-pre-verification-subject',
  evidence: [COMMITTED_PROOF_DELIVERY_EVIDENCE],
  key: 'commerce.customer-context.requirement.invitation-bind-pre-verification-subject',
  provider: PORTAL_AUTH_SOURCE_REQUIREMENTS.BIND_SUBJECT.provider,
} as const;

/**
 * What the two invitation Reads ask Party Registry (#1405): the e-mail of the one Contact Point revision the invitation
 * was bound to. Core binds a requirement to one consuming entrypoint, so each Read names its own.
 */
const INVITATION_ORIGINAL_ADDRESS_PROVIDER = {
  entrypointKey: 'party.registry.api.contact-point-original-email',
  moduleId: 'party.registry',
  schemaVersion: '1',
} as const;
export const INVITATION_ORIGINAL_ADDRESS_REQUIREMENTS = {
  'commerce.customer-context.api.counterparty-invitation-assessment': {
    condition: RELEASABLE_PROOF_CONDITION,
    evidence: ['commerce.customer-context.evidence.counterparty-invitation.original-delivery-binding'],
    key: 'commerce.customer-context.requirement.invitation-assessment-original-address',
    provider: INVITATION_ORIGINAL_ADDRESS_PROVIDER,
  },
  'commerce.customer-context.api.counterparty-invitation-release': {
    condition: RELEASABLE_PROOF_CONDITION,
    evidence: ['commerce.customer-context.evidence.counterparty-invitation.original-delivery-binding'],
    key: 'commerce.customer-context.requirement.invitation-release-original-address',
    provider: INVITATION_ORIGINAL_ADDRESS_PROVIDER,
  },
} as const;

/**
 * What Create and Resend ask Party Registry when the inviter does not administer the Counterparty (#1405): whether the
 * inviter may read the delivery contact, with the inviter's own relayed identity.
 */
const CREATE_INVITATION_ENTRYPOINT = 'commerce.customer-context.create-counterparty-access-invitation';
const APPROVE_B2B_REGISTRATION_ENTRYPOINT = 'commerce.customer-context.approve-b2b-registration';
const RESEND_INVITATION_ENTRYPOINT = 'commerce.customer-context.resend-counterparty-access-invitation';
const partyRegistryProvider = <const Entrypoint extends string>(entrypointKey: Entrypoint) =>
  ({ entrypointKey, moduleId: 'party.registry', schemaVersion: '1' }) as const;
const INVITATION_CONTACT_READ_PROVIDER = partyRegistryProvider('party.registry.api.party-contact-point-detail');
export const INVITATION_CONTACT_READ_REQUIREMENTS = {
  [CREATE_INVITATION_ENTRYPOINT]: {
    condition: 'commerce.customer-context.condition.inviter-named-delivery-contact',
    evidence: ['commerce.customer-context.evidence.counterparty-invitation.inviter-readable-contact'],
    key: 'commerce.customer-context.requirement.create-invitation-contact-read',
    provider: INVITATION_CONTACT_READ_PROVIDER,
  },
  [RESEND_INVITATION_ENTRYPOINT]: {
    condition: 'commerce.customer-context.condition.inviter-named-delivery-contact',
    evidence: ['commerce.customer-context.evidence.counterparty-invitation.inviter-readable-contact'],
    key: 'commerce.customer-context.requirement.resend-invitation-contact-read',
    provider: INVITATION_CONTACT_READ_PROVIDER,
  },
} as const;

/**
 * What Create and Resend ask Party Registry when the inviter administers the Counterparty (#1405): whether the contact
 * belongs to that Counterparty's company. Core binds a requirement to one consuming entrypoint, so each Action names its
 * own.
 */
const INVITATION_CONTACT_LINK_PROVIDER = partyRegistryProvider('party.registry.api.contact-point-counterparty-link');
export const INVITATION_CONTACT_LINK_REQUIREMENTS = {
  [APPROVE_B2B_REGISTRATION_ENTRYPOINT]: {
    condition: 'commerce.customer-context.condition.approved-b2b-applicant-contact',
    evidence: [COMPANY_CONTACT_EVIDENCE],
    key: 'commerce.customer-context.requirement.approve-b2b-registration-contact-link',
    provider: INVITATION_CONTACT_LINK_PROVIDER,
  },
  [CREATE_INVITATION_ENTRYPOINT]: {
    condition: 'commerce.customer-context.condition.administrator-named-company-contact',
    evidence: [COMPANY_CONTACT_EVIDENCE],
    key: 'commerce.customer-context.requirement.create-invitation-contact-link',
    provider: INVITATION_CONTACT_LINK_PROVIDER,
  },
  [RESEND_INVITATION_ENTRYPOINT]: {
    condition: 'commerce.customer-context.condition.administrator-named-company-contact',
    evidence: [COMPANY_CONTACT_EVIDENCE],
    key: 'commerce.customer-context.requirement.resend-invitation-contact-link',
    provider: INVITATION_CONTACT_LINK_PROVIDER,
  },
} as const;

/** The two requirements each invitation Action asks Party Registry under (#1405): the staff rule and the company rule. */
export const CREATE_INVITATION_CONTACT_REQUIREMENTS = {
  link: INVITATION_CONTACT_LINK_REQUIREMENTS[CREATE_INVITATION_ENTRYPOINT].key,
  read: INVITATION_CONTACT_READ_REQUIREMENTS[CREATE_INVITATION_ENTRYPOINT].key,
} as const;
export const APPROVE_B2B_REGISTRATION_CONTACT_REQUIREMENT =
  INVITATION_CONTACT_LINK_REQUIREMENTS[APPROVE_B2B_REGISTRATION_ENTRYPOINT].key;
export const RESEND_INVITATION_CONTACT_REQUIREMENTS = {
  link: INVITATION_CONTACT_LINK_REQUIREMENTS[RESEND_INVITATION_ENTRYPOINT].key,
  read: INVITATION_CONTACT_READ_REQUIREMENTS[RESEND_INVITATION_ENTRYPOINT].key,
} as const;

/**
 * What the two invitation Reads ask Party Registry besides the address (#1405): whether the contact still belongs to the
 * Counterparty's company. Core binds a requirement to one consuming entrypoint, so each Read names its own.
 */
export const INVITATION_CONTACT_TIE_REQUIREMENTS = {
  'commerce.customer-context.api.counterparty-invitation-assessment': {
    condition: RELEASABLE_PROOF_CONDITION,
    evidence: [COMPANY_CONTACT_EVIDENCE],
    key: 'commerce.customer-context.requirement.invitation-assessment-contact-tie',
    provider: INVITATION_CONTACT_LINK_PROVIDER,
  },
  'commerce.customer-context.api.counterparty-invitation-release': {
    condition: RELEASABLE_PROOF_CONDITION,
    evidence: [COMPANY_CONTACT_EVIDENCE],
    key: 'commerce.customer-context.requirement.invitation-release-contact-tie',
    provider: INVITATION_CONTACT_LINK_PROVIDER,
  },
} as const;
