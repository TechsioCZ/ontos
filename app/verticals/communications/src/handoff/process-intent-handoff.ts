import { CommunicationRequestSchema } from '@app/communications-contracts/communication-request';
import { MessageHandoffResultSchema } from '@app/communications-contracts/message-handoff';
import type { CallRefusal, MessageHandoffResult } from '@app/communications-contracts/message-handoff';
import type { BoundSubmission, CallAuthorization } from '@app/communications-contracts/prepared-submission';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { OutboxWorkerDeferred } from '@app/core-runtime/outbox/worker';
import { Clock, Data, DateTime, Duration, Effect, Exit, Match, Option, Result, Schema } from 'effect';

import { CommunicationRequestIdSchema, MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import type { DeliveryAttemptIdSchema } from '../../shared/communication-intake.ts';
import { ineligibleStateReasonOf } from '../domain/catalog/decision.ts';
import type { MessageIntentIdentity, StaleSourceReason } from '../domain/catalog/decision.ts';
import type { TransactionalMessageType } from '../domain/catalog/message-type.ts';
import {
  AudienceSlotKeySchema,
  CommunicationResourceRefSchema,
  MessageTypeIdSchema,
  resourceRefKey,
} from '../domain/catalog/vocabulary.ts';
import { recoveryPolicyOf } from '../domain/catalog/message-type.ts';
import { templateContractOf } from '../domain/catalog/template-contract.ts';
import { DocumentPinSchema, samePin } from '../domain/documents/document-pin.ts';
import type { DocumentPin } from '../domain/documents/document-pin.ts';
import { formAllowedByPolicy } from '../domain/documents/document-policy.ts';
import { formOfReference } from '../domain/documents/document-reference.ts';
import type { DocumentReference } from '../domain/documents/document-reference.ts';
import { attemptMayHaveLeft, evidencesPresence, NO_REQUEST_MADE_REASON } from '../domain/history/delivery-result.ts';
import { stopReasonCodeOf } from '../domain/history/timeline.ts';
import { ProviderObservationInputSchema } from '../domain/history/provider-observation.ts';
import { containDefect, logDefect } from '../domain/handoff/defect-containment.ts';
import type { HandoffLogCode } from '../domain/handoff/defect-containment.ts';
import { attemptIdOf } from '../domain/intake/identity.ts';
import { templateScopeOf } from '../domain/intake/decide-request.ts';
import { decodeIntakeInput } from '../domain/intake/intake-input.ts';
import { MessageTypeCatalog } from '../domain/intake/message-type-catalog.ts';
import { SourceOccurrenceAuthority } from '../domain/intake/source-authority.ts';
import { SourceOccurrenceUnavailable } from '../domain/intake/source-authority-errors.ts';
import { ownerSuppliedNames, renderPinnedRevision } from '../domain/language/handoff-render.ts';
import { SelectedLanguageDecisionSchema } from '../domain/language/vocabulary.ts';
import { decideMessageHandoffs } from '../domain/privacy/handoff-decision.ts';
import { ProcessingScopeSchema } from '../domain/privacy/processing-scope.ts';
import { HandoffFact, MessageHandoffDecision, ProviderFact, SourceCurrentness } from '../domain/privacy/suppression.ts';
import type { SourceCurrentnessCase, SuppressionReason } from '../domain/privacy/suppression.ts';
import { OriginalRecipientBindingSchema } from '../domain/recipient/original-binding.ts';
import type { BoundEndpoint } from '../domain/recipient/original-binding.ts';
import { HandoffPinSchema } from '../domain/recipient/recheck-before-handoff.ts';
import { assessAttemptHistory, confirmContinuation } from '../domain/recovery/retry-eligibility.ts';
import type { Continuation, HistoryAssessment } from '../domain/recovery/retry-eligibility.ts';
import { isOwnerUnavailableStop, RETRY_REASON_CODE } from '../domain/recovery/vocabulary.ts';
import type { RecoveryHaltCode } from '../domain/recovery/vocabulary.ts';
import { ingestProviderObservation } from '../history/provider-observations.ts';
import { hasProvenStop, StoredIntentFactsSchema, timelineFactsOfStored } from '../history/stored-intent-facts.ts';
import {
  workerAuthorizeCallRoutine,
  workerBeginAttemptRoutine,
  workerBeginRetryAttemptRoutine,
  workerBindAttemptRoutine,
  workerCloseUnpermittedAttemptRoutine,
  workerFinishAttemptRoutine,
  workerPinDocumentRoutine,
  workerReadIntentRoutine,
  workerRecordRecoveryEvaluationRoutine,
  workerRecordStopRoutine,
} from '../persistence/communications-routines.ts';
import { providerStopOf, readHandoffGroup } from './audience-group.ts';
import type { HandoffGroup } from './audience-group.ts';
import { CallNotAuthorizedRetryDue } from './call-not-authorized-retry-due.ts';
import { discloseDocuments, documentStopOf } from './document-disclosure-step.ts';
import type { DocumentVerdict } from './document-disclosure-step.ts';
import { HandoffConfigurationUnavailable } from './handoff-configuration-unavailable.ts';
import { HandoffHistoryMoved } from './handoff-history-moved.ts';
import { storeUnavailable } from './handoff-errors.ts';
import type { HandoffStoreUnavailable } from './handoff-errors.ts';
import { withStepIdentity } from './request-identity-seam.ts';
import { PREPARE_MESSAGE_HANDOFF_LEASE_MS } from './handoff-lease.ts';
import { OwnerUnavailableRetryDue } from './owner-unavailable-retry-due.ts';
import { PreparedCallUnresolved } from './prepared-call-unresolved.ts';
import { PreparedWithoutCallPermit } from './prepared-without-call-permit.ts';
import { askRelease, bindPreparedSubmission, preparedLinksOf } from './prepare-submission.ts';
import type { AttemptContent, SubmissionPreparation } from './prepare-submission.ts';
import { withOwnerReading } from '../integrations/owner-reading.ts';
import { languagePolicyPortOverRoutines, readTemplatePortOverRoutines } from '../persistence/snapshot-ports.ts';
import { verifyLanguageForHandoff } from '../services/language-selection.service.ts';
import type { TemplateRevisionRecord } from '../services/template-revision-port.service.ts';
import { pinnedTemplateText } from '../services/template-revision-domain.service.ts';

/**
 * The pre-handoff step of ONE Message Intent (#1401), run by the owner's Outbox worker. Core delivers it at least
 * once, to several instances, after crashes, so the step is idempotent by construction and never claims exactly-once:
 *
 * 1. it reads the pinned intent the decision stored and nothing else about the message;
 * 2. it asks every Current gate again NOW (approved type, language and template pin, source validity, the ORIGINAL
 *    recipient and endpoint, Privacy for the exact stored scope); a retained ALLOWED is never an input;
 * 3. any stop is recorded with its reasons and nothing is handed off;
 * 4. otherwise the source owner releases the address and its own values for exactly the next attempt, the message is prepared
 *    from the pinned revision and the Messaging Adapter binds it (#1617). A release that is not exactly the bound one, or
 *    leaves the message incomplete, stops here, before any attempt;
 * 5. then the delivery attempt is recorded BEFORE the transport is asked to submit, with the provider binding, so a crash
 *    after the call leaves evidence that an effect may exist and no later processing resends blindly (I-09). A second worker
 *    that finds the attempt never calls out; an attempt without a provider answer stays unresolved until reconciliation. A
 *    transport that proves it submits nothing is recorded in the very transaction that began the attempt;
 * 6. a bound attempt is called only after one final Current reading (source, recipient, Privacy, documents) made after it was
 *    begun (#1608 F, #1598 R5), and only with its ONE call permit (#1656): a transaction of its own, committed right before
 *    the call, checks the pinned template and the language mode once more and the database checks the history, every proven
 *    stop and the window of this delivery. A refused call is recorded as not attempted and redelivered
 *    (`CallNotAuthorizedRetryDue`). The holder that fails or is shut down before it asked the transport records the same
 *    (`recordNeverCalled`);
 * 7. no delivery completes over a PREPARED attempt without evidence of a presence, with or without a permit: it is deferred
 *    until the window of the attempt passed. Then a bound attempt that holds no permit is closed as not attempted by the
 *    database, which alone can tell that no permit was ever written (#1658), and the delivery is redelivered; any other fails
 *    (`PreparedWithoutCallPermit`, `PreparedCallUnresolved`). One whose attempts changed while it was deciding is redelivered
 *    (`HandoffHistoryMoved`).
 *
 * RECOVERY (#1403). The same step is the only entry of Technical Retry, and every delivery of it is a fresh evaluation, so
 * nothing runs on a clock: Core redelivering the message (also its technical redrive, which is not a new send approval) or
 * a recorded reconciliation is what triggers one. A later attempt of the SAME intent follows only a PROVEN non-acceptance of
 * the earlier one (nothing submitted, a provider refusal, or a reconciled non-acceptance) and only when the approved recovery
 * rule of the type says so; the Current gates are asked again from scratch and the history guard has the last word. An
 * unknown or contradicted effect, and an acceptance, begin nothing. See `domain/recovery/retry-eligibility.ts`. An owner that
 * could not be asked is not a retry of an attempt: it records an unproven stop and, as `requireRedeliveryWhenRetryDue` says,
 * asks Core to deliver the same message again (`OwnerUnavailableRetryDue`). An attempt that a broken provider configuration
 * kept from being submitted is recorded and the delivery then fails too (`HandoffConfigurationUnavailable`, #1634), so a
 * repaired deployment continues the same intent by a redelivery or a redrive instead of having lost the message. Nothing
 * here ever reads a lost acknowledgement, a restart or an expired lease as proof that no request was made.
 */

/**
 * The typed, retryable failure that asks CORE to deliver the message again (#1403). It is raised only after an attempt that the
 * provider PROVABLY refused, when the approved recovery rule of the type allows another attempt. It is not an error of the
 * step: everything was recorded. Core's Outbox runtime answers any declared handler failure by returning the delivery to
 * `pending` after the descriptor's own backoff (or `dead` at its maximum, which only an operator moves on), and the redelivered
 * step is a fresh evaluation that asks every Current gate again. That is the ONLY automatic trigger of a Technical Retry of a
 * submission that left, and it uses the one retry configuration this owner has (the worker descriptor's `retryPolicy`): no
 * timer, queue or cadence is added.
 */
export class NonAcceptanceRetryDue extends Data.TaggedError('NonAcceptanceRetryDue')<{ readonly intentId: string }> {}

export { CallNotAuthorizedRetryDue } from './call-not-authorized-retry-due.ts';
export { HandoffConfigurationUnavailable } from './handoff-configuration-unavailable.ts';
export { HandoffHistoryMoved } from './handoff-history-moved.ts';
export { HandoffStoreUnavailable, storeUnavailable } from './handoff-errors.ts';
export { OwnerUnavailableRetryDue } from './owner-unavailable-retry-due.ts';
export { PreparedCallUnresolved } from './prepared-call-unresolved.ts';
export { PreparedWithoutCallPermit } from './prepared-without-call-permit.ts';

/**
 * A PREPARED attempt without evidence of a presence (#1656): before its window passes the delivery waits for exactly that,
 * without spending Core's retry budget; at or after it the delivery fails and ends `dead`, redrivable. Neither derives
 * anything about what was submitted, and neither calls anything.
 */
const requireUnansweredStaysVisible = <Failure>(windowEndsAtMs: number, afterWindow: Failure) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((now): Effect.Effect<never, Failure | OutboxWorkerDeferred> =>
      now < windowEndsAtMs
        ? Effect.fail(new OutboxWorkerDeferred({ wakeAtMs: windowEndsAtMs }))
        : Effect.fail(afterWindow),
    ),
  );

/**
 * Core redelivers the message exactly when the step ended with a retry that is due (`NonAcceptanceRetryDue`), with a broken
 * provider configuration (`HandoffConfigurationUnavailable`), with a call the boundary refused
 * (`CallNotAuthorizedRetryDue`), with an owner that could not be asked (`OwnerUnavailableRetryDue`), with a PREPARED attempt
 * without evidence of a presence (deferred, then `PreparedWithoutCallPermit` or `PreparedCallUnresolved`) or with attempts
 * that changed under it (`HandoffHistoryMoved`); every other end is final for this delivery.
 */
