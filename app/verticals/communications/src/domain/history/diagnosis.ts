import { Array as EffectArray, Order } from 'effect';

import { RECONCILIATION_CAPABILITY, UNRESOLVED_PERMITTED_NEXT_STEP } from '../../../shared/message-history-read.ts';
import type { PermittedNextStep, ResponsibleCapability } from '../../../shared/message-history-read.ts';
import { isStaleSourceReason } from '../catalog/decision.ts';
import { NO_REQUEST_MADE_REASON, submissionFactOfAttempt } from './delivery-result.ts';
import { attentionOf } from './source-outcome.ts';
import { latestConclusiveDelivery } from './timeline.ts';
import type { AttemptFacts, IntentHistorySummary, IntentTimelineFacts } from './timeline.ts';
import { isEffectUnresolved } from './unknown-effect.ts';

/**
 * What a diagnostic Read says about ONE message that is not finished (#1672, #1660): who owns the reason and the one next step
 * an existing owner procedure permits. It is derived from the stored facts alone, decides no retry, recovery or Privacy
 * outcome, and nothing acts on it.
 *
 * What Core's outbox delivery of the message is doing (waiting, deferred, dead) is NOT among the stored facts: a message without
 * a recorded evaluation says exactly that and points at Core. The history Reads then ask Core's published delivery-state Read
 * and name Core's state instead (`history/core-delivery-facts.ts`, #1660, #1672).
 */

export interface Diagnosis {
  /** Absent exactly when the message needs nothing: accepted or delivered, with no dispute. */
  readonly action?: { readonly capability: ResponsibleCapability; readonly nextStep: PermittedNextStep } | undefined;
  /** A closed reason that no stop, decision or recovery record carries: the latest answer or bounce, or no evaluation. */
  readonly reasonCode?: string | undefined;
}

const HANDOFF_NOT_EVALUATED_REASON_CODE = 'HANDOFF_NOT_EVALUATED';

const DOCUMENT_OWNER_ANSWERS: ReadonlySet<string> = new Set([
  'DOCUMENT_ASSET_NOT_CORE_MEDIA',
  'DOCUMENT_CLASSIFICATION_MISMATCH',
  'DOCUMENT_MEDIA_UNAVAILABLE',
  'DOCUMENT_OWNER_FORBIDDEN',
  'DOCUMENT_OWNER_MISMATCH',
  'DOCUMENT_OWNER_UNAVAILABLE',
  'DOCUMENT_PIN_NOT_CURRENT',
  'DOCUMENT_RECIPIENT_MISMATCH',
  'DOCUMENT_RECIPIENT_SCOPE_MISMATCH',
  'DOCUMENT_REVISION_NOT_CURRENT',
]);

/** The owner whose gate gave a closed stop or decision reason; every other reason is Communications' own. */
const ownerOfReason = (code: string | undefined): ResponsibleCapability => {
  if (code === undefined) {
    return 'COMMUNICATIONS';
  }
  // `SOURCE_PROTECTED` is a Privacy fact of the source, not an answer of the source owner
  if (code === 'SOURCE_PROTECTED' || code.startsWith('PRIVACY_')) {
    return 'PRIVACY';
  }
  // a link slot omitted is the release of the source owner leaving out the paragraph the link travels in
  if (
    isStaleSourceReason(code) ||
    code.startsWith('SOURCE_') ||
    code.startsWith('PROTECTED_RELEASE_') ||
    code === 'DOCUMENT_LINK_SLOT_OMITTED'
  ) {
    return 'SOURCE_OWNER';
  }
  if (code.startsWith('RECIPIENT_')) {
    return 'RECIPIENT_OWNER';
  }
  if (DOCUMENT_OWNER_ANSWERS.has(code)) {
    return 'DOCUMENT_OWNER';
  }
  return code === 'PROVIDER_SUPPRESSED' || code === 'PERMANENT_REJECTION'
    ? RECONCILIATION_CAPABILITY
    : 'COMMUNICATIONS';
};

const diagnosed = (capability: ResponsibleCapability, nextStep: PermittedNextStep, reasonCode?: string): Diagnosis => ({
  action: { capability, nextStep },
  reasonCode,
});

