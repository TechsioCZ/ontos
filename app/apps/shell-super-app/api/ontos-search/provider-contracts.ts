import { Schema } from 'effect';

/** A Shell answer that is temporarily unavailable: truthful and retryable, never an empty success. */
export class ShellProviderUnavailableError extends Schema.TaggedError<ShellProviderUnavailableError>()(
  'ShellProviderUnavailableError',
  { cause: Schema.optionalKey(Schema.Defect()) },
) {}
