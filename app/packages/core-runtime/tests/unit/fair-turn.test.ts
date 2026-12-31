import { Clock, Effect, Fiber, Ref } from 'effect';
import { expect, it } from 'effect-rstest';

import { FAIR_TURN_MS, forEachInTurns } from '../../src/runtime/fair-turn.ts';

const busyFor = (milliseconds: number) =>
  Clock.clockWith((clock) =>
    Effect.sync(() => {
      const until = clock.currentTimeMillisUnsafe() + milliseconds;
      while (clock.currentTimeMillisUnsafe() < until) {
        // Holds the event loop, as decoding does.
      }
    }),
  );

const turnsOfNeighbourDuring = <Value>(work: Effect.Effect<Value>) =>
  Effect.gen(function* countTurns() {
    const turns = yield* Ref.make(0);
    const neighbour = yield* Effect.yieldNow.pipe(
      Effect.andThen(Ref.update(turns, (count) => count + 1)),
      Effect.forever,
      Effect.forkChild,
    );
    const value = yield* work;
    const during = yield* Ref.get(turns);
    yield* Fiber.interrupt(neighbour);
    return { during, value };
  });

it.live('lets the neighbours run while a long loop works, and keeps the order of its results', () =>
  Effect.gen(function* longLoop() {
    const items = Array.from({ length: 20 }, (_, index) => index);
    const { during, value } = yield* turnsOfNeighbourDuring(
      forEachInTurns(items, (item) => busyFor(FAIR_TURN_MS).pipe(Effect.as(item * 2))),
    );
    expect(value).toEqual(items.map((item) => item * 2));
    expect(during).toBeGreaterThanOrEqual(5);
  }),
);

it.live('takes no turn per item: many quick items cost a busy process next to nothing', () =>
  Effect.gen(function* quickLoop() {
    const items = Array.from({ length: 5000 }, (_, index) => index);
    const { during } = yield* turnsOfNeighbourDuring(forEachInTurns(items, (item) => Effect.succeed(item)));
    expect(during).toBeLessThan(items.length / 10);
  }),
);