export const requireRedeliveryWhenRetryDue = (
  processing: HandoffProcessing,
): Effect.Effect<
  void,
  | CallNotAuthorizedRetryDue
  | HandoffConfigurationUnavailable
  | HandoffHistoryMoved
  | NonAcceptanceRetryDue
  | OutboxWorkerDeferred
  | OwnerUnavailableRetryDue
  | PreparedCallUnresolved
  | PreparedWithoutCallPermit
> => {
  const { intentId } = processing;
  if (processing.kind === 'PREPARED_WITHOUT_PERMIT') {
    return requireUnansweredStaysVisible(processing.windowEndsAtMs, new PreparedWithoutCallPermit({ intentId }));
  }
  if (processing.kind === 'PREPARED_CALL_UNRESOLVED') {
    return requireUnansweredStaysVisible(processing.windowEndsAtMs, new PreparedCallUnresolved({ intentId }));
  }
  if (processing.kind === 'HISTORY_MOVED') {
    return Effect.fail(new HandoffHistoryMoved({ intentId }));
  }
  if (processing.kind === 'HANDED_OFF') {
    return Match.value(processing.followUp).pipe(
      Match.when('CALL_DUE', () => Effect.fail(new CallNotAuthorizedRetryDue({ intentId }))),
      Match.when('CONFIGURATION_DUE', () => Effect.fail(new HandoffConfigurationUnavailable({ intentId }))),
      Match.when('RETRY_DUE', () => Effect.fail(new NonAcceptanceRetryDue({ intentId }))),
      Match.when('NONE', () => Effect.void),
      Match.exhaustive,
    );
  }
  return processing.kind === 'STOPPED' && isOwnerUnavailableStop(processing.reasons)
    ? Effect.fail(new OwnerUnavailableRetryDue({ intentId }))
    : Effect.void;
};

/** Why an intent stopped, in the vocabulary of the suppression lane plus the checks of this step. */
export interface StopReason {
  readonly category: string;
  readonly cause: string;
  readonly proven: boolean;
}

export const SkipReasonSchema = Schema.Literals([
  'ALREADY_FINISHED',
  'ALREADY_STOPPED',
  'INTENT_MISSING',
  'NOT_PENDING',
  'RECONCILIATION_REQUIRED',
]);
export type SkipReason = typeof SkipReasonSchema.Type;

/**
 * What follows a recorded answer of the transport, decided from the same history and approved rule the next evaluation uses:
 * - CALL_DUE: the call boundary refused the call before any request, so everything is evaluated again (#1656);
 * - NONE: nothing more is automatic (accepted, unknown effect, no rule, limit reached, permanent refusal, an invalid message,
 *   no adapter in the deployment);
 * - CONFIGURATION_DUE: a broken provider configuration made no request possible, so the delivery must stay with Core until
 *   the configuration is repaired;
 * - RETRY_DUE: the provider PROVABLY did not accept and the type's approved recovery rule allows another attempt, so the
 *   worker asks Core to deliver the message again under its own retry policy (see `prepare-message-handoff.worker.ts`).
 */
export const HandoffFollowUpSchema = Schema.Literals(['CALL_DUE', 'CONFIGURATION_DUE', 'NONE', 'RETRY_DUE']);
export type HandoffFollowUp = typeof HandoffFollowUpSchema.Type;

/**
 * How a provider answer that arrived AFTER its attempt was already closed (a reconciliation closed it as an unanswered
 * INDETERMINATE) was kept: an ACCEPTED answer is appended as an acceptance observation (so the history says accepted/contradictory
 * and nothing is ever sent again), any other answer adds no proof the closed attempt does not already carry.
 */
export const LateAnswerRecordSchema = Schema.Literals(['ACCEPTANCE_OBSERVED', 'NOT_RECORDED', 'NO_NEW_PROOF']);
export type LateAnswerRecord = typeof LateAnswerRecordSchema.Type;

export type HandoffProcessing =
  | {
      readonly evidence: MessageHandoffResult;
      readonly followUp: HandoffFollowUp;
      readonly intentId: string;
      readonly kind: 'HANDED_OFF';
    }
  /** The provider answered AFTER its attempt was closed by reconciliation: never swallowed, and never a reason to send again. */
  | {
      readonly evidence: MessageHandoffResult;
      readonly intentId: string;
      readonly kind: 'LATE_ANSWER';
      readonly recorded: LateAnswerRecord;
    }
  /**
   * A PREPARED attempt without evidence of a presence, with or without a call permit, and when its window ends (#1656). It
   * replaces whatever else the delivery would have completed with.
   */
  | {
      readonly intentId: string;
      readonly kind: 'PREPARED_CALL_UNRESOLVED' | 'PREPARED_WITHOUT_PERMIT';
      readonly windowEndsAtMs: number;
    }
  /** The attempts changed while this delivery was deciding to complete, and now ask for more (#1656). */
  | { readonly intentId: string; readonly kind: 'HISTORY_MOVED' }
  /** Proven non-acceptance, but automatic recovery was not performed for this closed reason; the source owner decides. */
  | { readonly code: RecoveryHaltCode; readonly intentId: string; readonly kind: 'HALTED' }
  /** The history allows another attempt, and this step was told to hand it over instead of asking any owner (#1632). */
  | {
      readonly intentId: string;
      readonly kind: 'CONTINUATION_DUE';
      readonly requestId: typeof CommunicationRequestIdSchema.Type;
    }
  | { readonly intentId: string; readonly kind: 'SKIPPED'; readonly reason: SkipReason }
  | { readonly intentId: string; readonly kind: 'STOPPED'; readonly reasons: readonly StopReason[] };

const skipped = (intentId: string, reason: SkipReason) =>
  ({ intentId, kind: 'SKIPPED', reason }) satisfies HandoffProcessing;
const own = (category: string, cause: string, proven: boolean): StopReason => ({ category, cause, proven });
const asStopReason = ({ category, cause, proven }: SuppressionReason): StopReason => ({ category, cause, proven });

const EndpointPinSchema = Schema.Struct({
  channel: Schema.String,
  contactRef: CommunicationResourceRefSchema,
  contactRevision: Schema.optionalKey(Schema.Number),
  mask: Schema.String,
});
const IntentDocumentSchema = Schema.Struct({
  ...StoredIntentFactsSchema.fields,
  intent: Schema.Struct({
    endpointPin: Schema.optionalKey(EndpointPinSchema),
    handoffPin: HandoffPinSchema,
    intentId: MessageIntentIdSchema,
    languageDecision: Schema.optionalKey(Schema.Unknown),
    originalBinding: Schema.Unknown,
    processingScope: Schema.optionalKey(Schema.Unknown),
    purpose: Schema.String,
    recipientRole: Schema.String,
    slotKey: AudienceSlotKeySchema,
    status: Schema.Literals(['NOT_SENT', 'PENDING_HANDOFF', 'SUPPRESSED']),
    typeId: MessageTypeIdSchema,
    typeRevision: Schema.Number,
  }),
  request: Schema.Struct({ payload: Schema.Unknown, requestId: CommunicationRequestIdSchema }),
});
type IntentDocument = typeof IntentDocumentSchema.Type;

/** The stored pins decoded together: one defect of the stored document is one reason, never four partial ones. */
const StoredPinsSchema = Schema.Struct({
  binding: OriginalRecipientBindingSchema,
  language: SelectedLanguageDecisionSchema,
  request: CommunicationRequestSchema,
  scope: ProcessingScopeSchema,
});

const AttemptAnswerSchema = Schema.Struct({
  outcome: Schema.Literals([
    'BASIS_MISSING',
    'BEGUN',
    'CONFLICT_UNRESOLVED',
    'EXISTS',
    'MISSING',
    'NOT_PENDING',
    'STALE',
    'STOPPED',
  ]),
  state: Schema.optionalKey(Schema.String),
});
const StopAnswerSchema = Schema.Struct({ outcome: Schema.String });
const RecoveryAnswerSchema = Schema.Struct({ outcome: Schema.Literals(['FINAL', 'MISSING', 'RECORDED', 'UNCHANGED']) });
const PinAnswerSchema = Schema.Struct({
  outcome: Schema.Literals(['EXISTS', 'MISSING', 'PINNED']),
  pin: Schema.optionalKey(DocumentPinSchema),
});
const BindAnswerSchema = Schema.Struct({
  outcome: Schema.Literals(['BINDING_CONFLICT', 'BOUND', 'MISSING', 'NOT_PREPARED']),
});
const AuthorizeAnswerSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal('AUTHORIZED'), remainingMs: Schema.Number }),
  // `providerBlockRef`: the bound provider account evidenced a permanent bounce of the endpoint (AD-4 / T2-6)
  Schema.Struct({ outcome: Schema.Literal('BLOCKED'), providerBlockRef: Schema.optionalKey(Schema.String) }),
  Schema.Struct({
    outcome: Schema.Literals(['ALREADY_AUTHORIZED', 'MISSING', 'NOT_PREPARED', 'UNBOUND', 'WINDOW_CLOSED']),
  }),
]);
const FinishAnswerSchema = Schema.Struct({
  outcome: Schema.Literals(['CONFLICT', 'FINISHED', 'MISSING']),
  state: Schema.optionalKey(Schema.String),
});

const documentOf = <Result>(
  rows: readonly { readonly result: unknown }[],
  schema: Schema.Decoder<Result>,
  reason: string,
) =>
  Schema.decodeUnknownEffect(schema)(rows[0]?.result).pipe(Effect.mapError((cause) => storeUnavailable(reason, cause)));

/** The latest attempt of the intent, which a recovery evaluation is about. */
const latestAttemptOf = (document: IntentDocument) =>
  document.attempts.toSorted((left, right) => left.attemptNumber - right.attemptNumber).at(-1);

/**
 * Records a stop. An intent that has no attempt that may have left stops in the handoff stops, per evaluation (a proven one is
 * final, an unproven one is superseded by the next Current evaluation). An intent that already has such an attempt is stopped
 * as a RECOVERY evaluation about its latest attempt, with the same rules, and never as if nothing had been submitted.
 */
const stopIntent = Effect.fn('Communications.recordHandoffStop')(function* recordStop(
  invoker: ScopedRoutineInvoker,
  document: IntentDocument,
  reasons: readonly StopReason[],
) {
  const { intentId } = document.intent;
  const stopped = { intentId, kind: 'STOPPED', reasons } satisfies HandoffProcessing;
  const latest = latestAttemptOf(document);
  // the SAME technical fact the timeline reads: an attempt that made no request at all (no adapter, or no usable configuration)
  // never let the message leave, so an intent with only such attempts is stopped like one with none, and a proven stop is final
  if (latest !== undefined && document.attempts.some(attemptMayHaveLeft)) {
    const rows = yield* invoker
      .invoke(workerRecordRecoveryEvaluationRoutine, [
        intentId,
        latest.attemptId,
        'STOPPED',
        reasons[0] === undefined ? 'GATE_UNANSWERED' : stopReasonCodeOf(reasons[0]),
        reasons.map((reason) => ({ ...reason })),
      ])
      .pipe(Effect.mapError((cause) => storeUnavailable('The recovery stop could not be recorded', cause)));
    const { outcome } = yield* documentOf(rows, RecoveryAnswerSchema, 'The recovery stop answer was unreadable');
    return outcome === 'MISSING' ? skipped(intentId, 'INTENT_MISSING') : stopped;
  }
  const rows = yield* invoker
    .invoke(workerRecordStopRoutine, [intentId, reasons.map((reason) => ({ ...reason }))])
    .pipe(Effect.mapError((cause) => storeUnavailable('The handoff stop could not be recorded', cause)));
  const { outcome } = yield* documentOf(rows, StopAnswerSchema, 'The handoff stop answer was unreadable');
  return outcome === 'ATTEMPT_EXISTS' ? skipped(intentId, 'RECONCILIATION_REQUIRED') : stopped;
});

