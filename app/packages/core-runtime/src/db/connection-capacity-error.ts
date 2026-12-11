import { Data } from 'effect';

/** The node's configured `max_connections` measured against what a declared topology may open. */
export interface DatabaseConnectionCapacity {
  readonly configured: number;
  readonly required: number;
  readonly topology: string;
}

/** The node admits fewer connections than the declared topology may open at once. */
export class DatabaseConnectionCapacityError extends Data.TaggedError('DatabaseConnectionCapacityError')<{
  readonly capacity: DatabaseConnectionCapacity;
  readonly reason: string;
}> {}
