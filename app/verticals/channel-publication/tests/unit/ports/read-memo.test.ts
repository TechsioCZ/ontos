import { Clock, Deferred, Effect, Exit, Fiber, Option, Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { readMemo } from '../../../src/ports/read-memo.ts';

/*
 * What one build asks an owner once, and what it never keeps (#2244): an answer past what the owner stated, a failure,
 * an answer that proves nothing, and anything of another scope.
 */

const memo = readMemo<string>('test');
const unbounded = Option.some<number | undefined>(Option.getOrUndefined(Option.none<number>()));
const keepUnbounded = () => unbounded;
const keepFor = (bound: number) => () => Option.some<number | undefined>(bound);

/** A read of the owner that counts how often it is asked. */
const owner = (answers: readonly string[]) => {
  const asked = { count: 0 };
  const read = Effect.sync(() => {
    asked.count += 1;
    return answers[Math.min(asked.count, answers.length) - 1] ?? 'none';
  });
  return { asked, read };
};

describe('The reads a build keeps for itself (#2244)', () => {
  it.effect('asks the owner every time without a scope', () =>
    Effect.gen(function* unscoped() {
      const world = owner(['first', 'second']);
      yield* memo.run('key', world.read, keepUnbounded);
      expect(yield* memo.run('key', world.read, keepUnbounded)).toBe('second');
      expect(world.asked.count).toBe(2);
    }),
  );

  it.effect('asks once per key inside a scope, and again in the next scope', () =>
    Effect.gen(function* scoped() {
      const world = owner(['first', 'second', 'third', 'fourth']);
      const twice = memo.scoped(
        Effect.all([memo.run('a', world.read, keepUnbounded), memo.run('a', world.read, keepUnbounded)]),
      );
      expect(yield* twice).toEqual(['first', 'first']);
      expect(yield* memo.scoped(memo.run('a', world.read, keepUnbounded))).toBe('second');
      expect(
        yield* memo.scoped(
          Effect.all([memo.run('a', world.read, keepUnbounded), memo.run('b', world.read, keepUnbounded)]),
        ),
      ).toEqual(['third', 'fourth']);
      expect(world.asked.count).toBe(4);
    }),
  );

  it.effect('lets overlapping reads of one key wait for the one in flight', () =>
    Effect.gen(function* overlapping() {
      const world = owner(['first', 'second']);
      const gate = yield* Deferred.make<string>();
      const slow = Deferred.await(gate).pipe(Effect.andThen(world.read));
      const results = yield* memo.scoped(
        Effect.gen(function* run() {
          const fibers = yield* Effect.forEach(
            Array.from({ length: 5 }),
            () => Effect.forkChild(memo.run('a', slow, keepUnbounded)),
            { concurrency: 1 },
          );
          yield* Effect.yieldNow;
          yield* Deferred.done(gate, Exit.succeed('open'));
          return yield* Effect.forEach(fibers, (fiber) => Fiber.join(fiber), { concurrency: 1 });
        }),
      );
      expect(results).toEqual(['first', 'first', 'first', 'first', 'first']);
      expect(world.asked.count).toBe(1);
    }),
  );

  it.effect('keeps no failure and no answer the caller does not name keepable', () =>
    Effect.gen(function* notKept() {
      const failing = { count: 0 };
      const flaky = Effect.suspend(() => {
        failing.count += 1;
        return failing.count === 1 ? Effect.fail('down' as const) : Effect.succeed('up');
      });
      const results = yield* memo.scoped(
        Effect.gen(function* run() {
          const first = yield* Effect.result(memo.run('a', flaky, keepUnbounded));
          const second = yield* memo.run('a', flaky, keepUnbounded);
          return { first, second };
        }),
      );
      expect(Result.isFailure(results.first)).toBe(true);
      expect(results.second).toBe('up');
      expect(failing.count).toBe(2);

      const world = owner(['unproven', 'proven']);
      const answers = yield* memo.scoped(
        Effect.all([
          memo.run('b', world.read, (answer) => (answer === 'proven' ? unbounded : Option.none())),
          memo.run('b', world.read, (answer) => (answer === 'proven' ? unbounded : Option.none())),
        ]),
      );
      expect(answers).toEqual(['unproven', 'proven']);
    }),
  );

  it.effect('never keeps an answer past the bound the owner stated, and no clock stands in for one', () =>
    Effect.gen(function* bounded() {
      const world = owner(['first', 'second', 'third']);
      const bound = (yield* Clock.currentTimeMillis) + 1000;
      const answers = yield* memo.scoped(
        Effect.gen(function* run() {
          const a = yield* memo.run('a', world.read, keepFor(bound));
          yield* TestClock.adjust(999);
          const b = yield* memo.run('a', world.read, keepFor(bound));
          yield* TestClock.adjust(1);
          const c = yield* memo.run('a', world.read, keepFor(bound));
          return [a, b, c];
        }),
      );
      expect(answers).toEqual(['first', 'first', 'second']);
      // An owner that states no bound is kept for the scope however long it runs.
      yield* memo.scoped(
        Effect.gen(function* run() {
          const a = yield* memo.run('b', world.read, keepUnbounded);
          yield* TestClock.adjust('1 day');
          expect(yield* memo.run('b', world.read, keepUnbounded)).toBe(a);
        }),
      );
    }),
  );

  it.effect('takes a batch answer for the key it was seeded under, in its scope only', () =>
    Effect.gen(function* seeded() {
      const world = owner(['asked']);
      yield* memo.scoped(
        Effect.gen(function* run() {
          yield* memo.seed('a', 'batch', Option.getOrUndefined(Option.none<number>()));
          expect(yield* memo.run('a', world.read, keepUnbounded)).toBe('batch');
        }),
      );
      expect(world.asked.count).toBe(0);
      yield* memo.seed('a', 'outside', Option.getOrUndefined(Option.none<number>()));
      expect(yield* memo.run('a', world.read, keepUnbounded)).toBe('asked');
    }),
  );
});