/**
 * Records that automatic action did NOT continue an intent although nothing is known to have been accepted (no approved
 * recovery rule, or the owner's own limit reached): the closed reason is kept, nothing is handed off, and the source owner
 * decides. A halt proves nothing against the message and is evaluated again at the next delivery.
 */
const haltIntent = Effect.fn('Communications.recordRecoveryHalt')(function* recordHalt(
  invoker: ScopedRoutineInvoker,
  intentId: typeof MessageIntentIdSchema.Type,
  halt: { readonly attemptId: string; readonly code: RecoveryHaltCode },
) {
  const rows = yield* invoker
    .invoke(workerRecordRecoveryEvaluationRoutine, [intentId, halt.attemptId, 'HALTED', halt.code, []])
    .pipe(Effect.mapError((cause) => storeUnavailable('The recovery halt could not be recorded', cause)));
  const { outcome } = yield* documentOf(rows, RecoveryAnswerSchema, 'The recovery halt answer was unreadable');
  if (outcome === 'MISSING') {
    return skipped(intentId, 'INTENT_MISSING');
  }
  return outcome === 'FINAL'
    ? skipped(intentId, 'ALREADY_STOPPED')
    : ({ code: halt.code, intentId, kind: 'HALTED' } satisfies HandoffProcessing);
});

/** The source owner's own change (BR-08): stale only when the Current facts say the request is no longer justified. */
export const sourceCurrentnessOf = (
  type: {
    readonly currentness: { readonly requireLatestSourceRevision: boolean };
    readonly eligibleSourceStates: readonly string[];
    readonly ineligibleSourceStates?:
      | readonly { readonly reason: StaleSourceReason; readonly state: string }[]
      | undefined;
  },
  revision: number,
  facts: { readonly latestRevision: number; readonly state: string },
  validUntil: Option.Option<DateTime.Utc>,
  now: DateTime.Utc,
): SourceCurrentnessCase => {
  // the source's own stated expiry (`occurrence.validUntil`): a request past it is no longer justified, whatever the owner answers
  if (Option.exists(validUntil, (until) => DateTime.isLessThanOrEqualTo(until, now))) {
    return SourceCurrentness.Stale({ reason: 'SOURCE_NO_LONGER_VALID' });
  }
  if (type.currentness.requireLatestSourceRevision && revision !== facts.latestRevision) {
    return SourceCurrentness.Stale({ reason: 'SOURCE_REVISION_NOT_CURRENT' });
  }
  return type.eligibleSourceStates.includes(facts.state)
    ? SourceCurrentness.Current()
    : SourceCurrentness.Stale({ reason: ineligibleStateReasonOf(type, facts.state) });
};

/**
 * Runs one program in ONE scoped transaction of the verified Tenant. The step uses it twice, never around the handoff
 * call: the attempt must be COMMITTED before the call, or a crash after it would roll the evidence back with it.
 */
export type ScopedRunner = <Value, Requirements>(
  program: (invoker: ScopedRoutineInvoker) => Effect.Effect<Value, HandoffStoreUnavailable, Requirements>,
) => Effect.Effect<Value, HandoffStoreUnavailable, Requirements>;

interface StepInput {
  /**
   * The time the provider call of this delivery may take at most: the Core worker lease (`handoff-lease.ts`). Only a test of the
   * bound passes another value.
   */
  readonly callLeaseMs?: number | undefined;
  /**
   * Set by a delivery that may ask no owner (reconciliation): it records every stop and halt the history and the local gates
   * decide, and answers `CONTINUATION_DUE` where the next step would be an owner question.
   */
  readonly handOverContinuation?: boolean | undefined;
  readonly intentId: typeof MessageIntentIdSchema.Type;
  readonly tenantId: string;
}

/** What every gate allowed: the original endpoint as bound, without an address. */
interface Cleared {
  readonly decisionRequest: AttemptContent['decisionRequest'];
  /** The documents the source named, as references: the document step turns them into pins AFTER the gates (#1409). */
  readonly documentRefs: readonly DocumentReference[];
  readonly endpoint: BoundEndpoint;
}

type GateVerdict = { readonly cleared: Cleared } | { readonly reasons: readonly StopReason[] };

/** Stands for a value the source owner supplies while only the structure of the revision is checked. */
const OWNER_VALUE_STAND_IN = { kind: 'text', value: 'owner-supplied' } as const;

/** The structure of the pinned revision under the type's template contract, with stand-ins for what the owner supplies. */
const structureOf = (
  type: TransactionalMessageType,
  language: typeof SelectedLanguageDecisionSchema.Type,
  revision: TemplateRevisionRecord,
) => {
  const contract = templateContractOf(type);
  return renderPinnedRevision({
    contract,
    language: language.language,
    revision,
    values: Object.fromEntries(ownerSuppliedNames(contract, revision).map((name) => [name, OWNER_VALUE_STAND_IN])),
  });
};

/**
 * The pinned revision rendered against the approved type's template contract (#1399): a missing required value, a value of
 * the wrong kind, a link outside the owner's policy, a secret slot in the subject or a required secret slot that never
 * reaches the message each stop the handoff with their own closed cause. The values the source owner supplies are only
 * asked for with the release (#1631), so a stand-in takes their place here. Nothing is sent and nothing is stored; the
 * checked revision is what the preparation of the attempt renders.
 */
const renderGate = (
  type: TransactionalMessageType,
  language: typeof SelectedLanguageDecisionSchema.Type,
  revision: TemplateRevisionRecord,
) => {
  const rendered = structureOf(type, language, revision);
  return Result.isFailure(rendered)
    ? Result.fail(own('TEMPLATE_CONTENT', rendered.failure.code, true))
    : Result.succeed(revision);
};

/**
 * The pinned revision, or why it may not be used NOW, over one consistent snapshot read of the original request scope and
 * its Tenant-wide fallback: its identity, the digest of its content, its unsafe invalidation, and the Current language mode
 * with the Current Czech revision of that scope (#1398, #1399, #1631). It is asked before the owner calls and again after
 * them, and it never offers another revision or language.
 */
const languageGate = Effect.fn('Communications.languageGate')(function* checkLanguage(
  invoker: ScopedRoutineInvoker,
  language: typeof SelectedLanguageDecisionSchema.Type,
  request: typeof CommunicationRequestSchema.Type,
) {
  const requestScope = templateScopeOf(request);
  const templates = yield* readTemplatePortOverRoutines(
    invoker,
    { channel: language.pin.channel, messageType: language.pin.messageType, scope: requestScope },
    language.pin.revisionId,
  ).pipe(Effect.mapError((cause) => storeUnavailable('The approved template revisions could not be read', cause)));
  const policies = languagePolicyPortOverRoutines(invoker);
  return yield* verifyLanguageForHandoff(templates, policies, language, requestScope).pipe(
    Effect.flatMap((result) =>
      result.outcome === 'proceed'
        ? pinnedTemplateText(templates, language.pin).pipe(
            Effect.map(
              Option.match({
                onNone: () => Result.fail(own('TEMPLATE_PIN', 'pinned_template_revision_unavailable', true)),
                onSome: (revision) => Result.succeed(revision),
              }),
            ),
          )
        : Effect.succeed(
            Result.fail(own('LANGUAGE_GATE', result.reason, result.reason !== 'language_policy_unreadable')),
          ),
    ),
    Effect.catchTags({
      TemplatePinBlocked: (blocked) => Effect.succeed(Result.fail(own('TEMPLATE_PIN', blocked.code, true))),
      TemplateStoreUnavailable: (cause) =>
        Effect.fail(storeUnavailable('The template revisions could not be verified', cause)),
    }),
  );
});

/** What the local gates decoded: the stored pins every owner gate is asked about. */
interface OpenPins {
  readonly binding: typeof OriginalRecipientBindingSchema.Type;
  readonly language: typeof SelectedLanguageDecisionSchema.Type;
  readonly request: typeof CommunicationRequestSchema.Type;
  /** The pinned revision the local gates loaded and checked. */
  readonly revision: TemplateRevisionRecord;
  readonly scope: typeof ProcessingScopeSchema.Type;
  readonly type: TransactionalMessageType;
}

type LocalGate = { readonly open: OpenPins } | { readonly reasons: readonly StopReason[] };

const retiredTypeCause = (type: TransactionalMessageType) => {
  if (type.status !== 'ACTIVE') {
    return type.status === 'DEACTIVATED' ? 'TYPE_DEACTIVATED' : 'TYPE_STALE';
  }
  return type.onboarding === 'ACTIVE' ? undefined : 'SOURCE_ONBOARDING_INACTIVE';
};

/**
 * The gates that only read this owner's own store, in cheap-and-local-first order: the approved type, the stored pins and
 * the language and template pin. They run INSIDE the first scoped transaction, which is therefore short.
 */
const localGates = Effect.fn('Communications.localGates')(function* gates(
  invoker: ScopedRoutineInvoker,
  document: IntentDocument,
) {
  const { intent } = document;
  const type = (yield* MessageTypeCatalog).byTypeId(intent.typeId);
  if (Option.isNone(type)) {
    return { reasons: [own('TYPE_UNAVAILABLE', 'TYPE_NOT_APPROVED', true)] } satisfies LocalGate;
  }
  // a retired purpose (#1403): the approved type was deactivated, went stale or lost its source onboarding since the decision
  const retired = retiredTypeCause(type.value);
  if (retired !== undefined) {
    return { reasons: [own('TYPE_UNAVAILABLE', retired, true)] } satisfies LocalGate;
  }
  const pins = yield* Schema.decodeUnknownEffect(StoredPinsSchema)({
    binding: intent.originalBinding,
    language: intent.languageDecision,
    request: document.request.payload,
    scope: intent.processingScope,
  }).pipe(Effect.option);
  if (Option.isNone(pins)) {
    return { reasons: [own('PIN_UNREADABLE', 'STORED_PIN_INVALID', true)] } satisfies LocalGate;
  }
  const pinned = yield* languageGate(invoker, pins.value.language, pins.value.request);
  const revision = Result.isFailure(pinned) ? pinned : renderGate(type.value, pins.value.language, pinned.success);
  return Result.isFailure(revision)
    ? ({ reasons: [revision.failure] } satisfies LocalGate)
    : ({ open: { ...pins.value, revision: revision.success, type: type.value } } satisfies LocalGate);
});

/**
 * What an occurrence the source owner did not state stops with. An owner that answered it holds no such occurrence is a
 * proven fact against the message: asking again cannot change it, so the intent stops for good instead of being redelivered
 * until its delivery is dead (#1632). An owner that could not be asked proves nothing and is asked again.
 */
const sourceUnreadStop = ({ reason }: SourceOccurrenceUnavailable): StopReason =>
  reason === 'OCCURRENCE_UNKNOWN'
    ? own('SOURCE_OCCURRENCE_UNKNOWN', reason, true)
    : own('SOURCE_AUTHORITY_UNAVAILABLE', reason, false);

/**
 * The gates that ask ANOTHER owner Now (source occurrence, original recipient and endpoint, Privacy for the stored scope).
 * They run OUTSIDE any transaction: an owner call can take as long as its timeout, and no database connection of this
 * owner may wait for it. Nothing here is transactional: what must be (a second caller, a stop, an attempt) is decided
 * again by the routines of the next scoped transaction.
 */
