import { StorefrontLifecycleSchema } from '@app/commerce-storefront-api-contracts/problems';
import { Schema } from 'effect';

/**
 * The Storefront API answered the host binding read and refused the deployment's client: the application it is bound to
 * is not current (`storefrontLifecycle` says whether it is suspended, retired, a draft or not yet effective, where the
 * Registry states it), or the client is not accepted. That is an answer, not an outage: nothing is served and a retry will not change it until an operator does.
 * `ownerCode` is the API's own code, kept for the server's diagnostic and never for a public answer.
 */
export class HostAdmissionRefusedError extends Schema.TaggedError<HostAdmissionRefusedError>()(
  'HostAdmissionRefusedError',
  {
    ownerCode: Schema.Literals(['STOREFRONT_AUTHENTICATION_FAILED', 'STOREFRONT_NOT_CURRENT']),
    reason: Schema.String,
    storefrontLifecycle: Schema.optionalKey(StorefrontLifecycleSchema),
  },
) {}
