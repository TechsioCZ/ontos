import { OperationContextUnavailable, TrustedClock } from '@app/core-runtime';
import { DateTime, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { onReadClock, readNow } from '../../src/query/read-clock.ts';

const database = DateTime.makeUnsafe('2026-11-18T12:00:00.000Z');

it.effect.each([-300_000, -5000, -20, 20, 5000, 300_000])(
  'runs a read on the database clock after one question, with the process clock %i ms off it',
  (offset) =>
    Effect.gen(function* processClockOff() {
      yield* TestClock.setTime(DateTime.toEpochMillis(database) + offset);
      let questions = 0;
      // The answer takes 4 ms to arrive; the database named its instant somewhere in between.
      const clock = Effect.suspend(() => {
        questions += 1;
        return Effect.as(TestClock.adjust(4), database);
      });
      const named = yield* onReadClock(
        Effect.gen(function* read() {
          const first = yield* readNow;
          yield* TestClock.adjust(1000);
          return [first, yield* readNow];
        }),
      ).pipe(Effect.provideService(TrustedClock, clock));
      expect(named.map((at) => DateTime.toEpochMillis(at) - DateTime.toEpochMillis(database))).toEqual([4, 1004]);
      expect(questions).toBe(1);
    }),
);

it.effect('refuses the read when the database names no time', () =>
  Effect.gen(function* noDatabaseTime() {
    expect(yield* Effect.flip(onReadClock(readNow))).toBeInstanceOf(OperationContextUnavailable);
  }),
);
