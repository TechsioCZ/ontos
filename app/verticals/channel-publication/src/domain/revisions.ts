import { DateTime, Match, Predicate, Schema } from 'effect';

import {
  ActivationEpochSchema,
  ConfigurationVersionSchema,
  GenerationSequenceSchema,
  InvalidationSequenceSchema,
  PublicationRevisionIdSchema,
} from './identifiers.ts';
import { TargetIntentSchema, activeEpochOf } from './intent.ts';

/*
 * Attempts, revisions and the switch of the published revision (#1721). An attempt is a try to build; a revision is
 * the immutable, completed result of one; the published revision is the one the target's entry address serves now, and
 * a target may have none. These are four facts and no single "done" state stands for them. The checks below are the
 * conditions the database enforces on the pointer; the domain states them so the Actions, the worker and the tests
 * speak of the same rule.
 */

export const GenerationAttemptStateSchema = Schema.Literals([
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'SUPERSEDED',
  'UNKNOWN',
]);
type GenerationAttemptState = typeof GenerationAttemptStateSchema.Type;

const attemptTargets = (from: GenerationAttemptState): readonly GenerationAttemptState[] =>
  Match.value(from).pipe(
    Match.withReturnType<readonly GenerationAttemptState[]>(),
    Match.when('RUNNING', () => ['COMPLETED', 'FAILED', 'SUPERSEDED', 'UNKNOWN']),
    /** An unknown outcome is representable and is neither success nor failure; it is resolved before a repeat. */
    Match.when('UNKNOWN', () => ['COMPLETED', 'FAILED', 'SUPERSEDED']),
    Match.orElse(() => []),
  );

export const canTransitionAttempt = (from: GenerationAttemptState, to: GenerationAttemptState): boolean =>
  attemptTargets(from).includes(to);

export const CompletenessSchema = Schema.Literals(['COMPLETE', 'NOT_ESTABLISHED']);

/** Whether the target's recipient registration is exclusively held, or needs none because the output has no recipient. */
const RegistrationStandingSchema = Schema.Literals(['HELD', 'NOT_REQUIRED', 'NOT_HELD']);

const SwitchCandidateSchema = Schema.Struct({
  activationEpoch: ActivationEpochSchema,
  /** The stored artifacts are the complete bytes they declare: a primary artifact and every declared chunk. */
  artifactsComplete: Schema.Boolean,
  completed: Schema.Boolean,
  completeness: CompletenessSchema,
  configurationVersion: ConfigurationVersionSchema,
  /**
   * Whether the owners confirmed the target's whole Publication Context (`verifyContext`) when the attempt started and
   * the confirmation still held when it finished. A declared context never switches a pointer.
   */
  contextVerified: Schema.Boolean,
  generationSequence: GenerationSequenceSchema,
  invalidationSequenceSeen: InvalidationSequenceSchema,
  revisionId: PublicationRevisionIdSchema,
  validated: Schema.Boolean,
  validUntil: Schema.optionalKey(Schema.DateTimeUtc),
});

const SwitchTargetSchema = Schema.Struct({
  currentConfigurationVersion: ConfigurationVersionSchema,
  intent: TargetIntentSchema,
  invalidationSequence: InvalidationSequenceSchema,
  registration: RegistrationStandingSchema,
});

const PublishedPointerSchema = Schema.Struct({
  generationSequence: GenerationSequenceSchema,
  revisionId: PublicationRevisionIdSchema,
});

const SwitchInputSchema = Schema.Struct({
  candidate: SwitchCandidateSchema,
  /** The revision the caller saw as published when it decided to switch, if any. */
  expectedPrevious: Schema.optionalKey(PublicationRevisionIdSchema),
  now: Schema.DateTimeUtc,
  published: Schema.optionalKey(PublishedPointerSchema),
  target: SwitchTargetSchema,
});
export type SwitchInput = typeof SwitchInputSchema.Type;

/**
 * Every reason a switch is refused. The database states `ACTIVATION_EPOCH_CHANGED`, `ARTIFACTS_INCOMPLETE`,
 * `CONFIGURATION_SUPERSEDED`, `EVIDENCE_EXPIRED`, `INVALIDATED_AFTER_EVIDENCE`, `NOT_COMPLETED`,
 * `OLDER_THAN_PUBLISHED`, `PUBLISHED_REVISION_CHANGED`, `REGISTRATION_NOT_HELD` and `TARGET_NOT_ACTIVE` itself. Three
 * have no database counterpart because the database cannot be asked: `NOT_VALIDATED` and
 * `COMPLETENESS_NOT_ESTABLISHED` (a revision row exists only after both, which `publication_revision_guard` and its
 * completeness key enforce at insert) and `CONTEXT_NOT_VERIFIED` (the context is verified before an attempt starts and
 * the candidate's bound already covers its evidence). The Action that switches states them before it asks the database.
 */
const SwitchRefusalSchema = Schema.Literals([
  'ACTIVATION_EPOCH_CHANGED',
  'ARTIFACTS_INCOMPLETE',
  'COMPLETENESS_NOT_ESTABLISHED',
  'CONFIGURATION_SUPERSEDED',
  'CONTEXT_NOT_VERIFIED',
  'EVIDENCE_EXPIRED',
  'INVALIDATED_AFTER_EVIDENCE',
  'NOT_COMPLETED',
  'NOT_VALIDATED',
  'OLDER_THAN_PUBLISHED',
  'PUBLISHED_REVISION_CHANGED',
  'REGISTRATION_NOT_HELD',
  'TARGET_NOT_ACTIVE',
]);
type SwitchRefusal = typeof SwitchRefusalSchema.Type;