const askOwners = Effect.fn('Communications.ownerGates')(function* gates(
  document: IntentDocument,
  pins: OpenPins,
  group: HandoffGroup,
) {
  const { intent } = document;
  const { binding, request, scope, type } = pins;
  const input = yield* decodeIntakeInput(request);
  const authority = yield* SourceOccurrenceAuthority;
  const facts = yield* Effect.suspend(() => authority.read(input.decisionRequest)).pipe(
    containDefect('SOURCE_OWNER_DEFECT', () => new SourceOccurrenceUnavailable({ reason: 'OWNER_UNAVAILABLE' })),
    Effect.result,
  );
  if (Result.isFailure(facts)) {
    return { reasons: [sourceUnreadStop(facts.failure)] } satisfies GateVerdict;
  }
  const identity: MessageIntentIdentity = {
    occurrenceId: input.decisionRequest.occurrence.occurrenceId,
    recipient: binding.recipientRef,
    revision: input.decisionRequest.occurrence.revision,
    slotKey: intent.slotKey,
    sourceModule: input.decisionRequest.source.moduleKey,
    tenantId: input.decisionRequest.tenantId,
    typeId: type.typeId,
  };
  const now = yield* DateTime.now;
  // The WHOLE approved audience is decided together (#1395 BR-07, #1396 BR-09): the worker's own message first, then the members
  // that are asked again with it. A member that can no longer proceed is not asked, but it keeps the group from completing.
  const members = group.siblings.flatMap((sibling) =>
    sibling.kind === 'MEMBER'
      ? [
          {
            binding: sibling.binding,
            handoff: sibling.handoff,
            identity: { ...identity, recipient: sibling.binding.recipientRef, slotKey: sibling.slotKey },
            pin: sibling.pin,
            // a provider block is a fact of one provider account (AD-4): it is applied once the message is bound to one
            provider: ProviderFact.Clear(),
            scope: sibling.scope,
          },
        ]
      : [],
  );
  const [decision] = yield* decideMessageHandoffs(
    {
      recipient: { bindings: input.bindings, request: input.decisionRequest, scope: input.scope, type },
      source: sourceCurrentnessOf(
        type,
        request.occurrence.revision,
        facts.success,
        Option.fromNullishOr(request.occurrence.validUntil),
        now,
      ),
      withheld: group.siblings.flatMap((sibling) => (sibling.kind === 'WITHHELD' ? [sibling.slotKey] : [])),
    },
    [
      {
        binding,
        // No attempt that may have left exists (checked before this), so the message is asked about, never "already handed off".
        handoff: HandoffFact.NotAttempted(),
        identity,
        pin: intent.handoffPin,
        // What the provider evidenced about the ORIGINAL endpoint (an earlier permanent bounce) is a fact of the provider account
        // that reported it (AD-4 / T2-6). Which account sends is known only once the message is bound: `beginAttempt` applies the
        // blocks of that account (`providerStopOf`) before any attempt exists, and the call permit checks them again.
        provider: ProviderFact.Clear(),
        scope,
      },
      ...members,
    ],
  );
  if (decision === undefined) {
    return { reasons: [own('GATE_UNANSWERED', 'NO_DECISION', false)] } satisfies GateVerdict;
  }
  return MessageHandoffDecision.$match(decision, {
    AlreadyHandedOff: (): GateVerdict => ({ reasons: [own('HANDOFF_INDETERMINATE', 'UNEXPECTED_HANDED_OFF', false)] }),
    Proceed: ({ endpoint }): GateVerdict => ({
      cleared: { decisionRequest: input.decisionRequest, documentRefs: input.documents, endpoint },
    }),
    ReconciliationRequired: (): GateVerdict => ({ reasons: [own('HANDOFF_INDETERMINATE', 'EFFECT_UNKNOWN', false)] }),
    Suppressed: ({ reasons }): GateVerdict => ({ reasons: reasons.map(asStopReason) }),
  });
});

/** The Current owner gates as ONE reading: whatever is asked in it is asked for this recipient, now. */
const ownerGates = (document: IntentDocument, pins: OpenPins, group: HandoffGroup) =>
  askOwners(document, pins, group).pipe(
    withOwnerReading({ original: pins.binding, recipientRef: pins.binding.recipientRef }),
  );

const finishState = (evidence: MessageHandoffResult) =>
  Match.value(evidence.outcome).pipe(
    Match.when({ kind: 'ACCEPTED' }, () => 'ACCEPTED' as const),
    Match.when({ kind: 'REJECTED' }, () => 'REJECTED' as const),
    Match.when({ kind: 'INDETERMINATE' }, () => 'INDETERMINATE' as const),
    // no adapter exists: provably nothing was submitted, which a real provider UNAVAILABLE never proves
    Match.when({ kind: 'NOT_ATTEMPTED' }, () => 'NOT_ATTEMPTED' as const),
    // the adapter proved the provider was never asked (the contract carries that proof; see `answersContract`)
    Match.when({ kind: 'MESSAGE_INVALID' }, () => 'MESSAGE_INVALID' as const),
    Match.orElse(() => 'UNAVAILABLE' as const),
  );

/**
 * Reads an answer as the published handoff contract does, or fails. A certain failure (`MESSAGE_INVALID`) is accepted only with
 * the proof the contract demands, and a field the contract does not name refuses the whole answer: an adapter object is never
 * kept, only what was decoded from it, so a raw provider field, an address or a body cannot ride along into the history
 * (#1636).
 */
const readAnswer = Schema.decodeUnknownEffect(MessageHandoffResultSchema, { onExcessProperty: 'error' });

const indeterminate = (
  { attemptId, intentId, tenantId }: CallAuthorization,
  reason: 'response_invalid' | 'timeout' | 'transport',
): MessageHandoffResult => ({ attemptId, intentId, outcome: { kind: 'INDETERMINATE', reason }, tenantId });

/** A provider status is an answer of a provider, so it contradicts the claim that none was asked. */
const contradictsItself = ({ outcome }: MessageHandoffResult) =>
  outcome.kind === 'UNAVAILABLE' && outcome.reason === NO_REQUEST_MADE_REASON && outcome.providerStatus !== undefined;

/**
 * The adapter's answer, only when it is a contract answer bound to exactly the attempt it was asked about, does not
 * contradict itself (a claim that no request was made lets the intent be sent again, so it is never taken against evidence)
 * and is what the caller `takes`. Anything else is an unreadable answer, never a guess, so it ends INDETERMINATE, and that
 * is said (#1636): one closed line with the identities of the attempt and nothing of the answer, or an adapter that answers
 * unreadably would turn every send into an unknown effect unnoticed.
 */
const takenAnswer = (
  call: CallAuthorization,
  answer: MessageHandoffResult,
  takes: (read: MessageHandoffResult) => boolean,
) =>
  // suspended, so that an answer that cannot even be read is an unreadable one and its text goes nowhere
  Effect.suspend(() => readAnswer(answer)).pipe(
    Effect.exit,
    Effect.flatMap((exit) =>
      exit.pipe(
        Exit.getSuccess,
        Option.filter(
          (read) =>
            read.tenantId === call.tenantId &&
            read.intentId === call.intentId &&
            read.attemptId === call.attemptId &&
            !contradictsItself(read) &&
            takes(read),
        ),
        Option.match({
          onNone: () =>
            Effect.logError('ANSWER_UNREADABLE').pipe(
              Effect.annotateLogs({ attemptId: call.attemptId, intentId: call.intentId }),
              Effect.as(indeterminate(call, 'response_invalid')),
            ),
          onSome: (read) => Effect.succeed(read),
        }),
      ),
    ),
  );

/** An acceptance by another provider than the one the message was bound to is no answer of this attempt. */
const answerOfBound = (
  call: CallAuthorization,
  { providerKey }: BoundSubmission['binding'],
  answer: MessageHandoffResult,
) => takenAnswer(call, answer, ({ outcome }) => outcome.kind !== 'ACCEPTED' || outcome.providerKey === providerKey);

/** The outcomes that mean no request was possible; only these may follow a binding (`NotSubmittedOutcome`). */
const provesNoRequest = ({ outcome }: MessageHandoffResult) =>
  Match.value(outcome).pipe(
    Match.when({ kind: 'MESSAGE_INVALID' }, () => true),
    Match.when({ kind: 'NOT_ATTEMPTED' }, ({ reason }) => reason === 'NO_ADAPTER_CONFIGURED'),
    Match.when({ kind: 'UNAVAILABLE' }, ({ reason }) => reason === NO_REQUEST_MADE_REASON),
    Match.orElse(() => false),
  );

/** What a binding that submits nothing is recorded as: its proven answer, otherwise an unreadable one. */
const notSubmittedAnswerFor = (call: CallAuthorization, answer: MessageHandoffResult) =>
  takenAnswer(call, answer, provesNoRequest);

/**
 * The handoff call. Whatever comes back, or does not, is data: a defect, an interruption, an answer bound to another
 * tenant, intent, attempt or provider, or the end of the time the call may take is INDETERMINATE, because the effect may
 * exist and must be reconciled, never repeated. A defect is caught before the span of the call ends and only its safe kind is
 * logged, because it may carry the message.
 *
 * The call is BOUNDED by `remainingMs`: what is left of the Core worker lease of this delivery, measured from before the
 * attempt was begun. It is interrupted when it passes, so an attempt prepared longer ago than the lease has no call that can
 * still answer, which is exactly what reconciliation relies on before it closes a PREPARED attempt (`handoff-lease.ts`).
 */
const callHandoff = Effect.fn('Communications.callHandoff')(function* call(
  { binding, submit }: BoundSubmission,
  authorization: CallAuthorization,
  remainingMs: number,
) {
  const exit = yield* Effect.suspend(() => submit(authorization)).pipe(
    Effect.flatMap((answer) => answerOfBound(authorization, binding, answer)),
    Effect.timeoutOrElse({
      duration: Duration.millis(Math.max(0, remainingMs)),
      orElse: () => Effect.succeed(indeterminate(authorization, 'timeout')),
    }),
    // a shutdown while the call is in flight records nothing, so this line is its only trace
    Effect.onInterrupt(() => Effect.logError('SUBMISSION_INTERRUPTED')),
    Effect.exit,
  );
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  yield* logDefect('SUBMISSION_DEFECT', exit.cause);
  return indeterminate(authorization, 'transport');
});

/** What the first phases decided: stop or skip, or "this caller owns the one attempt". */
type Prepared =
  | HandoffProcessing
  /** The attempt is committed and PREPARED: this caller, and only this caller, may ask the bound transport to submit. */
  | {
      readonly attemptId: typeof DeliveryAttemptIdSchema.Type;
      readonly authorization: CallAuthorization;
      /** The binding and the submit handle, in memory only. */
      readonly bound: BoundSubmission;
      /** What the message was prepared on: the final reading before the permit must still answer exactly this. */
      readonly checked: { readonly endpoint: BoundEndpoint; readonly pins: readonly DocumentPin[] };
      readonly kind: 'BOUND';
      /** The stored pin with the verified digest, which the call permit checks once more. */
      readonly pinned: typeof SelectedLanguageDecisionSchema.Type;
      /** The stored request, whose scope that check asks about. */
      readonly request: typeof CommunicationRequestSchema.Type;
    }
  /** The transport proved it submits nothing, and that answer is already committed with the attempt. */
  | {
      readonly attemptId: typeof DeliveryAttemptIdSchema.Type;
      readonly kind: 'NOT_SUBMITTED';
      readonly processing: HandoffProcessing;
    };

/** The reason a second caller does not own the attempt: an earlier caller stopped, or began, or finished it. */
const notBegunReason = (answer: typeof AttemptAnswerSchema.Type): SkipReason => {
  if (answer.outcome === 'STOPPED') {
    return 'ALREADY_STOPPED';
  }
  if (answer.outcome === 'MISSING') {
    return 'INTENT_MISSING';
  }
  if (answer.outcome === 'NOT_PENDING') {
    return 'NOT_PENDING';
  }
  if (answer.outcome === 'BASIS_MISSING' || answer.outcome === 'CONFLICT_UNRESOLVED') {
    // the history changed under this caller (an acceptance, or evidence that disagrees with itself): reconcile, never send
    return 'RECONCILIATION_REQUIRED';
  }
  // an attempt that may have left, or whose answer is unknown, is reconciled; only a final answer is "finished"
  return answer.state === 'ACCEPTED' ||
    answer.state === 'MESSAGE_INVALID' ||
    answer.state === 'REJECTED' ||
    answer.state === 'NOT_ATTEMPTED'
    ? 'ALREADY_FINISHED'
    : 'RECONCILIATION_REQUIRED';
};

