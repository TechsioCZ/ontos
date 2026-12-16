import { Schema } from 'effect';

/** A deployment whose statement cannot be served as it is: the server does not start. */
export class StorefrontStartupRefusedError extends Schema.TaggedError<StorefrontStartupRefusedError>()(
  'StorefrontStartupRefusedError',
  { message: Schema.String },
) {}
