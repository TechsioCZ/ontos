import { TrustedClock } from '@app/core-runtime';
import { DateTime, Effect, Layer } from 'effect';

/** Stands the database clock Core gives an owner step on the clock of the test. */
export const withStandInDatabaseClock = Effect.provideService(TrustedClock, DateTime.now);

/** The same stand-in for tests that share one Layer. */
export const standInDatabaseClock = Layer.succeed(TrustedClock, DateTime.now);

/** Core's own question to the database for its clock, answered by the clock of the test. */
export const askTestClock = () => DateTime.now;