/** An intent that is not pending, or whose stop is PROVEN, is never processed again: such a stop is final. */
const skipOfDocument = (document: IntentDocument): Option.Option<SkipReason> => {
  if (document.intent.status !== 'PENDING_HANDOFF') {
    return Option.some('NOT_PENDING');
  }
  return hasProvenStop(document) ? Option.some('ALREADY_STOPPED') : Option.none();
};

/** What the first read phase found: skip, stop, halt, or "every local gate is open, ask the other owners". */
type Loaded =
  | {
      readonly assessment: Extract<HistoryAssessment, { readonly kind: 'CONTINUE' | 'FIRST_ATTEMPT' }>;
      readonly document: IntentDocument;
      readonly group: HandoffGroup;
      readonly kind: 'OPEN';
      readonly pins: OpenPins;
    }
  | {
      readonly attemptId: string;
      readonly code: RecoveryHaltCode;
      readonly document: IntentDocument;
      readonly kind: 'HALT';
    }
  | { readonly document: IntentDocument; readonly kind: 'STOP'; readonly reasons: readonly StopReason[] }
  /** `document` is absent only when this Tenant has no such intent. */
  | { readonly document?: IntentDocument; readonly kind: 'SKIP'; readonly processing: HandoffProcessing };

/** The intent with every fact of its history, or none when this Tenant has no such intent. */
const readIntentDocument = Effect.fnUntraced(function* readDocument(
  invoker: ScopedRoutineInvoker,
  intentId: typeof MessageIntentIdSchema.Type,
) {
  const read = yield* invoker
    .invoke(workerReadIntentRoutine, [intentId])
    .pipe(Effect.mapError((cause) => storeUnavailable('The Message Intent could not be read', cause)));
  return read.length === 0
    ? Option.none<IntentDocument>()
    : Option.some(yield* documentOf(read, IntentDocumentSchema, 'The Message Intent document was unreadable'));
});

/** The CURRENT approved recovery rule of the type: a rule that is not approved, or a type that is gone, recovers nothing. */
const recoveryRuleOf = Effect.fnUntraced(function* currentRule(typeId: IntentDocument['intent']['typeId']) {
  const type = (yield* MessageTypeCatalog).byTypeId(typeId);
  return Option.match(type, { onNone: () => ({ kind: 'NONE' }) as const, onSome: recoveryPolicyOf });
});

/** What the history of the intent and that rule allow. */
const assessDocument = Effect.fnUntraced(function* assess(document: IntentDocument) {
  return assessAttemptHistory(timelineFactsOfStored(document), yield* recoveryRuleOf(document.intent.typeId));
});

/** The attempts in the order the read returns them, by attempt number. */
const attemptStatesOf = ({ attempts }: IntentDocument) =>
  attempts.map(({ attemptId, state }) => `${attemptId}:${state}`).join(' ');

const CloseUnpermittedAnswerSchema = Schema.Struct({
  outcome: Schema.Literals(['CLOSED', 'IN_FLIGHT', 'MISSING', 'NOT_PREPARED', 'PERMITTED', 'UNBOUND']),
});

/**
 * A bound PREPARED attempt that holds no call permit after its window closed is closed NOT_ATTEMPTED / CALL_NOT_AUTHORIZED
 * (#1656, #1658), decided by the database from the durable permit table and its own clock only, never from what this worker
 * knows or from the name PREPARED. The intent then continues as after any refused call. Any other answer changes nothing.
 */
const closeUnpermitted = Effect.fnUntraced(function* close(
  invoker: ScopedRoutineInvoker,
  {
    attemptId,
    intentId,
    leaseMs,
    tenantId,
  }: {
    readonly attemptId: string;
    readonly intentId: typeof MessageIntentIdSchema.Type;
    readonly leaseMs: number;
    readonly tenantId: string;
  },
) {
  const rows = yield* invoker
    .invoke(workerCloseUnpermittedAttemptRoutine, [intentId, attemptId, leaseMs])
    .pipe(Effect.mapError((cause) => storeUnavailable('The unpermitted attempt could not be closed', cause)));
  const { outcome } = yield* documentOf(
    rows,
    CloseUnpermittedAnswerSchema,
    'The unpermitted attempt answer was unreadable',
  );
  if (outcome !== 'CLOSED') {
    return Option.none<HandoffProcessing>();
  }
  const evidence = yield* Schema.decodeUnknownEffect(MessageHandoffResultSchema)({
    attemptId,
    intentId,
    outcome: { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED', refusal: 'WINDOW_CLOSED' },
    tenantId,
  }).pipe(Effect.mapError((cause) => storeUnavailable('The closed attempt was unreadable', cause)));
  yield* Effect.logWarning('CALL_REFUSED' satisfies HandoffLogCode).pipe(
    Effect.annotateLogs({ attemptId, refusal: 'WINDOW_CLOSED' }),
  );
  return Option.some({ evidence, followUp: 'CALL_DUE', intentId, kind: 'HANDED_OFF' } satisfies HandoffProcessing);
});

/**
 * Whether a delivery may complete with `processing`, decided over the history as it stands NOW (#1656), whatever the step
 * learned it from:
 * - a bound PREPARED attempt that never got its call permit is closed as not attempted once its window has closed on the
 *   database clock (`closeUnpermitted`): no permit can follow, so no provider was asked;
 * - any other PREPARED attempt without evidence of a presence never completes a delivery, with or without a call permit, also
 *   under a stop or a halt: its holder may still record that it never called, and nothing else would then continue the intent;
 * - a skip or a halt over attempts that changed since this step read them (`seen`), when the history now allows or records
 *   something more, is not the last word either.
 */
const settledOutcome = Effect.fn('Communications.settledOutcome')(function* settle(
  invoker: ScopedRoutineInvoker,
  processing: HandoffProcessing,
  {
    intentId,
    leaseMs,
    seen,
    tenantId,
  }: {
    readonly intentId: typeof MessageIntentIdSchema.Type;
    readonly leaseMs: number;
    readonly seen: IntentDocument | undefined;
    readonly tenantId: string;
  },
) {
  const found = yield* readIntentDocument(invoker, intentId);
  if (Option.isNone(found)) {
    return processing;
  }
  const current = found.value;
  const unanswered = current.attempts.find(
    ({ attemptId, state }) =>
      state === 'PREPARED' &&
      !current.observations.some(
        (observation) => observation.attemptId === attemptId && evidencesPresence(observation.kind),
      ),
  );
  if (unanswered !== undefined) {
    if (unanswered.authorizedAt === undefined) {
      const closed = yield* closeUnpermitted(invoker, { attemptId: unanswered.attemptId, intentId, leaseMs, tenantId });
      if (Option.isSome(closed)) {
        return closed.value;
      }
    }
    return {
      intentId,
      kind: unanswered.authorizedAt === undefined ? 'PREPARED_WITHOUT_PERMIT' : 'PREPARED_CALL_UNRESOLVED',
      windowEndsAtMs: DateTime.toEpochMillis(unanswered.preparedAt) + leaseMs,
    } satisfies HandoffProcessing;
  }
  // a stop is the verdict of the gates this step just asked; a skip or a halt only reads the attempts
  const moved =
    processing.kind !== 'STOPPED' &&
    seen !== undefined &&
    attemptStatesOf(seen) !== attemptStatesOf(current) &&
    Option.isNone(skipOfDocument(current)) &&
    (yield* assessDocument(current)).kind !== 'SKIP';
  return moved ? ({ intentId, kind: 'HISTORY_MOVED' } satisfies HandoffProcessing) : processing;
});

/**
 * Phase 1a (scoped, short, own store only): read the intent and every fact of its history, decide from the history and the
 * approved recovery rule whether any attempt may follow, then run the local gates. The history is assessed BEFORE any gate, so
 * no owner is asked about a message that cannot be sent whatever they answer.
 */
const loadAndGate = Effect.fn('Communications.loadAndGate')(function* load(
  input: StepInput,
  invoker: ScopedRoutineInvoker,
) {
  const { intentId } = input;
  const found = yield* readIntentDocument(invoker, intentId);
  if (Option.isNone(found)) {
    return { kind: 'SKIP', processing: skipped(intentId, 'INTENT_MISSING') } satisfies Loaded;
  }
  const document = found.value;
  const skip = skipOfDocument(document);
  if (Option.isSome(skip)) {
    return { document, kind: 'SKIP', processing: skipped(intentId, skip.value) } satisfies Loaded;
  }
  const assessment = yield* assessDocument(document);
  if (assessment.kind === 'SKIP') {
    return { document, kind: 'SKIP', processing: skipped(intentId, assessment.reason) } satisfies Loaded;
  }
  if (assessment.kind === 'HALT') {
    return { attemptId: assessment.attemptId, code: assessment.code, document, kind: 'HALT' } satisfies Loaded;
  }
  if (assessment.kind === 'STOP') {
    return { document, kind: 'STOP', reasons: assessment.reasons } satisfies Loaded;
  }
  const gate = yield* localGates(invoker, document);
  if ('reasons' in gate) {
    return { document, kind: 'STOP', reasons: gate.reasons } satisfies Loaded;
  }
  // still inside this one scoped transaction: the audience group and the provider fact of the original endpoint
  const group = yield* readHandoffGroup(invoker, intentId, gate.open.type, document.intent.slotKey);
  return { assessment, document, group, kind: 'OPEN', pins: gate.open } satisfies Loaded;
});

/**
 * Stores the pins of the documents the owner answered FIRST, and answers with the stored pins or the one fact that the stored
 * pin of a position is not the answer this evaluation had. The first writer wins (`worker_pin_document` always returns what is
 * stored): two evaluations that resolved different Assets at the same moment must not both go on, so an evaluation that finds
 * another pin than its own answer does NOT adopt it; it stops with `DOCUMENT_PIN_NOT_CURRENT` and the next evaluation (which
 * reads the stored pin as `existing`) decides again against it.
 */
const pinDocuments = Effect.fn('Communications.pinDocuments')(function* pin(
  invoker: ScopedRoutineInvoker,
  intentId: typeof MessageIntentIdSchema.Type,
  pins: readonly DocumentPin[],
) {
  const answers = yield* Effect.forEach(
    pins,
    (candidate) =>
      invoker
        .invoke(workerPinDocumentRoutine, [
          intentId,
          candidate.position,
          candidate.document.moduleId,
          candidate.document.resourceType,
          candidate.document.resourceId,
          candidate.classification,
          candidate.form,
          candidate.assetRef.moduleId,
          candidate.assetRef.resourceType,
          candidate.assetRef.resourceId,
          candidate.revision,
        ])
        .pipe(
          Effect.mapError((cause) => storeUnavailable('The document pin could not be recorded', cause)),
          Effect.flatMap((rows) => documentOf(rows, PinAnswerSchema, 'The document pin answer was unreadable')),
          Effect.flatMap(({ outcome, pin: stored }) =>
            outcome === 'MISSING' || stored === undefined
              ? storeUnavailable('The document pin could not be stored')
              : Effect.succeed({ candidate, stored }),
          ),
        ),
    { concurrency: 1 },
  );
  // the pin that is stored is the first writer's: an answer that differs from this evaluation's own is never adopted
  return answers.every(({ candidate, stored }) => samePin(stored, candidate))
    ? ({ kind: 'PINNED', pins: answers.map(({ stored }) => stored) } as const)
    : ({ kind: 'DIVERGED' } as const);
});

/**
 * An ACCEPTED answer as the one fact of the history that proves a presence: appended, never an edit of the closed attempt.
 * Any other answer adds nothing the closed attempt does not already say.
 */
const recordLateAnswer = Effect.fn('Communications.recordLateAnswer')(function* record(
  invoker: ScopedRoutineInvoker,
  evidence: MessageHandoffResult,
) {
  const { outcome } = evidence;
  if (outcome.kind !== 'ACCEPTED') {
    return 'NO_NEW_PROOF' as const satisfies LateAnswerRecord;
  }
  const observation = yield* Schema.decodeUnknownEffect(ProviderObservationInputSchema)({
    attemptId: evidence.attemptId,
    evidence: { basis: 'PROVIDER_EVENT', kind: 'ACCEPTANCE_PROVEN' },
    intentId: evidence.intentId,
    observationKey: `submission-answer.${evidence.attemptId}`,
    observedAt: DateTime.formatIso(yield* DateTime.now),
    providerKey: outcome.providerKey,
    providerRef: outcome.providerRef,
    tenantId: evidence.tenantId,
  }).pipe(Effect.option);
  if (Option.isNone(observation)) {
    return 'NOT_RECORDED';
  }
  const recorded = yield* ingestProviderObservation(invoker, observation.value);
  return recorded === 'RECORDED' || recorded === 'DUPLICATE' ? 'ACCEPTANCE_OBSERVED' : 'NOT_RECORDED';
});

/**
 * Phase 3 (scoped): commits what the provider answered. The answer of the finish routine is NEVER swallowed. When the attempt
 * is no longer PREPARED (a reconciliation closed it as an unanswered INDETERMINATE while the call was in flight, or after the
 * call outlived its lease) the provider's own answer is still the truth: an ACCEPTED answer is appended as an acceptance
 * observation in the same transaction, which makes the intent accepted (or contradictory) and so blocks every later send; no
 * answer ever begins an attempt. Any other late answer adds nothing the closed attempt does not already say (an unknown effect).
 */
const finishAttempt = Effect.fn('Communications.finishAttempt')(function* finish(
  invoker: ScopedRoutineInvoker,
  attemptId: typeof DeliveryAttemptIdSchema.Type,
  evidence: MessageHandoffResult,
  intentId: typeof MessageIntentIdSchema.Type,
) {
  const rows = yield* invoker
    .invoke(workerFinishAttemptRoutine, [attemptId, finishState(evidence), { ...evidence.outcome }])
    .pipe(Effect.mapError((cause) => storeUnavailable('The provider evidence could not be recorded', cause)));
  const { outcome } = yield* documentOf(rows, FinishAnswerSchema, 'The delivery attempt finish answer was unreadable');
  if (outcome === 'FINISHED') {
    return { evidence, followUp: 'NONE', intentId, kind: 'HANDED_OFF' } satisfies HandoffProcessing;
  }
  if (outcome === 'MISSING') {
    return yield* storeUnavailable('The delivery attempt to finish no longer exists');
  }
  return {
    evidence,
    intentId,
    kind: 'LATE_ANSWER',
    recorded: yield* recordLateAnswer(invoker, evidence),
  } satisfies HandoffProcessing;
});

/** The attempt whose call is being decided. */
type BoundAttempt = Extract<Prepared, { readonly kind: 'BOUND' }>;

/**
 * Whether `remainingMs` leaves the call the whole time its transport may take (#1605, #1656 GOLD F5). Less would end the call
 * as a timeout, an unknown effect that may never be resolved, where refusing it is a proven non-submission.
 */
const coversCall = ({ bound }: BoundAttempt, remainingMs: number) =>
  remainingMs > 0 && remainingMs >= bound.callTimeoutMs;

/** The call may be made until the deadline, or nothing is called and this is what the step ends with. */
type CallPermit =
  | { readonly deadlineMs: number; readonly kind: 'CALL' }
  | { readonly kind: 'END'; readonly processing: HandoffProcessing };

const endingWith = (processing: HandoffProcessing): CallPermit => ({ kind: 'END', processing });

/**
 * Closes an attempt this caller did not and will not call as NOT_ATTEMPTED / CALL_NOT_AUTHORIZED (#1656), keeping which check
 * refused it (T3-8): only the one holder of the bound handle calls it, so it knows no request was made. The delivery then fails
 * and everything is evaluated again.
 */
const refuseCall = Effect.fn('Communications.refuseCall')(function* refuse(
  invoker: ScopedRoutineInvoker,
  { attemptId, authorization }: BoundAttempt,
  { intentId, refusal }: { readonly intentId: typeof MessageIntentIdSchema.Type; readonly refusal: CallRefusal },
) {
  yield* Effect.logWarning('CALL_REFUSED' satisfies HandoffLogCode).pipe(Effect.annotateLogs({ attemptId, refusal }));
  const refused = {
    attemptId,
    intentId,
    outcome: { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED', refusal },
    tenantId: authorization.tenantId,
  } satisfies MessageHandoffResult;
  const finished = yield* finishAttempt(invoker, attemptId, refused, intentId);
  return finished.kind === 'HANDED_OFF'
    ? ({ ...finished, followUp: 'CALL_DUE' } satisfies HandoffProcessing)
    : finished;
});

/**
 * A permanent bounce reported through the bound provider account after the step read the endpoint's blocks (AD-4 / T2-6): the
 * permit refused it, so the attempt is closed as never called, and in the same transaction the message is stopped as
 * provider-suppressed, which the redelivered evaluation could not do before the account is bound again.
 */
const stopProviderBlocked = (
  invoker: ScopedRoutineInvoker,
  attempt: BoundAttempt,
  intentId: typeof MessageIntentIdSchema.Type,
) =>
  // the stop is recorded over the history WITH the refused attempt, which `worker_record_stop` reads as never called
  refuseCall(invoker, attempt, { intentId, refusal: 'BLOCKED' }).pipe(
    Effect.flatMap((refused) =>
      readIntentDocument(invoker, intentId).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.succeed<HandoffProcessing>(refused),
            onSome: (document) => stopIntent(invoker, document, [own('PROVIDER_SUPPRESSED', 'PROVIDER_BOUNCED', true)]),
          }),
        ),
      ),
    ),
  );

