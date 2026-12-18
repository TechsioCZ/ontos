import { Clock, Deferred, Effect, Ref } from 'effect';
import type { Exit } from 'effect';

/*
 * Concurrency drivers for the races the acceptance names: the same host claimed twice, the same path claimed twice, a
 * canonical renamed while it is read, an idempotent retry, a change between two inventory pages. The point of a driver
 * is that the contenders are released together, so a race is provoked rather than hoped for.
 */

export interface Released<Value, Failure> {
  readonly exits: readonly Exit.Exit<Value, Failure>[];
  /** Milliseconds between the first and the last contender leaving the barrier. */
  readonly spreadMillis: number;
}

/** Runs `count` contenders, all started only once every one of them has arrived at the barrier. */
export const atBarrier = Effect.fn('StorefrontAcceptance.atBarrier')(function* atBarrier<Value, Failure, Requirements>(
  count: number,
  contender: (index: number) => Effect.Effect<Value, Failure, Requirements>,
) {
  const gate = yield* Deferred.make<boolean>();
  const arrived = yield* Ref.make(0);
  const releasedAt: number[] = [];
  const exits = yield* Effect.forEach(
    Array.from({ length: count }, (_, index) => index),
    (index) =>
      Ref.updateAndGet(arrived, (value) => value + 1).pipe(
        Effect.flatMap((value) => (value === count ? Deferred.succeed(gate, true) : Effect.void)),
        Effect.andThen(Deferred.await(gate)),
        Effect.andThen(Clock.currentTimeMillis),
        Effect.tap((now) =>
          Effect.sync(() => {
            releasedAt.push(now);
          }),
        ),
        Effect.andThen(contender(index)),
        Effect.exit,
      ),
    { concurrency: 'unbounded' },
  );
  return { exits, spreadMillis: Math.max(...releasedAt) - Math.min(...releasedAt) } satisfies Released<Value, Failure>;
});

export interface Winners<Value> {
  readonly losers: readonly Value[];
  readonly winners: readonly Value[];
}

/** Splits outcomes into those that satisfy `isWinner` and the rest; "exactly one Current binding" is `winners.length === 1`. */
export const partitionWinners = <Value>(
  values: readonly Value[],
  isWinner: (value: Value) => boolean,
): Winners<Value> => ({
  losers: values.filter((value) => !isWinner(value)),
  winners: values.filter(isWinner),
});
