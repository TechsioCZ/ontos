import { Schema } from 'effect';

export class StaleValidation extends Schema.TaggedError<StaleValidation>()('STALE_VALIDATION', {
  reason: Schema.String,
}) {}
