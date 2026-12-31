import { TrustedClock, trustedNow } from '@app/core-runtime';
import { Clock, Context, DateTime, Effect } from 'effect';

/** The clock of the current read. Outside `onReadClock` every question asks the database itself. */
const ReadClock = Context.Reference<Effect.Effect<DateTime.Utc>>('@app/commerce-search/query/read-clock/ReadClock', {
  defaultValue: () => Effect.orDie(trustedNow),
});

/**
 * The instant an owner's evidence, a lane and a release are held to: the owners' one database clock, never this
 * process's own, which may stand minutes away from the clock that stamped them.
 */
export const readNow = Effect.flatten(ReadClock);

const elapsedMillis = (since: bigint, until: bigint) => Math.ceil(Number(until - since) / 1_000_000);

/**
 * Runs one storefront read on the database clock with one question to it. The database named its instant after the
 * question was sent, so that instant plus everything elapsed since the sending is never behind the database: evidence
 * an owner stamped during this read is never from the future, and the window shortens by at most that one round trip.
 */
export const onReadClock = Effect.fnUntraced(function* onReadClock<A, E, R>(read: Effect.Effect<A, E, R>) {
  const database = yield* TrustedClock;
  const askedAt = yield* Clock.currentTimeNanos;
  const named = yield* database;
  const now = Clock.currentTimeNanos.pipe(
    Effect.map((at) => DateTime.add(named, { milliseconds: elapsedMillis(askedAt, at) })),
  );
  return yield* read.pipe(Effect.updateService(ReadClock, () => now));
});
