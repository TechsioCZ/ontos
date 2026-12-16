import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';

/** The deployment cannot start. `reason` names no value, and the cause stays redacted. */
export class StorefrontProfileInvalidError extends Schema.TaggedError<StorefrontProfileInvalidError>()(
  'StorefrontProfileInvalidError',
  { cause: Schema.optionalKey(RedactedCauseSchema), reason: Schema.String },
) {}
