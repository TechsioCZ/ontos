import { Schema } from 'effect';

/** A build whose HTML templates cannot be read, or hold no inline script, cannot be served under the policy: the page would never start. */
export class FrameworkScriptsUnknownError extends Schema.TaggedError<FrameworkScriptsUnknownError>()(
  'FrameworkScriptsUnknownError',
  { message: Schema.String },
) {}
