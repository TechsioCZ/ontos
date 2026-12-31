import { TrustedClock } from '@app/core-runtime';
import { DatabaseClock } from '@app/core-runtime/testing/reads';
import { DateTime, Effect, Layer } from 'effect';

/** Stands the database clock Core gives an owner step on the clock of the test. */
export const withStandInDatabaseClock = Effect.provideService(TrustedClock, DateTime.now);

/** The same stand-in for tests that share one Layer. */
export const standInDatabaseClock = Layer.succeed(TrustedClock, DateTime.now);

/** Puts the clock Core itself reads from the database on the clock of the test, for a test that moves time through Core. */
export const withDatabaseClockOnTestClock = Effect.provideService(DatabaseClock, () => DateTime.now);
