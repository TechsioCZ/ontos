import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import { Schema } from 'effect';

import { DeliveryAttemptIdSchema } from '../../shared/communication-intake.ts';
import { DocumentPinSchema } from '../domain/documents/document-pin.ts';
import { FailureClassSchema, ObservationKindSchema, AttemptStateSchema } from '../domain/history/vocabulary.ts';
import { stopReasonCodeOf } from '../domain/history/timeline.ts';
import type { IntentTimelineFacts } from '../domain/history/timeline.ts';

/**
 * The append-only facts of ONE intent as the scoped read routine `worker_read_intent` returns them, decoded with this owner's
 * own Schema (a stored document is never trusted as typed). They are exactly what the effect guard and the retry evaluation read:
 * attempts with the closed reason of their answer, provider observations by kind, conflicts with the time their resolution was
 * appended, handoff stops and recovery evaluations. No address, secret, link, markup or provider payload can be in it.
 */
const Instant = Schema.DateTimeUtcFromString;
const OptionalInstant = Schema.optionalKey(Instant);
const uuid = Schema.String.check(Schema.isUUID());
/** The identity of one provider observation, and of one conflict of provider evidence, each its own type. */
export const ObservationIdSchema = uuid.pipe(Schema.brand('ProviderObservationId'));
export const ObservationConflictIdSchema = uuid.pipe(Schema.brand('ProviderObservationConflictId'));

export const StoredIntentFactsSchema = Schema.Struct({
  attempts: Schema.Array(
    Schema.Struct({
      attemptId: DeliveryAttemptIdSchema,
      attemptNumber: Schema.Number,
      /** When the one call permit of the attempt was committed (#1656); absent while no call was ever allowed. */
      authorizedAt: OptionalInstant,
      /** The provider binding stored with the attempt before it could be called (#1656, #1641). */
      binding: Schema.optionalKey(ProviderBindingSchema),
      finishedAt: OptionalInstant,
      preparedAt: Instant,
      reason: Schema.optionalKey(Schema.String),
      state: AttemptStateSchema,
    }),
  ),
  conflicts: Schema.Array(
    Schema.Struct({
      attemptId: DeliveryAttemptIdSchema,
      conflictId: ObservationConflictIdSchema,
      kind: ObservationKindSchema,
      observationId: ObservationIdSchema,
      observedAt: Instant,
      recordedAt: Instant,
      recordedSeq: Schema.Number,
      resolvedAt: OptionalInstant,
    }),
  ),
  /** The document pins stored for the intent (#1409), by position; none for a message without documents. */
  documents: Schema.Array(DocumentPinSchema),
  observations: Schema.Array(
    Schema.Struct({
      attemptId: DeliveryAttemptIdSchema,
      basis: Schema.optionalKey(Schema.Literals(['PROVIDER_EVENT', 'RECONCILIATION'])),
      failureClass: Schema.optionalKey(FailureClassSchema),
      kind: ObservationKindSchema,
      observationId: ObservationIdSchema,
      observedAt: Instant,
      recordedAt: Instant,
      recordedSeq: Schema.Number,
    }),
  ),
  recoveries: Schema.Array(
    Schema.Struct({
      basisAttemptId: DeliveryAttemptIdSchema,
      code: Schema.String,
      evaluationSeq: Schema.Number,
      outcome: Schema.Literals(['HALTED', 'STOPPED']),
      proven: Schema.Boolean,
      recordedAt: Instant,
    }),
  ),
  stops: Schema.Array(
    Schema.Struct({
      evaluationSeq: Schema.Number,
      proven: Schema.Boolean,
      reasons: Schema.Array(Schema.Struct({ category: Schema.String, cause: Schema.String })),
      recordedAt: Instant,
    }),
  ),
});
export type StoredIntentFacts = typeof StoredIntentFactsSchema.Type;

/** A stop a proven fact caused, of the handoff or of a recovery, is final: the intent is never evaluated again. */
export const hasProvenStop = ({ recoveries, stops }: StoredIntentFacts): boolean =>
  stops.some(({ proven }) => proven) || recoveries.some(({ outcome, proven }) => outcome === 'STOPPED' && proven);

/** The facts the guard, the evaluator and the timeline read, in their own shape. */
export const timelineFactsOfStored = (
  facts: StoredIntentFacts,
): Pick<IntentTimelineFacts, 'attempts' | 'conflicts' | 'observations' | 'recoveries' | 'stops'> => ({
  attempts: facts.attempts.map((attempt) => ({
    attemptId: attempt.attemptId,
    attemptNumber: attempt.attemptNumber,
    finishedAt: attempt.finishedAt,
    preparedAt: attempt.preparedAt,
    reason: attempt.reason,
    state: attempt.state,
  })),
  conflicts: facts.conflicts.map(
    ({ attemptId, kind, observationId, observedAt, recordedAt, recordedSeq, resolvedAt }) => ({
      attemptId,
      kind,
      observationId,
      observedAt,
      recordedAt,
      recordedSeq,
      resolvedAt,
    }),
  ),
  observations: facts.observations.map(
    ({ attemptId, failureClass, kind, observationId, observedAt, recordedAt, recordedSeq }) => ({
      attemptId,
      failureClass,
      kind,
      observationId,
      observedAt,
      recordedAt,
      recordedSeq,
    }),
  ),
  recoveries: facts.recoveries,
  stops: facts.stops.map(({ evaluationSeq, proven, reasons, recordedAt }) => ({
    evaluationSeq,
    proven,
    reasonCodes: reasons.map(stopReasonCodeOf),
    recordedAt,
  })),
});
