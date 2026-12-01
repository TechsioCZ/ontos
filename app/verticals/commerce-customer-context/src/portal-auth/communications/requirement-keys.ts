import { registerSystemWorkload } from '@app/core-runtime';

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
  condition: 'commerce.customer-context.condition.committed-invitation-proof-delivery',
  evidence: ['commerce.customer-context.evidence.counterparty-invitation.committed-proof-delivery'],
  key: 'commerce.customer-context.requirement.invitation-submit-communication-request',
  provider: PORTAL_AUTH_SOURCE_REQUIREMENTS.SUBMIT_REQUEST.provider,
} as const;

/**
 * Before it submits, the invitation source worker binds the Privacy subject of the invitation's recipient, who has
 * verified no address (#1405), through the same public Privacy Action and the same system workload as the Portal Auth
 * bind, under a requirement of its own entrypoint.
 */
export const INVITATION_BIND_REQUIREMENT = {
  condition: 'commerce.customer-context.condition.counterparty-invitation-pre-verification-subject',
  evidence: ['commerce.customer-context.evidence.counterparty-invitation.committed-proof-delivery'],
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
    condition: 'commerce.customer-context.condition.releasable-invitation-proof',
    evidence: ['commerce.customer-context.evidence.counterparty-invitation.original-delivery-binding'],
    key: 'commerce.customer-context.requirement.invitation-assessment-original-address',
    provider: INVITATION_ORIGINAL_ADDRESS_PROVIDER,
  },
  'commerce.customer-context.api.counterparty-invitation-release': {
    condition: 'commerce.customer-context.condition.releasable-invitation-proof',
    evidence: ['commerce.customer-context.evidence.counterparty-invitation.original-delivery-binding'],
    key: 'commerce.customer-context.requirement.invitation-release-original-address',
    provider: INVITATION_ORIGINAL_ADDRESS_PROVIDER,
  },
} as const;

/**
 * What Create and Resend ask Party Registry before they accept a delivery contact (#1405): whether the inviter may read
 * it, with the inviter's own relayed identity.
 */
const INVITATION_CONTACT_READ_PROVIDER = {
  entrypointKey: 'party.registry.api.party-contact-point-detail',
  moduleId: 'party.registry',
  schemaVersion: '1',
} as const;
export const INVITATION_CONTACT_READ_REQUIREMENTS = {
  'commerce.customer-context.create-counterparty-access-invitation': {
    condition: 'commerce.customer-context.condition.inviter-named-delivery-contact',
    evidence: ['commerce.customer-context.evidence.counterparty-invitation.inviter-readable-contact'],
    key: 'commerce.customer-context.requirement.create-invitation-contact-read',
    provider: INVITATION_CONTACT_READ_PROVIDER,
  },
  'commerce.customer-context.resend-counterparty-access-invitation': {
    condition: 'commerce.customer-context.condition.inviter-named-delivery-contact',
    evidence: ['commerce.customer-context.evidence.counterparty-invitation.inviter-readable-contact'],
    key: 'commerce.customer-context.requirement.resend-invitation-contact-read',
    provider: INVITATION_CONTACT_READ_PROVIDER,
  },
} as const;
