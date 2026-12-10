import { Schema } from 'effect';

export class StaleDraft extends Schema.TaggedError<StaleDraft>()('STALE_DRAFT', {
  current: Schema.Number,
  expected: Schema.Number,
}) {}
