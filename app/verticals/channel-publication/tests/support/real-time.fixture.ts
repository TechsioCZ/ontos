import { DateTime, Duration, Effect } from 'effect';

/*
 * Wall-clock waits for the integration tests that run against a real database. A response deadline, an evidence bound
 * and a lock wait are PostgreSQL and process time: a virtual clock cannot advance them, so these tests wait on the
 * runner's real Clock. The helpers live here, and not in the test files, so each waiting step has one name and one
 * reason.
 */

/** Waits `milliseconds` of real time. */
export const pauseFor = (milliseconds: number) => Effect.sleep(Duration.millis(milliseconds));

/** Fails a program that has not finished within `seconds` of real time, so a deadlock ends a test instead of hanging it. */
export const withinSeconds = (seconds: number) => Effect.timeout(Duration.seconds(seconds));

/**
 * Asks every 20 milliseconds of real time until the answer `holds`, for at most ten seconds, or `seconds` when another
 * process has to start before it can hold.
 */
export const polled = <A, Failure, Requirements>(
  program: Effect.Effect<A, Failure, Requirements>,
  holds: (answer: A) => boolean,
  seconds = 10,
) => pauseFor(20).pipe(Effect.andThen(program), Effect.repeat({ until: holds }), withinSeconds(seconds));

/** The instant `seconds` of real time from now, for an owner's bound that a test lets pass. */
export const instantIn = (seconds: number) => DateTime.now.pipe(Effect.map((now) => DateTime.add(now, { seconds })));

/** Waits, for at most ten seconds of real time, until the real Clock is past `instant`. */
export const pastInstant = (instant: DateTime.Utc) =>
  polled(DateTime.now, (now) => DateTime.isGreaterThan(now, instant));
