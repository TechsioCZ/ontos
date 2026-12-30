import type { ReadHandlerUnavailable } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { contentReadUnavailable } from './read-failures.ts';

class ReadMomentMoved extends Schema.TaggedError<ReadMomentMoved>()('ReadMomentMoved', {}) {}

/**
 * An answer built from what `opening` read and, where it needs them, further statements of one read-committed
 * transaction. When `movedSince` then sees that the opening moment passed, the answer mixes two moments, so it is
 * built once more, and then the read is retryably unavailable.
 */
export const answeredUnlessMoved = <Moment, Answer, Failure, Requirements>(
  opening: Effect.Effect<Moment, Failure, Requirements>,
  movedSince: (moment: Moment) => Effect.Effect<boolean, Failure, Requirements>,
  answer: (moment: Moment) => Effect.Effect<Answer, Failure, Requirements>,
): Effect.Effect<Answer, Failure | ReadHandlerUnavailable, Requirements> =>
  Effect.gen(function* oneAttempt() {
    const moment = yield* opening;
    const built = yield* Effect.exit(answer(moment));
    if (yield* movedSince(moment)) {
      return yield* new ReadMomentMoved();
    }
    return yield* built;
  }).pipe(
    Effect.retry({ times: 1, while: (failure) => Schema.is(ReadMomentMoved)(failure) }),
    Effect.catchIf(Schema.is(ReadMomentMoved), () => Effect.fail(contentReadUnavailable())),
  );

/** For an answer of several statements: `mark` is looked at before and after, and `versionOf` says what of it counts. */
export const answeredFromOneMoment = <Mark, Answer, Failure, Requirements>(
  mark: Effect.Effect<Mark, Failure, Requirements>,
  versionOf: (mark: Mark) => number | string,
  answer: (mark: Mark) => Effect.Effect<Answer, Failure, Requirements>,
) =>
  answeredUnlessMoved(
    mark,
    (before) => mark.pipe(Effect.map((after) => versionOf(before) !== versionOf(after))),
    answer,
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
