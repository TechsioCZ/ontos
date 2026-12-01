import { Data } from 'effect';

export class AvailabilityDatabaseConnectionError extends Data.TaggedError('AvailabilityDatabaseConnectionError')<{
  readonly cause?: unknown;
  readonly reason: string;
}> {}
