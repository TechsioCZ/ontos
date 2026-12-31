import { sql } from 'drizzle-orm';
import { Deferred, Effect, Fiber, Option } from 'effect';

import type { ActionInvocationScopeExecutor } from '../../src/actions/repository.ts';
import type { CoreTransaction } from '../../src/db/types.ts';

/**
 * Observes the one transaction an Action invocation is recorded in: it reports the PostgreSQL session, reports that the
 * recording statement answered, and commits only after `beforeCommit`.
 */
export const makeObservedRecording = Effect.fn('ObservedRecording.make')(function* makeObservedRecording(
  beforeCommit: Effect.Effect<unknown>,
) {
  const session = yield* Deferred.make<number>();
  const inserted = yield* Deferred.make<null>();
  const observed = <Value, Failure, Requirements>(
    transaction: CoreTransaction,
    body: (transaction: CoreTransaction) => Effect.Effect<Value, Failure, Requirements>,
  ) =>
    Effect.gen(function* observedRecording() {
      const [backend] = yield* transaction
        .execute<{ readonly pid: number }>(sql`select pg_backend_pid() as pid`, 'objects')
        .pipe(Effect.orDie);
      yield* Deferred.succeed(session, Option.getOrThrow(Option.fromUndefinedOr(backend)).pid);
      const invocation = yield* body(transaction);
      yield* Deferred.succeed(inserted, null);
      yield* beforeCommit;
      return invocation;
    });
  return {
    observe: (executor: ActionInvocationScopeExecutor): ActionInvocationScopeExecutor => ({
      transaction: (body) => executor.transaction((transaction) => observed(transaction, body)),
    }),
    /** The signals of the attempt `fiber` runs. An attempt that ended before one fails here instead of hanging. */
    signalsOf: <Value, Failure>(fiber: Fiber.Fiber<Value, Failure>) => {
      const ended = Fiber.join(fiber).pipe(
        Effect.andThen(Effect.die(new Error('The attempt ended before its signal'))),
      );
      return {
        inserted: inserted.pipe(Deferred.await, Effect.raceFirst(ended)),
        session: session.pipe(Deferred.await, Effect.raceFirst(ended)),
      };
    },
  };
});

/** Asks `isBlocked` until it is true; every question is a statement of its own, and their number is bounded. */
export const observeBlocked = Effect.fn('ObservedRecording.observeBlocked')(function* observeBlocked<Failure>(
  isBlocked: () => Effect.Effect<boolean, Failure>,
) {
  for (let observation = 0; observation < 2000; observation += 1) {
    if (yield* isBlocked()) {
      return true;
    }
  }
  return false;
});
