import './server-only.ts';
import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';
import { ownerEvidenceFields } from '../resolution/owner-evidence.ts';
import type { OwnerUnavailableError } from '../resolution/owner-unavailable-error.ts';

/**
 * An owner that could not answer and said how long to wait. It states the same tag and the same fields as
 * `OwnerUnavailableError`, which has no field for the wait, so every handler of an outage takes it as one (a match on the
 * tag, the same evidence); only a handler that answers the visitor reads `retryAfterSeconds` and passes it on as the
 * response's `Retry-After`.
 */
export class OwnerUnavailableRetryError extends Schema.TaggedError<OwnerUnavailableRetryError>()(
  'OwnerUnavailableError',
  {
    ...ownerEvidenceFields,
    cause: Schema.optionalKey(RedactedCauseSchema),
    reason: Schema.String,
    retryAfterSeconds: Schema.Int.check(Schema.isGreaterThan(0)),
  },
) {}

const isRetryError = Schema.is(OwnerUnavailableRetryError);

/** How long the owner asked to be left alone, if it said. */
export const retryAfterOfUnavailable = (
  failure: OwnerUnavailableError | OwnerUnavailableRetryError,
): number | undefined => (isRetryError(failure) ? failure.retryAfterSeconds : undefined);
