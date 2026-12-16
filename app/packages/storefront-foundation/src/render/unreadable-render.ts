import { Schema } from 'effect';

/** The render's body could not be read to its end. */
export class UnreadableRender extends Schema.TaggedError<UnreadableRender>()('UnreadableRender', {
  cause: Schema.Defect(),
}) {}
