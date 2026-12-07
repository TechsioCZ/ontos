import { Schema } from 'effect';

export class StaleGeneration extends Schema.TaggedError<StaleGeneration>()('STALE_GENERATION', {
  current: Schema.Number,
  expected: Schema.Number,
}) {}
