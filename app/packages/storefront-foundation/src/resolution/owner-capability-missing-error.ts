import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';
import { ownerEvidenceFields } from './owner-evidence.ts';

/** No owner offers the capability this ask needs; retrying does not help. */
export class OwnerCapabilityMissingError extends Schema.TaggedError<OwnerCapabilityMissingError>()(
  'OwnerCapabilityMissingError',
  {
    capability: Schema.Literals([
      'PRODUCT_CATEGORY_PUBLIC_READ',
      'SCOPED_CONTENT',
      /** D24 reads Content of a Variant only under its Product, and a Content route names no Product for it. */
      'CONTENT_VARIANT_SUBJECT_READ',
      /** D24 has no read of Content about a Product Category. */
      'CONTENT_CATEGORY_SUBJECT_READ',
      /** D24 lists at most 200 Variants of a Product, so a Variant beyond them cannot be told from one that is not there. */
      'VARIANT_LISTING_LIMIT',
      'MEDIA_DELIVERY',
      'IDENTIFIED_BROWSE',
    ]),
    ...ownerEvidenceFields,
    cause: Schema.optionalKey(RedactedCauseSchema),
    reason: Schema.String,
  },
) {}
