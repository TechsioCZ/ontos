import { Schema } from 'effect';

/** The render is larger than the most the guard holds. */
export class OversizedRender extends Schema.TaggedError<OversizedRender>()('OversizedRender', {
  maximumBytes: Schema.Number,
}) {}
