import { Schema } from 'effect';

export class StorefrontClientCommandError extends Schema.TaggedError<StorefrontClientCommandError>()(
  'StorefrontClientCommandError',
  { reason: Schema.String },
) {}
