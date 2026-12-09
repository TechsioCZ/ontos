/**
 * The operations that ask ANOTHER owner something Now: the intake Action and the pre-handoff worker. Core binds an operation
 * requirement to ONE consuming entrypoint, so each of them names its own requirement for the same ask.
 *
 * `RECONCILE_EVIDENCE` is kept ON PURPOSE although `reconcile-provider-evidence` asks no owner since #1632: it hands a due
 * continuation to the handoff relay, and the pre-handoff worker asks. No registered workload call names that worker, so the
 * Shell issues nothing for these requirements and they grant nothing. They are not removed here because the invitation lane
 * (unmerged) adds its own `RECONCILE_EVIDENCE` keys to this file and pins them in the manifest, the admission test and the
 * module contract test; removing them on both sides in one merge is a follow-up (listed in `MESSAGING_ADAPTER.md`, "Gaps and their owners").
 */
export const OWNER_ASK_CONSUMERS = {
  PREPARE_HANDOFF: 'communications.core.prepare-message-handoff',
  RECONCILE_EVIDENCE: 'communications.core.reconcile-provider-evidence',
  SUBMIT: 'communications.core.submit-communication-request',
} as const;

export type OwnerAskConsumer = (typeof OWNER_ASK_CONSUMERS)[keyof typeof OWNER_ASK_CONSUMERS];

const CUSTOMER_CONTEXT_MODULE = 'commerce.customer-context';

/**
 * The published owner Reads Communications asks. Each names the provider operation the manifest requires, the branch condition
 * and the evidence meanings it relies on, and the requirement key per entrypoint that may ask it, which the adapter sends and Core
 * matches against the manifest's `requirements.operations`. The condition and evidence names are PROPOSED: no owner has
 * confirmed them (R-D9); they are Communications' own vocabulary and Core never evaluates them.
 */
export const OWNER_ASKS = {
  /**
   * Auth's protected release of the original address and the one slot of an attempt. Only the handoff step releases, so only
   * that worker names a requirement for it: the intake Action and the reconcile worker can ask Auth for no secret.
   */
  AUTH_PROTECTED_RELEASE: {
    condition: 'communications.core.condition.cleared-attempt-preparation',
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
      [OWNER_ASK_CONSUMERS.RECONCILE_EVIDENCE]:
        'communications.core.requirement.reconcile-evidence-auth-issuance-source',
      [OWNER_ASK_CONSUMERS.SUBMIT]: 'communications.core.requirement.submit-auth-issuance-source',
    },
    provider: {
      entrypointKey: 'commerce.customer-context.api.portal-auth-issuance-source',
      moduleId: CUSTOMER_CONTEXT_MODULE,
      schemaVersion: '1',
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
      [OWNER_ASK_CONSUMERS.RECONCILE_EVIDENCE]:
        'communications.core.requirement.reconcile-evidence-invitation-assessment',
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
    condition: 'communications.core.condition.cleared-attempt-preparation',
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
      [OWNER_ASK_CONSUMERS.RECONCILE_EVIDENCE]:
        'communications.core.requirement.reconcile-evidence-privacy-source-processing',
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
      [OWNER_ASK_CONSUMERS.RECONCILE_EVIDENCE]:
        'communications.core.requirement.reconcile-evidence-privacy-pre-verification',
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
