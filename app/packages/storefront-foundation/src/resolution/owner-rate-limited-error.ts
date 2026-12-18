import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';
import { ownerEvidenceFields } from './owner-evidence.ts';

/** An owner refused the ask for its rate limit. */
export class OwnerRateLimitedError extends Schema.TaggedError<OwnerRateLimitedError>()('OwnerRateLimitedError', {
  ...ownerEvidenceFields,
  cause: Schema.optionalKey(RedactedCauseSchema),
  reason: Schema.String,
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
}) {}
