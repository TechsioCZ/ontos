import { Cause, Duration, Effect, Exit, Option, Result, Schema } from 'effect';

import type { AttemptRecord } from './measure.mts';

class InvalidProbeConcurrency extends Schema.TaggedError<InvalidProbeConcurrency>()('InvalidProbeConcurrency', {
  inFlight: Schema.Number,
}) {
  override get message() {
    return `probe-in-flight must be between 1 and 5, got ${String(this.inFlight)}`;
  }
}

export interface ProbeObservation {
  readonly completed: number;
  readonly elapsedMs: number;
  readonly outcome: 'ok' | 'timeout' | 'failed';
  readonly stage: 'readiness' | 'storefront-auth' | 'staff-accounts' | 'staff-sign-in';
}

export interface ProbeProgress {
  readonly observations: ProbeObservation[];
  readonly records: AttemptRecord[];
}

/** Never retain the value, exception or remote response in the observations, even on a failed setup. */
export const observeProbeStep = <A, E, R>(
  stage: ProbeObservation['stage'],
  timeout: Duration.Duration,
  progress: ProbeProgress,
  step: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* observe() {
    const [elapsed, exit] = yield* step.pipe(Effect.timeoutOption(timeout), Effect.exit, Effect.timed);
    if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
      return yield* Effect.interrupt;
    }
    const timing = { completed: progress.records.length, elapsedMs: Duration.toMillis(elapsed), stage };
    if (Exit.isSuccess(exit) && Option.isSome(exit.value)) {
      progress.observations.push({ ...timing, outcome: 'ok' });
      return exit.value.value;
    }
    const failure = { ...timing, outcome: Exit.isFailure(exit) ? 'failed' : 'timeout' } as const;
    progress.observations.push(failure);
    return yield* Effect.fail(failure);
  });

/** Remote error codes and diagnostic strings are untrusted; keep only the classification and HTTP status. */
export const probeRecord = ({ outcome, ...record }: AttemptRecord) => ({
  ...record,
  outcome: outcome.kind === 'refused' ? { kind: outcome.kind, status: outcome.status } : { kind: outcome.kind },
});

/** Drain a bounded batch before checking health. Never start the next batch after a failed answer or readiness check. */
export const probeRoutes = <Route, E, R, ReadyError, ReadyEnv, SetupError = never, SetupEnv = never>(
  routes: readonly Route[],
  inFlight: number,
  ask: (route: Route) => Effect.Effect<AttemptRecord, E, R>,
  ready: Effect.Effect<unknown, ReadyError, ReadyEnv>,
  progress?: {
    readonly prepare: (batch: readonly Route[]) => Effect.Effect<void, SetupError, SetupEnv>;
    readonly records: AttemptRecord[];
  },
) =>
  Effect.gen(function* probe() {
    if (!Number.isSafeInteger(inFlight) || inFlight < 1 || inFlight > 5) {
      return yield* new InvalidProbeConcurrency({ inFlight });
    }
    const records = progress?.records ?? [];
    yield* ready;
    for (let start = 0; start < routes.length; start += inFlight) {
      const batch = routes.slice(start, start + inFlight);
      if (progress !== undefined) {
        yield* progress.prepare(batch);
      }
      const results = yield* Effect.forEach(batch, (route) => Effect.result(ask(route)), { concurrency: inFlight });
      records.push(...results.flatMap((result) => (Result.isSuccess(result) ? [result.success] : [])));
      const failed = results.find(Result.isFailure);
      if (failed !== undefined) {
        return yield* Effect.fail(failed.failure);
      }
      if (records.some(({ outcome }) => outcome.kind !== 'answered')) {
        break;
      }
      yield* ready;
    }
    return records;
  });
