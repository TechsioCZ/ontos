import { TrustedClock } from '@app/core-runtime';
import { DateTime, Effect, Layer } from 'effect';

/** Stands the database clock Core gives an owner step on the clock of the test. */
export const withStandInDatabaseClock = Effect.provideService(TrustedClock, DateTime.now);

/** The same stand-in for a test that provides its services as one Layer. */
export const standInDatabaseClock = Layer.succeed(TrustedClock, DateTime.now);
