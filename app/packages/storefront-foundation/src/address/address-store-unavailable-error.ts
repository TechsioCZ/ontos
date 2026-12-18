import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';

/** The address store could not answer and nothing was committed. It is never a missing address. */
export class AddressStoreUnavailableError extends Schema.TaggedError<AddressStoreUnavailableError>()(
  'AddressStoreUnavailableError',
  {
    cause: Schema.optionalKey(RedactedCauseSchema),
    reason: Schema.String,
  },
) {
  /** The reason is what is printed where only the message is, such as a start that fails. */
  override get message(): string {
    return this.reason;
  }
}