/**
 * Phase 2a (scoped, short): the last stoppable boundary. The pinned revision and the Current language mode are checked once
 * more, then the database decides over the history and the window of this delivery and, only if it allows the call, writes the
 * one permit. The call follows only after that transaction committed; a lost commit acknowledgement calls nothing and the
 * holder records so (`recordNeverCalled`).
 */
const authorizeCall = Effect.fn('Communications.authorizeCall')(function* authorize(
  invoker: ScopedRoutineInvoker,
  attempt: BoundAttempt,
  {
    intentId,
    leaseDeadlineMs,
    leaseMs,
  }: {
    readonly intentId: typeof MessageIntentIdSchema.Type;
    readonly leaseDeadlineMs: number;
    readonly leaseMs: number;
  },
) {
  const current = yield* languageGate(invoker, attempt.pinned, attempt.request);
  if (Result.isFailure(current)) {
    // not authorized: the redelivered evaluation records the real stop
    return endingWith(yield* refuseCall(invoker, attempt, { intentId, refusal: 'TEMPLATE_GATE' }));
  }
  // read before the permit is asked, so the time the database states is never counted from later than it measured it
  const askedAtMs = yield* Clock.currentTimeMillis;
  // a call that cannot get the time the transport bounds it by would only manufacture an unknown effect: no permit is taken
  if (!coversCall(attempt, leaseDeadlineMs - askedAtMs)) {
    return endingWith(yield* refuseCall(invoker, attempt, { intentId, refusal: 'NO_TIME_LEFT' }));
  }
  const rows = yield* invoker
    .invoke(workerAuthorizeCallRoutine, [intentId, attempt.attemptId, leaseMs])
    .pipe(Effect.mapError((cause) => storeUnavailable('The call could not be authorized', cause)));
  const answer = yield* documentOf(rows, AuthorizeAnswerSchema, 'The call authorization answer was unreadable');
  if (answer.outcome === 'AUTHORIZED') {
    return {
      deadlineMs: Math.min(leaseDeadlineMs, askedAtMs + answer.remainingMs),
      kind: 'CALL',
    } satisfies CallPermit;
  }
  if (answer.outcome === 'BLOCKED' && answer.providerBlockRef !== undefined) {
    return endingWith(yield* stopProviderBlocked(invoker, attempt, intentId));
  }
  if (answer.outcome === 'BLOCKED' || answer.outcome === 'WINDOW_CLOSED') {
    return endingWith(yield* refuseCall(invoker, attempt, { intentId, refusal: answer.outcome }));
  }
  if (answer.outcome === 'ALREADY_AUTHORIZED' || answer.outcome === 'NOT_PREPARED') {
    // another holder's permit or answer: nothing is touched and nothing is called
    return endingWith(skipped(intentId, 'RECONCILIATION_REQUIRED'));
  }
  return yield* storeUnavailable('The attempt to authorize is missing or unbound');
});

/** What the phases before the transaction established about the next attempt. */
interface AttemptPlan {
  readonly attemptNumber: number;
  readonly continuation: Extract<Continuation, { readonly kind: 'BEGIN_FIRST' | 'BEGIN_RETRY' }>;
  /** The provider blocks of the endpoint per provider account, applied to the account the message is bound to. */
  readonly group: HandoffGroup;
  readonly preparation: SubmissionPreparation;
  /** The documents whose first pin is stored together with the attempt. */
  readonly toPin: readonly DocumentPin[];
}

/**
 * Phase 1c (scoped, short): the pin and the language mode are verified again, because the owner calls took time, then the
 * release is checked and the message prepared and bound, then the stop or the next attempt of a message every gate cleared is
 * recorded; the routine re-checks everything transactional. Nothing here does I/O but the store.
 */
const beginAttempt = Effect.fn('Communications.beginAttempt')(function* begin(
  invoker: ScopedRoutineInvoker,
  document: IntentDocument,
  plan: AttemptPlan,
) {
  const { attemptNumber, continuation, preparation } = plan;
  const { attemptId, intentId, language, revision } = preparation.content;
  // held to the digest the release was asked for, also for a pin that was stored without one
  const pinned = { ...language, pin: { ...language.pin, contentDigest: revision.contentDigest } };
  const { request } = preparation.content;
  const current = yield* languageGate(invoker, pinned, request);
  if (Result.isFailure(current)) {
    return (yield* stopIntent(invoker, document, [current.failure])) satisfies Prepared;
  }
  // the content is fixed in the bound handle before anything is committed
  const prepared = yield* bindPreparedSubmission(preparation);
  if (Result.isFailure(prepared)) {
    return (yield* stopIntent(invoker, document, [prepared.failure])) satisfies Prepared;
  }
  const { authorization, bound } = prepared.success;
  // the provider account is known now: a permanent bounce reported through IT stops the message before any attempt or permit
  // exists; a block reported through another account is none (AD-4 / T2-6)
  const blocked = bound.kind === 'BOUND' ? providerStopOf(plan.group, bound.binding.providerKey) : Option.none();
  if (Option.isSome(blocked)) {
    return (yield* stopIntent(invoker, document, [asStopReason(blocked.value)])) satisfies Prepared;
  }
  // the pins are committed together with the attempt, BEFORE the provider is asked, so no handoff names an unpinned document
  const pinning = yield* pinDocuments(invoker, intentId, plan.toPin);
  if (pinning.kind === 'DIVERGED') {
    // another evaluation pinned another answer first: this one never goes on with its own, and never adopts the other
    return (yield* stopIntent(invoker, document, [documentStopOf('DOCUMENT_PIN_NOT_CURRENT')])) satisfies Prepared;
  }
  const rows = yield* (
    continuation.kind === 'BEGIN_FIRST'
      ? invoker.invoke(workerBeginAttemptRoutine, [intentId, attemptId, attemptNumber])
      : invoker.invoke(workerBeginRetryAttemptRoutine, [
          intentId,
          attemptId,
          attemptNumber,
          continuation.previousAttemptId,
          continuation.basis.kind,
          continuation.basis.kind === 'RECONCILED_NON_ACCEPTANCE' ? continuation.basis.observationId : null,
          RETRY_REASON_CODE[continuation.basis.kind],
        ])
  ).pipe(Effect.mapError((cause) => storeUnavailable('The delivery attempt could not be recorded', cause)));
  const begun = yield* documentOf(rows, AttemptAnswerSchema, 'The delivery attempt answer was unreadable');
  if (begun.outcome === 'STALE') {
    // another caller moved the attempts on between the read and this call: Core delivers again and the step re-reads
    return yield* storeUnavailable('The delivery attempt number was stale');
  }
  if (begun.outcome !== 'BEGUN') {
    return skipped(intentId, notBegunReason(begun)) satisfies Prepared;
  }
  if (bound.kind === 'BOUND') {
    // stored in the transaction that begins the attempt, so no attempt can be called whose provider is not recorded
    const written = yield* invoker
      .invoke(workerBindAttemptRoutine, [intentId, attemptId, { ...bound.binding }])
      .pipe(Effect.mapError((cause) => storeUnavailable('The provider binding could not be recorded', cause)));
    const { outcome } = yield* documentOf(written, BindAnswerSchema, 'The provider binding answer was unreadable');
    if (outcome !== 'BOUND') {
      return yield* storeUnavailable('The provider binding of the begun attempt was refused');
    }
    const checked = { endpoint: preparation.boundEndpoint, pins: preparation.pins };
    return { attemptId, authorization, bound, checked, kind: 'BOUND', pinned, request } satisfies Prepared;
  }
  // no request is possible: the attempt never stays PREPARED, which would read as an unknown effect
  return {
    attemptId,
    kind: 'NOT_SUBMITTED',
    processing: yield* finishAttempt(
      invoker,
      attemptId,
      yield* notSubmittedAnswerFor(authorization, bound.result),
      intentId,
    ),
  } satisfies Prepared;
});

