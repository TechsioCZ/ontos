import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';

/** The host owner could not answer; the request is not admitted and nothing is known about the host. */
export class HostAdmissionUnavailableError extends Schema.TaggedError<HostAdmissionUnavailableError>()(
  'HostAdmissionUnavailableError',
  {
    cause: Schema.optionalKey(RedactedCauseSchema),
    reason: Schema.String,
  },
) {}
