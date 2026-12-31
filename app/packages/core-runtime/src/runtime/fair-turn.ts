import { Clock, Effect, Option, Ref } from 'effect';

/**
 * How long one piece of work holds the event loop before every other request of the process has its turn. A turn costs
 * the work whatever the neighbours then do, so it is given by time, never after each item: beside a neighbour working 5
 * to 10 ms at a time, 1,000 turns made a read of 0.2 s take 6 to 13 s (measured locally, 2026-12-31).
 */
export const FAIR_TURN_MS = 10;

/** One pace for one loop, or for one kind of work: run its answer between two items; it yields once a turn is over. */
export const makeFairTurn = (): Effect.Effect<void> => {
  const startedAt = Ref.makeUnsafe(Option.none<number>());
  return Effect.gen(function* giveTurnWhenDue() {
    const now = yield* Clock.currentTimeMillis;
    const started = yield* Ref.get(startedAt);
    if (Option.isNone(started)) {
      return yield* Ref.set(startedAt, Option.some(now));
    }
    if (now - started.value < FAIR_TURN_MS) {
      return yield* Effect.void;
    }
    yield* Effect.yieldNow;
    return yield* Ref.set(startedAt, Option.some(yield* Clock.currentTimeMillis));
  });
};

/**
 * `Effect.forEach`, one item after another, giving the other requests of the process their turns. Loops that follow one
 * another share one `pace`: with one each, the end of a loop and the start of the next hold the event loop together.
 */
export const forEachInTurns = <Item, Value, Failure, Requirements>(
  items: readonly Item[],
  work: (item: Item, index: number) => Effect.Effect<Value, Failure, Requirements>,
  pace?: Effect.Effect<void>,
): Effect.Effect<Value[], Failure, Requirements> =>
  Effect.suspend(() => {
    const turn = pace ?? makeFairTurn();
    return Effect.forEach(items, (item, index) => Effect.andThen(turn, work(item, index)), { concurrency: 1 });
  });
