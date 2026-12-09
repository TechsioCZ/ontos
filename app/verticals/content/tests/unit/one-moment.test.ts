import { ReadHandlerUnavailable } from '@app/core-runtime';
import { Effect, Ref, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { answeredFromOneMoment } from '../../src/api/one-moment.ts';

/** A stored mark that takes the next of these values on every look, and the answers built meanwhile. */
const moments = Effect.fnUntraced(function* moments(...marks: readonly number[]) {
  const looks = yield* Ref.make(0);
  const built = yield* Ref.make(0);
  return {
    answered: answeredFromOneMoment(
      Ref.getAndUpdate(looks, (look) => look + 1).pipe(Effect.map((look) => marks[look] ?? -1)),
      (mark) => mark,
      (mark) => Ref.updateAndGet(built, (count) => count + 1).pipe(Effect.map((attempt) => ({ attempt, mark }))),
    ),
    built: Ref.get(built),
  };
});

describe('an answer from one moment', () => {
  it.effect('is the first one while nothing moved', () =>
    Effect.gen(function* still() {
      const stored = yield* moments(4, 4);

      expect(yield* stored.answered).toEqual({ attempt: 1, mark: 4 });
      expect(yield* stored.built).toBe(1);
    }),
  );

  it.effect('is built again once after a change committed while it was read', () =>
    Effect.gen(function* moved() {
      const stored = yield* moments(4, 5, 5, 5);

      expect(yield* stored.answered).toEqual({ attempt: 2, mark: 5 });
    }),
  );

  it.effect('is retryably unavailable, never a mix, while changes keep coming', () =>
    Effect.gen(function* busy() {
      const stored = yield* moments(1, 2, 3, 4);

      const failure = yield* Effect.flip(stored.answered);

      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
      expect(yield* stored.built).toBe(2);
    }),
  );
});
