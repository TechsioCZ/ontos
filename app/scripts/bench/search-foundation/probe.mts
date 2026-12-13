import { Effect, Schema } from 'effect';

import type { AttemptRecord } from './measure.mts';

class InvalidProbeConcurrency extends Schema.TaggedError<InvalidProbeConcurrency>()('InvalidProbeConcurrency', {
  inFlight: Schema.Number,
}) {
  override get message() {
    return `probe-in-flight must be between 1 and 5, got ${String(this.inFlight)}`;
  }
}

/** Drain a bounded batch before checking health. Never start the next batch after a failed answer or readiness check. */
export const probeRoutes = <E, R>(
  routes: readonly string[],
  inFlight: number,
  ask: (route: string) => Effect.Effect<AttemptRecord, E, R>,
  ready: Effect.Effect<unknown, E, R>,
) =>
  Effect.gen(function* probe() {
    if (!Number.isSafeInteger(inFlight) || inFlight < 1 || inFlight > 5) {
      return yield* new InvalidProbeConcurrency({ inFlight });
    }
    const records: AttemptRecord[] = [];
    yield* ready;
    for (let start = 0; start < routes.length; start += inFlight) {
      const batch = yield* Effect.forEach(routes.slice(start, start + inFlight), ask, { concurrency: inFlight });
      records.push(...batch);
      if (batch.some(({ outcome }) => outcome.kind !== 'answered')) {
        break;
      }
      yield* ready;
    }
    return records;
  });
