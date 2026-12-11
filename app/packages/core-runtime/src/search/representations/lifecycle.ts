import { Match, Schema } from 'effect';

import { representationCapability } from './capabilities.ts';
import { representationIdentityKey } from './contracts.ts';
import type { ExtractedText, RepresentationGeneration, RepresentationIdentity } from './contracts.ts';
import { representationUseBarrier, snapshotRepresentationIdentity, snapshotExtractedText } from './source.ts';
import type { RepresentationSourceState, RepresentationUnreadyReason, RepresentationUseObservation } from './source.ts';
import type { DeterministicExtractionOutcome } from './text-extraction.ts';

export const RepresentationAttemptLimitSchema = Schema.Int.check(
  Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 1 }),
).pipe(Schema.brand('RepresentationAttemptLimit'));
export type RepresentationAttemptLimit = typeof RepresentationAttemptLimitSchema.Type;

type ProcessingState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'processing'; readonly sourceFence: number }
  | { readonly content: ExtractedText; readonly kind: 'ready'; readonly sourceFence: number }
  | { readonly kind: 'unsupported'; readonly reason: string }
  | { readonly kind: 'failed'; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: 'invalidated'; readonly reason: string };

export interface RepresentationState {
  readonly attemptLimit: RepresentationAttemptLimit;
  readonly attempts: number;
  readonly identity: RepresentationIdentity;
  readonly processing: ProcessingState;
}

export interface RepresentationAttempt {
  readonly attemptNumber: number;
  readonly identityKey: string;
  readonly sourceFence: number;
}

export const createRepresentation = (
  identity: RepresentationIdentity,
  attemptLimit: RepresentationAttemptLimit,
): RepresentationState => {
  const capability = representationCapability(identity.format, identity.kind);
  return {
    attemptLimit,
    attempts: 0,
    identity: snapshotRepresentationIdentity(identity),
    processing:
      capability.kind === 'unavailable' ? { kind: 'unsupported', reason: capability.reason } : { kind: 'pending' },
  };
};

type BeginFailure =
  | RepresentationUnreadyReason
  | 'already_processing'
  | 'already_ready'
  | 'unsupported'
  | 'attempts_exhausted'
  | 'not_retryable'
  | 'invalidated';

export type BeginRepresentationAttempt =
  | { readonly attempt: RepresentationAttempt; readonly kind: 'started'; readonly state: RepresentationState }
  | { readonly kind: 'unready'; readonly reason: BeginFailure; readonly state: RepresentationState };

export const beginRepresentationAttempt = (
  state: RepresentationState,
  source: RepresentationSourceState,
  observation: RepresentationUseObservation,
): BeginRepresentationAttempt => {
  const barrier = representationUseBarrier(source, state.identity.scope, state.identity.source, observation);
  if (barrier !== undefined) {
    return { kind: 'unready', reason: barrier, state };
  }
  const processingBarrier = Match.value(state.processing).pipe(
    Match.discriminatorsExhaustive('kind')({
      failed: ({ retryable }): BeginFailure | null => (retryable ? null : 'not_retryable'),
      invalidated: (): BeginFailure => 'invalidated',
      pending: () => null,
      processing: (): BeginFailure => 'already_processing',
      ready: (): BeginFailure => 'already_ready',
      unsupported: (): BeginFailure => 'unsupported',
    }),
  );
  if (processingBarrier !== null) {
    return { kind: 'unready', reason: processingBarrier, state };
  }
  if (state.attempts >= state.attemptLimit) {
    return { kind: 'unready', reason: 'attempts_exhausted', state };
  }
  const attemptNumber = state.attempts + 1;
  return {
    attempt: { attemptNumber, identityKey: representationIdentityKey(state.identity), sourceFence: source.fence },
    kind: 'started',
    state: { ...state, attempts: attemptNumber, processing: { kind: 'processing', sourceFence: source.fence } },
  };
};

