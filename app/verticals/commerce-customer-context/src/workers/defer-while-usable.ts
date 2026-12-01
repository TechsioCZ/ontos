import { OutboxWorkerDeferred } from '@app/core-runtime/outbox/worker';
import { DateTime, Effect, Option } from 'effect';

/** The instant an occurrence stops being actionable, while it still is. */
export const usableUntilOf = (validUntil: string | undefined, now: DateTime.Utc) =>
  Option.fromUndefinedOr(validUntil).pipe(
    Option.flatMap((instant) => DateTime.make(instant)),
    Option.filter((instant) => DateTime.isGreaterThan(instant, now)),
  );

/**
 * Work that is still owed once the ordinary retry budget is spent waits out the outage instead of dead-lettering: Core does
 * not charge a deferral to the budget. It wakes at the ordinary backoff ceiling, never past the occurrence's own expiry,
 * and past that expiry the failure ends the delivery as Core decides, because nothing may be sent any more. Every wake
 * repeats the SAME committed work under the same identity, so it can neither create a second message nor a second proof.
 */
export const deferWhileUsable = <Failure>(options: {
  readonly maxBackoffMs: number;
  readonly rejected: Failure;
  readonly validUntil: string | undefined;
}): Effect.Effect<never, Failure | OutboxWorkerDeferred> =>
  DateTime.now.pipe(
    Effect.flatMap((now): Effect.Effect<never, Failure | OutboxWorkerDeferred> => {
      const usableUntil = usableUntilOf(options.validUntil, now);
      return Option.isNone(usableUntil)
        ? Effect.fail(options.rejected)
        : Effect.fail(
            new OutboxWorkerDeferred({
              wakeAtMs: Math.min(now.epochMilliseconds + options.maxBackoffMs, usableUntil.value.epochMilliseconds),
            }),
          );
    }),
  );
