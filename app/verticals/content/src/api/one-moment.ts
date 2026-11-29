import type { ReadHandlerUnavailable } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { contentReadUnavailable } from './read-failures.ts';

class ReadMomentMoved extends Schema.TaggedError<ReadMomentMoved>()('ReadMomentMoved', {}) {}

/**
 * An answer built from several statements in one read-committed transaction. `mark` is looked at before and after:
 * when what `versionOf` sees of it moved, the answer mixes two moments, so it is built once more, and then the read is
 * retryably unavailable.
 */
export const answeredFromOneMoment = <Mark, Answer, Failure, Requirements>(
  mark: Effect.Effect<Mark, Failure, Requirements>,
  versionOf: (mark: Mark) => number | string,
  answer: (mark: Mark) => Effect.Effect<Answer, Failure, Requirements>,
): Effect.Effect<Answer, Failure | ReadHandlerUnavailable, Requirements> =>
  Effect.gen(function* oneAttempt() {
    const before = yield* mark;
    const built = yield* Effect.exit(answer(before));
    const after = yield* mark;
    if (versionOf(before) !== versionOf(after)) {
      return yield* new ReadMomentMoved();
    }
    return yield* built;
  }).pipe(
    Effect.retry({ times: 1, while: (failure) => Schema.is(ReadMomentMoved)(failure) }),
    Effect.catchIf(Schema.is(ReadMomentMoved), () => Effect.fail(contentReadUnavailable())),
  );

/** For an answer over facts whose every change moves the Tenant's change position. */
export const answeredAtOnePosition = <Answer, Failure, Requirements>(
  position: Effect.Effect<number, Failure, Requirements>,
  answer: Effect.Effect<Answer, Failure, Requirements>,
) =>
  answeredFromOneMoment(
    position,
    (value) => value,
    () => answer,
  );
