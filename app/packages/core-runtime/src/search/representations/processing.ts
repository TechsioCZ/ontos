import { Clock, Duration, Effect, Exit, Option, Schema } from 'effect';

import { representationScopeKey, sameRepresentationSource } from './contracts.ts';
import type { RepresentationIdentity } from './contracts.ts';
import type { RepresentationAttempt, RepresentationAttemptLimit } from './lifecycle.ts';
import { representationUseBarrier, snapshotRepresentationIdentity } from './source.ts';
import type { RepresentationSourceState, RepresentationUseObservation } from './source.ts';
import type { RepresentationProcessingStore } from './store-live.ts';
import type { CoreSearchRepresentationStore, RepresentationStoreFailure } from './store.ts';
import {
  extractDeterministicText,
  RepresentationExtractionLimitsSchema,
  RepresentationHtmlTokenizer,
  textExtractionCapability,
} from './text-extraction.ts';
import type { GovernedRepresentationByteReader, RepresentationExtractionLimits } from './text-extraction.ts';

export interface ProcessRepresentationInput<Requirements = never> {
  readonly attemptLimit: RepresentationAttemptLimit;
  readonly identity: RepresentationIdentity;
  readonly limits: RepresentationExtractionLimits;
  /** Owner authority evaluated anew before byte access and before fenced publication. */
  readonly observe: () => Effect.Effect<RepresentationUseObservation, never, Requirements>;
  readonly reader: GovernedRepresentationByteReader<Requirements> | null;
  readonly store: RepresentationProcessingStore;
}

const strictLimits = Schema.decodeUnknownOption(RepresentationExtractionLimitsSchema, { onExcessProperty: 'error' });

interface AdmittedAttempt<Requirements> extends ProcessRepresentationInput<Requirements> {
  readonly admitted: RepresentationSourceState;
  readonly observation: RepresentationUseObservation;
}

const runAttempt = Effect.fn('Representations.runAttempt')(function* runAttempt<Requirements>(
  input: AdmittedAttempt<Requirements>,
  attempt: RepresentationAttempt,
) {
  const { admitted, identity, limits, observation, observe, reader, store } = input;
  const source = { basis: identity.source, scope: identity.scope };
  const abandon = store.abandon(identity, attempt);
  const deadline = (yield* Clock.monotonicTimeNanos) + BigInt(limits.maxElapsedMs) * 1_000_000n;
  const outcome = yield* extractDeterministicText({ identity, limits, observation, reader, source: admitted });
  const remaining = deadline - (yield* Clock.monotonicTimeNanos);
  const authorityUnready = 'authority_unready';
  const stalled = outcome.kind === 'failed' && outcome.reason === 'read_deadline';
  // An immediate fresh response can settle an already-failed byte deadline, never publish late text.
  const latest =
    remaining > 0n || stalled
      ? yield* observe().pipe(Effect.timeoutOption(remaining > 0n ? Duration.nanos(remaining) : Duration.zero))
      : Option.none();
  if (Option.isNone(latest)) {
    yield* abandon;
    return {
      kind: 'abandoned',
      reason: stalled ? outcome.reason : authorityUnready,
    } as const;
  }
  const fresh = latest.value;
  const verified = yield* store.observe(source, attempt.sourceFence, fresh);
  if (verified.source.fence !== attempt.sourceFence || verified.source.admission.kind !== 'current') {
    // Publication rejects the exact old token; extracted text never enters the rejection path.
    return yield* store.publish(identity, attempt, fresh, { kind: 'unready', reason: authorityUnready });
  }
  if (verified.kind !== 'updated') {
    yield* abandon;
    return { kind: 'abandoned', reason: verified.kind } as const;
  }
  if (outcome.kind === 'failed' && (outcome.reason === 'integrity_failed' || outcome.reason === 'source_mismatch')) {
    yield* abandon;
    return { kind: 'abandoned', reason: outcome.reason } as const;
  }
  if (outcome.kind === 'extracted' && (yield* Clock.monotonicTimeNanos) >= deadline) {
    yield* abandon;
    return { kind: 'abandoned', reason: authorityUnready } as const;
  }
  const result = yield* store.publish(identity, attempt, fresh, outcome);
  return result.kind === 'settled' && outcome.kind !== 'extracted'
    ? { kind: result.kind, reason: outcome.reason }
    : result;
});