/**
 * The body slot a document link of this message fills (#1666): the one the type's policy names, only when the pinned text
 * really leaves it for an owner in its body. Otherwise there is none, and a link is stopped instead of silently left out.
 */
const documentLinkSlotOf = ({ language, revision, type }: OpenPins) => {
  const slot = type.documents?.linkSlot;
  if (slot === undefined) {
    return slot;
  }
  const rendered = structureOf(type, language, revision);
  return Result.isSuccess(rendered) &&
    rendered.success.ownerSlots.includes(slot) &&
    !rendered.success.subject.includes(`{{${slot}}}`)
    ? slot
    : undefined;
};

/**
 * The document disclosure of the step (#1409): asked only when the request names documents, after the Current gates the step
 * has just cleared, and once more as the last question of the preparation, against what the first answers would pin
 * (`pinned`). The type's own `documents` policy decides; a type that has none stops a document the source named instead of
 * dropping it silently. The document owner is never asked for a message that names none, nor for an approved attachment, which
 * no transport carries. It reads no gate itself: the one final reading of the evaluation follows the first question and its
 * stop keeps the reason of whoever refused (#1667).
 */
const documentGate = Effect.fn('Communications.documentGate')(function* gate(
  pins: OpenPins,
  cleared: Cleared,
  {
    attemptId,
    intentId,
    pinned,
  }: Pick<AttemptContent, 'attemptId' | 'intentId'> & { readonly pinned: readonly DocumentPin[] },
) {
  if (cleared.documentRefs.length === 0) {
    return { existing: [], kind: 'CLEARED', toPin: [] } satisfies DocumentVerdict;
  }
  // the prepared transport input carries links only: an attachment the type approved could never be handed off, so it stops
  // as proven before the owner is asked, and an owner outage can never turn it into a redelivered unknown (T3-36)
  if (
    formAllowedByPolicy(pins.type.documents, 'ATTACHMENT') === 'ALLOWED' &&
    cleared.documentRefs.some((reference) => formOfReference(reference) === 'ATTACHMENT')
  ) {
    return {
      kind: 'STOPPED',
      reasons: [documentStopOf('DOCUMENT_ATTACHMENT_UNSUPPORTED')],
    } satisfies DocumentVerdict;
  }
  return yield* discloseDocuments({
    attemptId,
    documents: cleared.documentRefs,
    intentId,
    legalEntityId: pins.request.scope.legalEntityId,
    linkSlot: documentLinkSlotOf(pins),
    pinned,
    policy: pins.type.documents,
    recipient: { recipientRef: pins.binding.recipientRef, role: pins.binding.role },
    tenantId: pins.request.scope.tenantId,
    typeId: pins.type.typeId,
  });
});

/** Everything the transaction of the next attempt needs, once every owner has been asked. */
interface PlannedAttempt {
  readonly document: IntentDocument;
  readonly kind: 'PLANNED';
  readonly plan: AttemptPlan;
}

/** The owner asks and the release of ONE next attempt: its plan, or the stop that is recorded instead. */
const planAttempt = Effect.fnUntraced(function* decideAttempt(
  input: StepInput,
  scoped: ScopedRunner,
  loaded: Extract<Loaded, { readonly kind: 'OPEN' }>,
  { attemptId, attemptNumber }: Pick<AttemptContent, 'attemptId'> & { readonly attemptNumber: number },
) {
  const { assessment, document } = loaded;
  const verdict = yield* ownerGates(document, loaded.pins, loaded.group);
  const continuation = confirmContinuation(
    timelineFactsOfStored(document),
    assessment,
    'reasons' in verdict ? { kind: 'STOPPED', reasons: verdict.reasons } : { kind: 'CLEARED' },
  );
  if (continuation.kind === 'STOP') {
    return (yield* scoped((invoker) => stopIntent(invoker, document, continuation.reasons))) satisfies Prepared;
  }
  if (continuation.kind === 'SKIP' || 'reasons' in verdict) {
    return skipped(input.intentId, 'RECONCILIATION_REQUIRED') satisfies Prepared;
  }
  const stop = (reasons: readonly StopReason[]) => scoped((invoker) => stopIntent(invoker, document, reasons));
  // AFTER the recipient and Privacy gates cleared and BEFORE the handoff: a message that names no document never gets here
  const asked = { attemptId, intentId: input.intentId };
  const documents: DocumentVerdict = yield* documentGate(loaded.pins, verdict.cleared, {
    ...asked,
    pinned: document.documents,
  });
  if (documents.kind === 'STOPPED') {
    return (yield* stop(documents.reasons)) satisfies Prepared;
  }
  const links = yield* preparedLinksOf([...documents.existing, ...documents.toPin]);
  if (Option.isNone(links)) {
    return (yield* stop([documentStopOf('DOCUMENT_ATTACHMENT_UNSUPPORTED')])) satisfies Prepared;
  }
  const { binding, language, request, revision, type } = loaded.pins;
  const content = {
    attemptId,
    binding,
    decisionRequest: verdict.cleared.decisionRequest,
    intentId: input.intentId,
    language,
    request,
    revision,
    storedMask: document.intent.endpointPin?.mask,
    tenantId: input.tenantId,
    type,
  } satisfies AttemptContent;
  const release = yield* askRelease(content, verdict.cleared.endpoint);
  // the documents and the release took owner calls: one more reading is the Current one the message is prepared on
  const reading =
    verdict.cleared.documentRefs.length === 0 ? verdict : yield* ownerGates(document, loaded.pins, loaded.group);
  if ('reasons' in reading) {
    return (yield* stop(reading.reasons)) satisfies Prepared;
  }
  // The owner of every linked document is asked LAST: a right withdrawn, or an answer that moved, after its first one stops
  // the message here, before anything is bound or begun, and only the link of this answer travels (#1667).
  const confirmed: DocumentVerdict = yield* documentGate(loaded.pins, verdict.cleared, {
    ...asked,
    pinned: [...documents.existing, ...documents.toPin],
  });
  if (confirmed.kind === 'STOPPED') {
    return (yield* stop(confirmed.reasons)) satisfies Prepared;
  }
  const preparation = {
    boundEndpoint: reading.cleared.endpoint,
    content,
    documents: links.value,
    pins: [...documents.existing, ...documents.toPin],
    release,
    slotValues: confirmed.slotValues,
  } satisfies SubmissionPreparation;
  const plan = {
    attemptNumber,
    continuation,
    group: loaded.group,
    preparation,
    toPin: documents.toPin,
  } satisfies AttemptPlan;
  return { document, kind: 'PLANNED', plan } satisfies PlannedAttempt;
});

/**
 * Phase 1b: ask the other owners with no connection held (the gates, the documents when named, the protected release of the
 * next attempt, and one final reading and document question when documents were named), then record the stop or the halt, or
 * plan the next attempt. The continuation is evaluated AFTER the gates answered, but over the history the step read in phase
 * 1a (BEFORE the gates), so it is a read-side pre-check only. The authority over a reconciliation that lands in between is the `worker_begin_attempt` /
 * `worker_begin_retry_attempt` routines of the next scoped transaction, which re-check the history under the intent's lock.
 */
const planHandoff = Effect.fnUntraced(function* decide(input: StepInput, scoped: ScopedRunner, loaded: Loaded) {
  if (loaded.kind === 'SKIP') {
    return loaded.processing satisfies Prepared;
  }
  if (loaded.kind === 'HALT') {
    return (yield* scoped((invoker) =>
      haltIntent(invoker, input.intentId, { attemptId: loaded.attemptId, code: loaded.code }),
    )) satisfies Prepared;
  }
  if (loaded.kind === 'STOP') {
    return (yield* scoped((invoker) => stopIntent(invoker, loaded.document, loaded.reasons))) satisfies Prepared;
  }
  if (input.handOverContinuation === true) {
    const { requestId } = loaded.document.request;
    return { intentId: input.intentId, kind: 'CONTINUATION_DUE', requestId } satisfies Prepared;
  }
  // the next attempt number: 1, or the one after an attempt that provably did not leave (`continuation.basis` says why)
  const attemptNumber = (latestAttemptOf(loaded.document)?.attemptNumber ?? 0) + 1;
  const attemptId = yield* attemptIdOf(input.intentId, attemptNumber);
  // from here every line names the attempt being prepared (#1636)
  return yield* planAttempt(input, scoped, loaded, { attemptId, attemptNumber }).pipe(
    Effect.annotateLogs({ attemptId }),
  );
});

/** `Effect.uninterruptibleMask`'s own `restore`: applied to everything a shutdown may cut. */
type Interruptible = <Value, Failure, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) => Effect.Effect<Value, Failure, Requirements>;

/**
 * Phases 1b and 1c. In the transaction that begins the attempt only `beginAttempt` is `interruptible`, and a shutdown there
 * rolls it all back. The rest ignores a shutdown until it is through: the wait for a pooled connection (no deadline of its
 * own), BEGIN, the statements Core runs to open the Tenant scope (isolation check, composition fence lock, authority read,
 * scope settings, Tenant read), the COMMIT and the way from it to the caller. So those delay a shutdown; one that arrives
 * while the begin commits is delivered only once the caller watches the call, never between a committed attempt and that
 * watch.
 */
const prepareHandoff = Effect.fn('Communications.prepareHandoff')(function* decideAndBegin(
  input: StepInput,
  context: { readonly interruptible: Interruptible; readonly loaded: Loaded; readonly scoped: ScopedRunner },
) {
  const { interruptible, loaded, scoped } = context;
  const planned = yield* interruptible(planHandoff(input, scoped, loaded));
  if (planned.kind !== 'PLANNED') {
    return planned satisfies Prepared;
  }
  const { document, plan } = planned;
  return (yield* scoped((invoker) => interruptible(beginAttempt(invoker, document, plan))).pipe(
    Effect.annotateLogs({ attemptId: plan.preparation.content.attemptId }),
  )) satisfies Prepared;
});

/**
 * What the answer just recorded leaves to do. A broken configuration (no request was made) keeps the delivery and needs no
 * recovery rule, as the next evaluation continues an attempt that provably submitted nothing. Otherwise a retry is due only for
 * an answer that PROVES the provider did not accept the message while the approved recovery rule allows another attempt: the same
 * evaluation the next delivery makes, over the history as it now stands. Only a provider REFUSAL qualifies; a deployment without
 * an adapter, an unknown effect, an acceptance, a missing rule and a reached limit never do.
 */
