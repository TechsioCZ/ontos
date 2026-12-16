import { StorefrontLifecycleSchema } from '@app/commerce-storefront-api-contracts/problems';
import { Schema } from 'effect';

import { OwnerRefusalOutcomeSchema } from './owner-answer.ts';
import { ownerEvidenceFields } from './owner-evidence.ts';

/** Why a request was not answered with a page, kept apart where the public outcome must not tell. */
export const ResolutionReasonSchema = Schema.Literals([
  'MALFORMED_URL',
  'HOST_UNKNOWN',
  'HOST_CONFLICT',
  'HOST_NOT_CURRENT',
  'HOST_ADMISSION_UNAVAILABLE',
  /**
   * The Storefront API refused the deployment's own client: its application is not current (`storefrontLifecycle` says
   * why, unless the Registry has no lifecycle to state) or the client is revoked. An answer, not an outage, so it is not
   * retried.
   */
  'HOST_ADMISSION_REFUSED',
  'LANGUAGE_UNSUPPORTED',
  'ADDRESS_UNKNOWN',
  /** The address is retired and the retirement attests both facts: the one reason a request is answered gone. */
  'ADDRESS_RETIRED',
  /** The address is retired without that attestation, so the request is answered as if there were none. */
  'ADDRESS_RETIRED_NOT_ATTESTED',
  'ADDRESS_STORE_UNAVAILABLE',
  /**
   * The application's own address state cannot be proven, such as after a loss or a restore of its store: the request is
   * not answered from what is there, because a missing address might only be missing from it.
   */
  'ADDRESS_STATE_UNPROVEN',
  'APPLICATION_SUSPENDED',
  /** The Registry says the application is a draft, not yet effective or retired: it serves nothing, and says nothing more. */
  'APPLICATION_NOT_ACTIVE',
  ...OwnerRefusalOutcomeSchema.literals,
  'OWNER_UNAVAILABLE',
  /**
   * A defect of the application's own code or of an adapter, not an owner that answered or did not: the request is
   * answered as undecided, and its cause is kept in the server's log apart from every owner's reason.
   */
  'INTERNAL_DEFECT',
  'OWNER_INDETERMINATE',
  'OWNER_CONFIGURATION',
  'OWNER_CAPABILITY_MISSING',
  'OWNER_RESPONSE_MISMATCH',
  'OWNER_RATE_LIMITED',
]);
export type ResolutionReason = typeof ResolutionReasonSchema.Type;

export const ResolutionDiagnosticSchema = Schema.Struct({
  ...ownerEvidenceFields,
  reason: ResolutionReasonSchema,
  storefrontLifecycle: Schema.optionalKey(StorefrontLifecycleSchema),
});
export type ResolutionDiagnostic = typeof ResolutionDiagnosticSchema.Type;