const SwitchDecisionSchema = Schema.Union([
  Schema.TaggedStruct('Switch', { ended: Schema.optionalKey(PublicationRevisionIdSchema) }),
  Schema.TaggedStruct('Refused', { reasons: Schema.NonEmptyArray(SwitchRefusalSchema) }),
]);
type SwitchDecision = typeof SwitchDecisionSchema.Type;

const expired = (validUntil: DateTime.Utc | undefined, now: DateTime.Utc): boolean =>
  validUntil !== undefined && DateTime.toEpochMillis(validUntil) <= DateTime.toEpochMillis(now);

/**
 * Whether a completed candidate may become the target's published revision. Every condition must hold in the same
 * atomic step: a candidate finished late, built for an older epoch or configuration, validated before a newer
 * invalidation, past its evidence's bound or older than what is published never wins. A published revision ended by
 * the switch is named so its end is recorded.
 */
export const decideSwitch = (input: SwitchInput): SwitchDecision => {
  const { candidate, expectedPrevious, now, published, target } = input;
  const activeEpoch = activeEpochOf(target.intent);
  const failures: readonly (readonly [boolean, SwitchRefusal])[] = [
    [activeEpoch === undefined, 'TARGET_NOT_ACTIVE'],
    [activeEpoch !== undefined && activeEpoch !== candidate.activationEpoch, 'ACTIVATION_EPOCH_CHANGED'],
    [!candidate.completed, 'NOT_COMPLETED'],
    [!candidate.validated, 'NOT_VALIDATED'],
    [!candidate.contextVerified, 'CONTEXT_NOT_VERIFIED'],
    [!candidate.artifactsComplete, 'ARTIFACTS_INCOMPLETE'],
    [candidate.completeness !== 'COMPLETE', 'COMPLETENESS_NOT_ESTABLISHED'],
    [candidate.configurationVersion !== target.currentConfigurationVersion, 'CONFIGURATION_SUPERSEDED'],
    [candidate.invalidationSequenceSeen < target.invalidationSequence, 'INVALIDATED_AFTER_EVIDENCE'],
    [expired(candidate.validUntil, now), 'EVIDENCE_EXPIRED'],
    [target.registration === 'NOT_HELD', 'REGISTRATION_NOT_HELD'],
    [published !== undefined && candidate.generationSequence <= published.generationSequence, 'OLDER_THAN_PUBLISHED'],
    [published?.revisionId !== expectedPrevious, 'PUBLISHED_REVISION_CHANGED'],
  ];
  const reasons = failures.flatMap(([failed, reason]) => (failed ? [reason] : []));
  const [first, ...rest] = reasons;
  if (first !== undefined) {
    return { _tag: 'Refused', reasons: [first, ...rest] };
  }
  return published === undefined ? { _tag: 'Switch' } : { _tag: 'Switch', ended: published.revisionId };
};

const ServingRefusalSchema = Schema.Literals([
  'EVIDENCE_EXPIRED',
  'INVALIDATED',
  'NOT_ACTIVE',
  'NOT_ISSUED',
  'WITHDRAWN',
]);
type ServingRefusal = typeof ServingRefusalSchema.Type;

const ServingInputSchema = Schema.Struct({
  intent: TargetIntentSchema,
  now: Schema.DateTimeUtc,
  published: Schema.optionalKey(
    Schema.Struct({
      activationEpoch: ActivationEpochSchema,
      invalidationSequenceSeen: InvalidationSequenceSchema,
      revisionId: PublicationRevisionIdSchema,
      validUntil: Schema.optionalKey(Schema.DateTimeUtc),
    }),
  ),
  /** The invalidation count of the target now. */
  invalidationSequence: InvalidationSequenceSchema,
});
export type ServingInput = typeof ServingInputSchema.Type;

const ServingDecisionSchema = Schema.Union([
  Schema.TaggedStruct('Serve', { revisionId: PublicationRevisionIdSchema }),
  Schema.TaggedStruct('DoNotServe', { reason: ServingRefusalSchema }),
]);
type ServingDecision = typeof ServingDecisionSchema.Type;

const refuse = (reason: ServingRefusal): ServingDecision => ({ _tag: 'DoNotServe', reason });

/**
 * Whether a published revision may be answered to a request now. It is decided from the database on every request and
 * from nothing the caller or a cache remembers: the target must be active in the epoch the revision was issued in, no
 * invalidation may be newer than the evidence and the evidence's bound must not have passed. A withdrawn target answers `WITHDRAWN` whatever it once issued.
 * An outage is not recorded here and is never a withdrawal.
 */
export const decideServing = (input: ServingInput): ServingDecision => {
  const { intent, invalidationSequence, now, published } = input;
  // A withdrawn target is known and gone; that is not the same as a document that is not issued yet.
  if (Predicate.isTagged(intent, 'Withdrawn')) {
    return refuse('WITHDRAWN');
  }
  if (published === undefined) {
    return { _tag: 'DoNotServe', reason: 'NOT_ISSUED' };
  }
  if (activeEpochOf(intent) !== published.activationEpoch) {
    return refuse('NOT_ACTIVE');
  }
  if (published.invalidationSequenceSeen < invalidationSequence) {
    return refuse('INVALIDATED');
  }
  if (expired(published.validUntil, now)) {
    return refuse('EVIDENCE_EXPIRED');
  }
  return { _tag: 'Serve', revisionId: published.revisionId };
};
