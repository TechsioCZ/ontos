import { TrustedClock } from '@app/core-runtime';
import { DateTime, Layer } from 'effect';

/** Stands the database clock Core gives an owner step on the clock of the tests that share this Layer. */
export const standInDatabaseClock = Layer.succeed(TrustedClock, DateTime.now);