/** A proven stop is final for this message; an unproven one only holds it for a new evaluation. */
const stoppedBy = (code: string | undefined, proven: boolean) =>
  diagnosed(ownerOfReason(code), proven ? 'SOURCE_OWNER_DECIDES' : 'CURRENT_GATES_REEVALUATION');

/** The class of the bounce or drop the headline reports, when it reports one. */
const bounceOf = (facts: IntentTimelineFacts, { status }: IntentHistorySummary) => {
  if (status === 'DELIVERY_DEFERRED') {
    return 'BOUNCED_TRANSIENT';
  }
  return status === 'FAILED' ? latestConclusiveDelivery(facts)?.failureClass : undefined;
};

const byAttemptNumber = Order.mapInput(Order.Number, (attempt: AttemptFacts) => attempt.attemptNumber);

/** What the latest attempt alone leaves to do, once its effect is known to be absent. */
const afterAttempt = ({ reason, state }: AttemptFacts): Diagnosis => {
  const { technical } = submissionFactOfAttempt(state, reason);
  if (technical === 'NOT_ATTEMPTED') {
    if (reason === NO_REQUEST_MADE_REASON) {
      return diagnosed(RECONCILIATION_CAPABILITY, 'REPAIR_PROVIDER_CONFIGURATION', reason);
    }
    // the guard of the call boundary is Communications' own; with no adapter composed no recovery evaluation helps
    return reason === 'NO_ADAPTER_CONFIGURED'
      ? diagnosed(RECONCILIATION_CAPABILITY, 'COMPOSE_MESSAGING_ADAPTER', reason)
      : diagnosed('COMMUNICATIONS', 'CURRENT_RECOVERY_ELIGIBILITY', reason);
  }
  if (technical === 'MESSAGE_INVALID') {
    return diagnosed('COMMUNICATIONS', 'SOURCE_OWNER_DECIDES', reason ?? technical);
  }
  return diagnosed(
    RECONCILIATION_CAPABILITY,
    'CURRENT_RECOVERY_ELIGIBILITY',
    state === 'REJECTED' ? (reason ?? technical) : 'NON_ACCEPTANCE_PROVEN',
  );
};

export const diagnosisOf = (
  facts: IntentTimelineFacts,
  summary: IntentHistorySummary,
  decisionReason: string | undefined,
): Diagnosis => {
  const bounce = bounceOf(facts, summary);
  // an unknown, contradicted or disputed fact is reconciled before anything else is considered
  if (isEffectUnresolved(facts) || summary.needsReconciliation) {
    return diagnosed(RECONCILIATION_CAPABILITY, UNRESOLVED_PERMITTED_NEXT_STEP, bounce);
  }
  if (attentionOf(summary.status, summary.needsReconciliation, summary.recovery) === 'NO_FAILURE') {
    return {};
  }
  if (facts.intent.status !== 'PENDING_HANDOFF') {
    return diagnosed(ownerOfReason(decisionReason), 'SOURCE_OWNER_DECIDES');
  }
  if (summary.stopReason !== undefined) {
    return stoppedBy(summary.stopReason, summary.status === 'SUPPRESSED');
  }
  if (summary.recovery !== undefined) {
    const { code, outcome, proven } = summary.recovery;
    return outcome === 'HALTED' ? diagnosed('COMMUNICATIONS', 'SOURCE_OWNER_DECIDES') : stoppedBy(code, proven);
  }
  if (summary.status === 'DELIVERY_DEFERRED') {
    return diagnosed(RECONCILIATION_CAPABILITY, UNRESOLVED_PERMITTED_NEXT_STEP, bounce);
  }
  if (summary.providerAccepted) {
    // accepted, then a permanent bounce or a drop: the acceptance stays and no retry of this message exists
    return diagnosed(RECONCILIATION_CAPABILITY, 'SOURCE_OWNER_DECIDES', bounce);
  }
  const latest = EffectArray.sort(facts.attempts, byAttemptNumber).at(-1);
  return latest === undefined
    ? diagnosed('CORE_DELIVERY', 'INSPECT_CORE_DELIVERY', HANDOFF_NOT_EVALUATED_REASON_CODE)
    : afterAttempt(latest);
};
