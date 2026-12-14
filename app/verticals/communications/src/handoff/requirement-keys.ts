/**
 * The operations that ask ANOTHER owner something Now: the intake Action and the pre-handoff worker. Core binds an operation
 * requirement to ONE consuming entrypoint, so each of them names its own requirement for the same ask.
 *
 * The reconcile worker (`communications.core.reconcile-provider-evidence`) asks no owner since #1632: it hands a due continuation
 * to the handoff relay, and the pre-handoff worker asks. It is therefore no consumer here and declares no requirement (T4-7).
 */
export const OWNER_ASK_CONSUMERS = {
  PREPARE_HANDOFF: 'communications.core.prepare-message-handoff',
  SUBMIT: 'communications.core.submit-communication-request',
} as const;

export type OwnerAskConsumer = (typeof OWNER_ASK_CONSUMERS)[keyof typeof OWNER_ASK_CONSUMERS];

const CUSTOMER_CONTEXT_MODULE = 'commerce.customer-context';

const CLEARED_ATTEMPT_PREPARATION = 'communications.core.condition.cleared-attempt-preparation';

/**
 * The published owner Reads Communications asks. Each names the provider operation the manifest requires, the branch condition
 * and the evidence meanings it relies on, and the requirement key per entrypoint that may ask it, which the adapter sends and Core
 * matches against the manifest's `requirements.operations`. The condition and evidence names are PROPOSED: no owner has
 * confirmed them (R-D9); they are Communications' own vocabulary and Core never evaluates them.
 */
export const OWNER_ASKS = {
  /** Catalog's decision whether one of its documents may go to the original recipient, with its link (#1791). */
  DOCUMENT_DISCLOSURE: {
    condition: CLEARED_ATTEMPT_PREPARATION,
    evidence: ['communications.core.evidence.catalog.document-disclosure-decision'],
    keys: {
      [OWNER_ASK_CONSUMERS.PREPARE_HANDOFF]:
        'communications.core.requirement.prepare-handoff-catalog-document-disclosure',
    },
    provider: {
      entrypointKey: 'commerce.catalog.api.catalog-document-disclosure',
      moduleId: 'commerce.catalog',
      schemaVersion: '1',
    },
  },
  /**
   * Auth's protected release of the original address and the one slot of an attempt. Only the handoff step releases, so only
   * that worker names a requirement for it: the intake Action and the reconcile worker can ask Auth for no secret.
   */
  AUTH_PROTECTED_RELEASE: {
    condition: CLEARED_ATTEMPT_PREPARATION,
    evidence: [
      'communications.core.evidence.auth.original-endpoint-release',
      'communications.core.evidence.auth.owner-slot-release',
    ],
    keys: {
      [OWNER_ASK_CONSUMERS.PREPARE_HANDOFF]: 'communications.core.requirement.prepare-handoff-auth-protected-release',
    },
    provider: {
      entrypointKey: 'commerce.customer-context.api.portal-auth-protected-release',
      moduleId: CUSTOMER_CONTEXT_MODULE,
      schemaVersion: '1',
    },
  },
  /** Auth's Current verdict and original endpoint binding of the issuance a Communication Request names. */
  AUTH_ISSUANCE_SOURCE: {
    condition: 'communications.core.condition.current-source-occurrence',
    evidence: [
      'communications.core.evidence.auth.current-issuance-state',
      'communications.core.evidence.auth.original-endpoint-binding',
    ],
    keys: {
      [OWNER_ASK_CONSUMERS.PREPARE_HANDOFF]: 'communications.core.requirement.prepare-handoff-auth-issuance-source',
      [OWNER_ASK_CONSUMERS.SUBMIT]: 'communications.core.requirement.submit-auth-issuance-source',
    },
    provider: {
      entrypointKey: 'commerce.customer-context.api.portal-auth-issuance-source',
      moduleId: CUSTOMER_CONTEXT_MODULE,
      schemaVersion: '2',
    },
  },
  /** The invitation owner's judgement of one committed proof, its address mask and the approved company name (#1405). */
  INVITATION_ASSESSMENT: {
    condition: 'communications.core.condition.current-invitation-proof',
    evidence: [
      'communications.core.evidence.invitation.current-release-judgement',
      'communications.core.evidence.invitation.original-endpoint-binding',
    ],
    keys: {
      [OWNER_ASK_CONSUMERS.PREPARE_HANDOFF]: 'communications.core.requirement.prepare-handoff-invitation-assessment',
      [OWNER_ASK_CONSUMERS.SUBMIT]: 'communications.core.requirement.submit-invitation-assessment',
    },
    provider: {
      entrypointKey: 'commerce.customer-context.api.counterparty-invitation-assessment',
      moduleId: CUSTOMER_CONTEXT_MODULE,
      schemaVersion: '1',
    },
  },
  /** The invitation owner's protected release of one attempt; only the handoff step asks for it. */
  INVITATION_RELEASE: {
    condition: CLEARED_ATTEMPT_PREPARATION,
    evidence: [
      'communications.core.evidence.invitation.original-endpoint-release',
      'communications.core.evidence.invitation.claim-link-release',
    ],
    keys: {
      [OWNER_ASK_CONSUMERS.PREPARE_HANDOFF]: 'communications.core.requirement.prepare-handoff-invitation-release',
    },
    provider: {
      entrypointKey: 'commerce.customer-context.api.counterparty-invitation-release',
      moduleId: CUSTOMER_CONTEXT_MODULE,
      schemaVersion: '1',
    },
  },
  /**
   * Privacy's Current eligibility of an exact source record or Party target, for the intended use the source named (AD-1:
   * the D21 source-processing consumer, restored).
   */
  PRIVACY_SOURCE_PROCESSING: {
    condition: 'communications.core.condition.current-source-processing',
    evidence: ['communications.core.evidence.privacy.current-source-processing-eligibility'],
    keys: {
      [OWNER_ASK_CONSUMERS.PREPARE_HANDOFF]:
        'communications.core.requirement.prepare-handoff-privacy-source-processing',
      [OWNER_ASK_CONSUMERS.SUBMIT]: 'communications.core.requirement.submit-privacy-source-processing',
    },
    provider: {
      entrypointKey: 'privacy.core.api.source-processing-eligibility',
      moduleId: 'privacy.core',
      schemaVersion: '2',
    },
  },
  /** Privacy's Current eligibility of a subject Privacy bound before its address was verified. */
  PRIVACY_PRE_VERIFICATION: {
    condition: 'communications.core.condition.current-pre-verification-processing',
    evidence: ['communications.core.evidence.privacy.current-pre-verification-eligibility'],
    keys: {
      [OWNER_ASK_CONSUMERS.PREPARE_HANDOFF]: 'communications.core.requirement.prepare-handoff-privacy-pre-verification',
      [OWNER_ASK_CONSUMERS.SUBMIT]: 'communications.core.requirement.submit-privacy-pre-verification',
    },
    provider: {
      entrypointKey: 'privacy.core.api.pre-verification-eligibility',
      moduleId: 'privacy.core',
      schemaVersion: '1',
    },
  },
} as const;

export type OwnerAsk = keyof typeof OWNER_ASKS;

/**
 * The requirement the manifest declares for ONE ask made by ONE consuming entrypoint; none for an entrypoint that may not make
 * that ask at all.
 */
export const ownerAskRequirementKey = (consumer: OwnerAskConsumer, ask: OwnerAsk): string | undefined => {
  const keys: Partial<Record<OwnerAskConsumer, string>> = OWNER_ASKS[ask].keys;
  return keys[consumer];
};