type AttemptOutcome =
  | Effect.Success<ReturnType<typeof runAttempt>>
  | Extract<Effect.Success<ReturnType<CoreSearchRepresentationStore['begin']>>, { kind: 'unready' }>;

const beginAttempt = <Requirements>(input: AdmittedAttempt<Requirements>) =>
  Effect.uninterruptibleMask((restore) =>
    input.store
      .begin(input.identity, input.observation, input.admitted.fence)
      .pipe(
        Effect.flatMap((started): Effect.Effect<AttemptOutcome, RepresentationStoreFailure, Requirements> =>
          started.kind === 'started'
            ? restore(runAttempt(input, started.attempt)).pipe(
                Effect.onExit((exit) =>
                  Exit.isFailure(exit) ? input.store.abandon(input.identity, started.attempt) : Effect.void,
                ),
              )
            : Effect.succeed(started),
        ),
      ),
  );

/** A rebuild caller supplies a new projection generation; this step never resets a terminal identity. */
export const processRepresentation = Effect.fn('Representations.processRepresentation')(function* process<Requirements>(
  input: ProcessRepresentationInput<Requirements>,
) {
  const identity = snapshotRepresentationIdentity(input.identity);
  const { attemptLimit, observe, reader, store } = input;
  const limits = strictLimits(input.limits);
  if (Option.isNone(limits)) {
    return { kind: 'unready', reason: 'invalid_limits' } as const;
  }
  const source = { basis: identity.source, scope: identity.scope };
  const observed = yield* store
    .lookupSource(source)
    .pipe(Effect.flatMap((initial) => observe().pipe(Effect.map((observation) => ({ initial, observation })))));
  let { initial, observation } = observed;
  if (Option.isNone(initial)) {
    if (observation.kind !== 'eligible') {
      return { kind: 'unready', reason: 'authority_unready' } as const;
    }
    if (representationScopeKey(observation.scope) !== representationScopeKey(identity.scope)) {
      return { kind: 'unready', reason: 'scope_mismatch' } as const;
    }
    if (!sameRepresentationSource(observation.source, identity.source)) {
      return { kind: 'unready', reason: 'source_changed' } as const;
    }
    initial = yield* store.insertSource({ basis: observation.source, scope: observation.scope });
    if (Option.isNone(initial)) {
      initial = yield* store.lookupSource(source);
      if (Option.isNone(initial)) {
        return { kind: 'unready', reason: 'conflict' } as const;
      }
      observation = yield* observe();
    }
  }
  const transition = yield* store.observe(source, initial.value.fence, observation);
  if (transition.kind !== 'updated') {
    return { kind: 'unready', reason: transition.kind } as const;
  }
  const current = transition.source;
  if (current.admission.kind !== 'current') {
    return { kind: 'unready', reason: 'authority_unready' } as const;
  }
  const admitted = { ...current, admission: current.admission };
  const barrier = representationUseBarrier(admitted, identity.scope, identity.source, observation);
  if (barrier !== undefined) {
    return { kind: 'unready', reason: barrier } as const;
  }
  yield* store.ensureRepresentation(identity, attemptLimit);
  const capability = textExtractionCapability(identity);
  // A missing host dependency is not a processing attempt. Current and terminal store barriers still win.
  if (
    reader === null ||
    (capability.kind === 'deterministic' &&
      capability.adapter === 'html' &&
      Option.isNone(yield* Effect.serviceOption(RepresentationHtmlTokenizer)))
  ) {
    const reason = reader === null ? 'governed_byte_read_unavailable' : 'adapter_missing';
    const blocked = yield* store.beginBarrier(identity, observation, admitted.fence);
    return Option.getOrElse(blocked, () => ({ kind: 'unready', reason }) as const);
  }
  return yield* beginAttempt({
    admitted,
    attemptLimit,
    identity,
    limits: limits.value,
    observation,
    observe,
    reader,
    store,
  });
});