const followUpOf = (
  document: IntentDocument,
  attempt: { readonly attemptId: string; readonly attemptNumber: number },
  evidence: MessageHandoffResult,
  policy: ReturnType<typeof recoveryPolicyOf> | { readonly kind: 'NONE' },
  now: DateTime.Utc,
): HandoffFollowUp => {
  const state = finishState(evidence);
  const reason = Match.value(evidence.outcome).pipe(
    Match.when({ kind: 'ACCEPTED' }, () => Option.none<string>()),
    Match.orElse(({ reason: answered }) => Option.some<string>(answered)),
    Option.getOrUndefined,
  );
  if (state === 'UNAVAILABLE' && reason === NO_REQUEST_MADE_REASON) {
    return 'CONFIGURATION_DUE';
  }
  if (state !== 'REJECTED' || !attemptMayHaveLeft({ reason, state })) {
    return 'NONE';
  }
  const facts = timelineFactsOfStored(document);
  const assessment = assessAttemptHistory(
    { ...facts, attempts: [...facts.attempts, { ...attempt, finishedAt: now, preparedAt: now, reason, state }] },
    policy,
  );
  return assessment.kind === 'CONTINUE' && assessment.basis.kind === 'PRIOR_REJECTED' ? 'RETRY_DUE' : 'NONE';
};

/** The one closed log line of an answer that was not kept: identities and the kind of the outcome, nothing of the answer. */
const logUnkeptAnswer = (code: HandoffLogCode, { attemptId, intentId, outcome }: MessageHandoffResult) =>
  Effect.logError(code).pipe(Effect.annotateLogs({ attemptId, intentId, outcome: outcome.kind }));

/**
 * The call and phase 3 of it. A failed or interrupted save is only logged and passed on: Core delivers the message again, the
 * PREPARED attempt is skipped and never called a second time, and the answer is recovered by the provider's own evidence or
 * stays unknown. It is not retried here and kept nowhere else.
 */
const submitAndRecord = (
  { attemptId, authorization, bound }: Extract<Prepared, { readonly kind: 'BOUND' }>,
  scoped: ScopedRunner,
  { intentId, remainingMs }: { readonly intentId: typeof MessageIntentIdSchema.Type; readonly remainingMs: number },
) =>
  // nothing may interrupt between the answer and the watch over its save, or the answer would be lost without a line
  Effect.uninterruptibleMask((restore) =>
    restore(callHandoff(bound, authorization, remainingMs)).pipe(
      Effect.flatMap((answer) =>
        restore(scoped((invoker) => finishAttempt(invoker, attemptId, answer, intentId))).pipe(
          // `onError`, not `tapCause`: an interrupted save (a shutdown) skips every recovery handler and must still be said
          Effect.onError(() => logUnkeptAnswer('RESULT_NOT_SAVED', answer)),
          Effect.tap((finished) =>
            finished.kind === 'LATE_ANSWER' && finished.recorded === 'NOT_RECORDED'
              ? logUnkeptAnswer('LATE_ANSWER_NOT_RECORDED', answer)
              : Effect.void,
          ),
        ),
      ),
    ),
  );

/** What the call of one delivery needs: when it must be over at the latest, and what the step read before the attempt. */
interface CallContext {
  readonly intentId: typeof MessageIntentIdSchema.Type;
  readonly leaseDeadlineMs: number;
  readonly leaseMs: number;
  readonly loaded: Loaded;
  readonly scoped: ScopedRunner;
}

/** What a recorded answer leaves to do, over the history the step read before the attempt. */
const withFollowUp = Effect.fnUntraced(function* decideFollowUp(
  loaded: Loaded,
  attemptId: typeof DeliveryAttemptIdSchema.Type,
  finished: HandoffProcessing,
) {
  if (finished.kind !== 'HANDED_OFF' || loaded.kind !== 'OPEN') {
    return finished;
  }
  const policy = yield* recoveryRuleOf(loaded.document.intent.typeId);
  const attemptNumber = (latestAttemptOf(loaded.document)?.attemptNumber ?? 0) + 1;
  return {
    ...finished,
    followUp: followUpOf(loaded.document, { attemptId, attemptNumber }, finished.evidence, policy, yield* DateTime.now),
  } satisfies HandoffProcessing;
});

/**
 * Best effort, in a transaction of its own, and only where `submit` was provably never invoked: the attempt this holder will
 * not call is recorded as not attempted, so the intent can continue. A failure here changes nothing: it is said in one
 * closed line and the attempt stays PREPARED, which no delivery completes over.
 *
 * WHY NOBODY ELSE CAN CALL IT (#1656). A callable handle of an attempt leaves `beginAttempt` only after
 * `worker_begin_attempt` / `worker_begin_retry_attempt` answered BEGUN in a transaction that COMMITTED. Only the statement
 * that inserted the row answers BEGUN; the attempt id is its primary key and a row is never deleted, so every other begin of
 * the same deterministic id answers without a handle that is ever used. The handle lives in this process only. A lost
 * acknowledgement of the BEGIN is different: this step cannot tell whether the row is its own, so nothing is recorded.
 */
const recordNeverCalled = (attempt: BoundAttempt, scoped: ScopedRunner, intentId: typeof MessageIntentIdSchema.Type) =>
  scoped((invoker) => refuseCall(invoker, attempt, { intentId, refusal: 'PERMIT_NOT_CONFIRMED' })).pipe(
    // the whole exit: whatever ends it must neither replace the failure of the delivery nor go unsaid
    Effect.exit,
    Effect.flatMap((exit) => (Exit.isSuccess(exit) ? Effect.void : logDefect('CALL_REFUSAL_NOT_SAVED', exit.cause))),
  );

const sameEndpoint = (left: BoundEndpoint, right: BoundEndpoint) =>
  left.channel === right.channel &&
  left.contactRevision === right.contactRevision &&
  left.mask === right.mask &&
  resourceRefKey(left.contactRef) === resourceRefKey(right.contactRef) &&
  (left.snapshotRef === undefined || right.snapshotRef === undefined
    ? left.snapshotRef === right.snapshotRef
    : resourceRefKey(left.snapshotRef) === resourceRefKey(right.snapshotRef));

/**
 * The final Current reading of the attempt (#1608 F, #1598 R5, #1667): the source, the original recipient and endpoint,
 * Privacy for the stored scope and the owner of every linked document, asked once more AFTER the attempt was begun and right
 * before the permit transaction, with no connection held. Whatever moved since the message was prepared (a right withdrawn, a
 * measure, another endpoint, another Asset) refuses the call: nothing was asked of the provider, and the redelivered
 * evaluation records the owner's own stop. It returns whether the call may still be permitted.
 */
const finalReading = Effect.fnUntraced(function* readFinal(
  { attemptId, checked }: BoundAttempt,
  loaded: Loaded,
  intentId: typeof MessageIntentIdSchema.Type,
) {
  if (loaded.kind !== 'OPEN') {
    return false;
  }
  const reading = yield* ownerGates(loaded.document, loaded.pins, loaded.group);
  if ('reasons' in reading || !sameEndpoint(reading.cleared.endpoint, checked.endpoint)) {
    return false;
  }
  if (reading.cleared.documentRefs.length === 0) {
    return checked.pins.length === 0;
  }
  const documents = yield* documentGate(loaded.pins, reading.cleared, { attemptId, intentId, pinned: checked.pins });
  return documents.kind === 'CLEARED' && documents.toPin.length === 0;
});

/** Phase 2a, then the call and phase 3 only with a permit and time left. A refused call keeps its own follow-up. */
const permitAndSubmit = Effect.fnUntraced(function* permitThenSubmit(attempt: BoundAttempt, context: CallContext) {
  const { intentId, loaded, scoped } = context;
  if (!(yield* finalReading(attempt, loaded, intentId))) {
    return yield* scoped((invoker) => refuseCall(invoker, attempt, { intentId, refusal: 'CURRENT_GATE' }));
  }
  const permit = yield* scoped((invoker) => authorizeCall(invoker, attempt, context));
  if (permit.kind === 'END') {
    return permit.processing;
  }
  // the permit transaction and its commit took time too: with less left than the call may take, nothing is called
  const remainingMs = permit.deadlineMs - (yield* Clock.currentTimeMillis);
  if (!coversCall(attempt, remainingMs)) {
    return yield* scoped((invoker) => refuseCall(invoker, attempt, { intentId, refusal: 'NO_TIME_LEFT' }));
  }
  const finished = yield* submitAndRecord(attempt, scoped, { intentId, remainingMs });
  return yield* withFollowUp(loaded, attempt.attemptId, finished);
});

/**
 * `permitAndSubmit`, watched: when it fails or is interrupted before `submit` was ever invoked, the holder records that it
 * made no request. Whether it was invoked is set by the handle itself, immediately before the transport is asked.
 */
const callBoundAttempt = (attempt: BoundAttempt, context: CallContext, interruptible: Interruptible) =>
  Effect.suspend(() => {
    let invoked = false;
    const watched: BoundAttempt = {
      ...attempt,
      bound: {
        ...attempt.bound,
        submit: (call) => {
          invoked = true;
          return attempt.bound.submit(call);
        },
      },
    };
    return interruptible(permitAndSubmit(watched, context)).pipe(
      Effect.onError(() => (invoked ? Effect.void : recordNeverCalled(attempt, context.scoped, context.intentId))),
      Effect.annotateLogs({ attemptId: attempt.attemptId }),
    );
  });

const prepareAndCall = Effect.fnUntraced(function* prepareThenCall(input: StepInput, context: CallContext) {
  const { loaded, scoped } = context;
  // nothing may interrupt between the commit of the begin and the watch over its call, or a shutdown would leave an attempt
  // this process knows it never called
  return yield* Effect.uninterruptibleMask((restore) =>
    prepareHandoff(input, { interruptible: restore, loaded, scoped }).pipe(
      Effect.flatMap((prepared) => {
        if (prepared.kind === 'BOUND') {
          return callBoundAttempt(prepared, context, restore);
        }
        return prepared.kind === 'NOT_SUBMITTED'
          ? restore(withFollowUp(loaded, prepared.attemptId, prepared.processing))
          : Effect.succeed(prepared);
      }),
    ),
  );
});

/** The outcomes that would end a delivery by themselves while they rest on attempts another holder may still change. */
const restsOnHistory = ({ kind }: HandoffProcessing) => kind === 'HALTED' || kind === 'SKIPPED' || kind === 'STOPPED';

/**
 * Short scoped transactions and one call that holds none: (1a) read the intent and run the local gates, then, with NO
 * connection held, (1b) ask the other owners, then (1c) prepare the message and record the stop or the attempt with its
 * binding, (2a) take the one call permit, (2b) call, (3) commit what the provider answered. The attempt and then the permit
 * are COMMITTED before the provider is asked. A second caller, a stop, evidence or an attempt that appeared between the
 * phases is decided again by the routines, so nothing relies on the phases being atomic. An end that is no answer of this
 * delivery's own call is looked at once more before it may complete the delivery (`settledOutcome`).
 */
const handOffIntent = Effect.fn('Communications.processIntentHandoff')(function* process(
  input: StepInput,
  scoped: ScopedRunner,
) {
  // The delivery has the Core worker lease and no more: the provider call is bounded by what is left of it, measured from
  // here, which is before the attempt row is stamped, and by what the permit left of it on the database clock. So a PREPARED
  // attempt older than the lease has no call that can still answer.
  const startedAt = yield* Clock.currentTimeMillis;
  const { intentId } = input;
  const leaseMs = input.callLeaseMs ?? PREPARE_MESSAGE_HANDOFF_LEASE_MS;
  const loaded = yield* scoped((invoker) => loadAndGate(input, invoker));
  const processing = yield* prepareAndCall(input, {
    intentId,
    leaseDeadlineMs: startedAt + leaseMs,
    leaseMs,
    loaded,
    scoped,
  });
  if (!restsOnHistory(processing)) {
    return processing;
  }
  return yield* scoped((invoker) =>
    settledOutcome(invoker, processing, { intentId, leaseMs, seen: loaded.document, tenantId: input.tenantId }),
  );
});

/** The pre-handoff step of one Message Intent; every line it logs names its Tenant and intent (#1636). */
export const processIntentHandoff = (input: StepInput, scoped: ScopedRunner) =>
  handOffIntent(input, scoped).pipe(withStepIdentity(input));
