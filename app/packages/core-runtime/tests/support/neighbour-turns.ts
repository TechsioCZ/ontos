import { Clock, Effect, Fiber, Ref, References } from 'effect';

/**
 * A clock on which only the measured work takes time: `millisecondsPerReading` for each time it asks, so for each item
 * of a loop that gives turns by time. How fast the machine is or how busy changes nothing.
 */
const makeWorkClock = Effect.fnUntraced(function* workClock(millisecondsPerReading: number) {
  const live = yield* Clock.Clock;
  const startedAt = live.currentTimeMillisUnsafe();
  let elapsed = 0;
  const read = () => {
    elapsed += millisecondsPerReading;
    return startedAt + elapsed;
  };
  const clock: Clock.Clock = {
    currentTimeMillis: Effect.sync(read),
    currentTimeMillisUnsafe: read,
    currentTimeNanos: live.currentTimeNanos,
    currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
    monotonicTimeNanos: live.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    sleep: (duration) => live.sleep(duration),
  };
  return { clock, elapsed: () => elapsed };
});

/**
 * Runs the work beside another request of the process, which goes on by one step at every turn it gets. Answers how
 * many turns that were, the time the work took and the longest it held the event loop between two of them. `work` gets the clock to
 * hand to a server that runs outside this fiber.
 */
export const besideNeighbour = Effect.fnUntraced(function* measureTurns<Value, Failure, Requirements>(
  millisecondsPerReading: number,
  work: (clock: Clock.Clock) => Effect.Effect<Value, Failure, Requirements>,
) {
  const { clock, elapsed } = yield* makeWorkClock(millisecondsPerReading);
  const seen = yield* Ref.make({ longestHold: 0, seenAt: 0, turns: 0 });
  const look = Ref.update(seen, ({ longestHold, seenAt, turns }) => ({
    longestHold: Math.max(longestHold, elapsed() - seenAt),
    seenAt: elapsed(),
    turns: turns + 1,
  }));
  const neighbour = yield* look.pipe(
    Effect.andThen(Effect.yieldNow),
    Effect.forever({ disableYield: true }),
    Effect.forkChild,
  );
  const value = yield* work(clock).pipe(
    Effect.provideService(Clock.Clock, clock),
    // Only the turns the work gives by itself count, not those the scheduler takes after many operations.
    Effect.provideService(References.MaxOpsBeforeYield, Number.MAX_SAFE_INTEGER),
  );
  const { turns } = yield* Ref.get(seen);
  yield* look;
  const { longestHold } = yield* Ref.get(seen);
  yield* Fiber.interrupt(neighbour);
  return { elapsed: elapsed(), longestHold, turns, value };
});
