import { StorefrontLifecycleSchema } from '@app/commerce-storefront-api-contracts/problems';
import { Schema } from 'effect';

import { RedactedCauseSchema } from '../redacted-cause.ts';
import { ownerEvidenceFields } from './owner-evidence.ts';

/** The deployment or the owner is not configured to answer this. */
export class OwnerConfigurationError extends Schema.TaggedError<OwnerConfigurationError>()('OwnerConfigurationError', {
  ...ownerEvidenceFields,
  cause: Schema.optionalKey(RedactedCauseSchema),
  reason: Schema.String,
  /** What the API states of an application that does not serve. */
  storefrontLifecycle: Schema.optionalKey(StorefrontLifecycleSchema),
}) {}
