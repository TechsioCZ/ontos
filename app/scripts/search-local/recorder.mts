import { Console, Context, Effect, Layer, Option, Ref, Schema } from 'effect';

import { HarnessOutcomeSchema } from './outcomes.mts';
import type { HarnessOutcome, HarnessStepError } from './outcomes.mts';

/*
 * The run's record of outcomes: every outcome is printed as one JSON line on stdout the moment it is recorded and kept
 * in order for the summary. Steps reach it as a service, so the composition root decides its lifetime.
 */

const encodeOutcome = Schema.encodeEffect(Schema.fromJsonString(HarnessOutcomeSchema));

/** One JSON outcome per stdout line; owner process output goes to stderr. */
const printOutcome = (outcome: HarnessOutcome) =>
  encodeOutcome(outcome).pipe(Effect.flatMap(Console.log), Effect.ignore);

export class Recorder extends Context.Service<
  Recorder,
  {
    readonly add: (outcome: HarnessOutcome) => Effect.Effect<void>;
    readonly all: Effect.Effect<readonly HarnessOutcome[]>;
  }
>()('SearchLocalRecorder') {}

export const RecorderLive = Layer.effect(
  Recorder,
  Effect.gen(function* recorder() {
    const outcomes = yield* Ref.make<readonly HarnessOutcome[]>([]);
    return {
      add: (outcome: HarnessOutcome) =>
        printOutcome(outcome).pipe(Effect.andThen(Ref.update(outcomes, (all) => [...all, outcome]))),
      all: Ref.get(outcomes),
    };
  }),
);

/** Records one outcome that is not the end of a step of its own (a missing capability, a timing). */
export const record = (outcome: HarnessOutcome) =>
  Effect.gen(function* recordOutcome() {
    const recorder = yield* Recorder;
    yield* recorder.add(outcome);
  });

/** Every outcome recorded so far, in order. */
export const allOutcomes = Effect.gen(function* recordedOutcomes() {
  const recorder = yield* Recorder;
  return yield* recorder.all;
});

/**
 * Runs one step and records exactly one outcome for it, whatever it ended in. The value is present only when the
 * step succeeded, so a dependent step can turn its absence into `Blocked`.
 */
export const runStep = <A, R>(
  effect: Effect.Effect<A, HarnessStepError, R>,
  onSuccess: (value: A) => HarnessOutcome,
): Effect.Effect<Option.Option<A>, never, R | Recorder> =>
  Effect.matchEffect(effect, {
    onFailure: (stepError) => record(stepError.outcome).pipe(Effect.as(Option.none<A>())),
    onSuccess: (value) => record(onSuccess(value)).pipe(Effect.as(Option.some(value))),
  });
