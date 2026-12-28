import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';
import { ownerEvidenceFields } from './owner-evidence.ts';

/** An owner could not be reached or did not answer in time. */
export class OwnerUnavailableError extends Schema.TaggedError<OwnerUnavailableError>()('OwnerUnavailableError', {
  ...ownerEvidenceFields,
  cause: Schema.optionalKey(RedactedCauseSchema),
  reason: Schema.String,
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
}) {}
