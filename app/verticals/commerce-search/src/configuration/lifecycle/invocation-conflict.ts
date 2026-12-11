import { Schema } from 'effect';

export class InvocationConflict extends Schema.TaggedError<InvocationConflict>()('INVOCATION_CONFLICT', {
  invocation: Schema.String,
}) {}
