import './server-only.ts';
import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';

/** No usable token could be had now: the issuer is down, throttled or answered something that is not a token. */
export class StorefrontTokenUnavailableError extends Schema.TaggedError<StorefrontTokenUnavailableError>()(
  'StorefrontTokenUnavailableError',
  {
    cause: Schema.optionalKey(RedactedCauseSchema),
    reason: Schema.String,
    retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  },
) {}