const matchesAttempt = (state: RepresentationState, attempt: RepresentationAttempt): boolean =>
  state.processing.kind === 'processing' &&
  state.processing.sourceFence === attempt.sourceFence &&
  state.attempts === attempt.attemptNumber &&
  representationIdentityKey(state.identity) === attempt.identityKey;

export type PublishRepresentation =
  | { readonly kind: 'published' | 'settled'; readonly state: RepresentationState }
  | {
      readonly kind: 'rejected';
      readonly reason: RepresentationUnreadyReason | 'stale_attempt' | 'source_fence_changed' | 'output_mismatch';
      readonly state: RepresentationState;
    };

/** Apply atomically against the latest source fence; stale results never carry content into a ready state. */
export const publishRepresentation = (
  state: RepresentationState,
  attempt: RepresentationAttempt,
  source: RepresentationSourceState,
  observation: RepresentationUseObservation,
  outcome: DeterministicExtractionOutcome,
): PublishRepresentation => {
  if (!matchesAttempt(state, attempt)) {
    return { kind: 'rejected', reason: 'stale_attempt', state };
  }
  const barrier = representationUseBarrier(source, state.identity.scope, state.identity.source, observation);
  const reason = barrier ?? (source.fence === attempt.sourceFence ? undefined : 'source_fence_changed');
  if (reason !== undefined) {
    return {
      kind: 'rejected',
      reason,
      state: { ...state, processing: { kind: 'invalidated', reason } },
    };
  }
  if (outcome.kind === 'extracted') {
    if (outcome.identityKey !== attempt.identityKey) {
      return { kind: 'rejected', reason: 'output_mismatch', state };
    }
    return {
      kind: 'published',
      state: {
        ...state,
        processing: {
          content: snapshotExtractedText(outcome.content),
          kind: 'ready',
          sourceFence: attempt.sourceFence,
        },
      },
    };
  }
  return {
    kind: 'settled',
    state: {
      ...state,
      processing: {
        kind: 'failed',
        reason: outcome.reason,
        retryable: outcome.kind === 'unready' || outcome.reason === 'byte_read_failed',
      },
    },
  };
};

/** A worker restart/lease expiry is explicit and bounded; beginning another attempt fences the previous result. */
export const abandonRepresentationAttempt = (
  state: RepresentationState,
  attempt: RepresentationAttempt,
): RepresentationState =>
  matchesAttempt(state, attempt)
    ? { ...state, processing: { kind: 'failed', reason: 'attempt_abandoned', retryable: true } }
    : state;

const sameGeneration = (left: RepresentationGeneration, right: RepresentationGeneration): boolean =>
  left.extractorId === right.extractorId &&
  left.extractorVersion === right.extractorVersion &&
  left.projectionGeneration === right.projectionGeneration;

export type RepresentationReadiness =
  | { readonly content: ExtractedText; readonly identity: RepresentationIdentity; readonly kind: 'ready' }
  | {
      readonly kind: 'unready';
      readonly reason:
        | RepresentationUnreadyReason
        | ProcessingState['kind']
        | 'source_fence_changed'
        | 'incompatible_generation';
    };

/** No content escapes on an unready answer; Current authority is required even for a previously ready derivative. */
export const readRepresentation = (
  state: RepresentationState,
  source: RepresentationSourceState,
  observation: RepresentationUseObservation,
  generation: RepresentationGeneration,
): RepresentationReadiness => {
  const barrier = representationUseBarrier(source, state.identity.scope, state.identity.source, observation);
  if (barrier !== undefined) {
    return { kind: 'unready', reason: barrier };
  }
  if (!sameGeneration(state.identity.generation, generation)) {
    return { kind: 'unready', reason: 'incompatible_generation' };
  }
  if (state.processing.kind !== 'ready') {
    return { kind: 'unready', reason: state.processing.kind };
  }
  if (state.processing.sourceFence !== source.fence) {
    return { kind: 'unready', reason: 'source_fence_changed' };
  }
  return { content: state.processing.content, identity: state.identity, kind: 'ready' };
};
