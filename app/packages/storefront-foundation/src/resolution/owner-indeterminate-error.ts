import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';
import { ownerEvidenceFields } from './owner-evidence.ts';

/** An owner answered that it cannot verify the fact now. It is never a negative answer. */
export class OwnerIndeterminateError extends Schema.TaggedError<OwnerIndeterminateError>()('OwnerIndeterminateError', {
  ...ownerEvidenceFields,
  cause: Schema.optionalKey(RedactedCauseSchema),
  reason: Schema.String,
}) {}
