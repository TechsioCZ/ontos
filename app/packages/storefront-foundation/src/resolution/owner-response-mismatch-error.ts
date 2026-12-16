import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';
import { ownerEvidenceFields } from './owner-evidence.ts';

/** An answer does not match its contract or what was asked, so none of it is used. */
export class OwnerResponseMismatchError extends Schema.TaggedError<OwnerResponseMismatchError>()(
  'OwnerResponseMismatchError',
  {
    ...ownerEvidenceFields,
    cause: Schema.optionalKey(RedactedCauseSchema),
    reason: Schema.String,
  },
) {}
