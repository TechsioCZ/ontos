import { TrustedClock } from '@app/core-runtime';
import { DateTime, Effect } from 'effect';

/** Stands the database clock Core gives an owner step on the clock of the test. */
export const withStandInDatabaseClock = Effect.provideService(TrustedClock, DateTime.now);
