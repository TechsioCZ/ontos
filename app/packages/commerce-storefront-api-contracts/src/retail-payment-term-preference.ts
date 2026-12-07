/**
 * The signed-in Retail customer's payment term preference. Only clearing it is published: setting one makes Customer
 * Context relay the customer's assertion to Payment Term Catalog, and the Shell admits no Commerce customer delegation
 * commerce-customer-context → payment-term-catalog (ADR-0035).
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { composed, CUSTOMER_CONTEXT, retail, retailGates } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontRemovedSuccessSchema } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';

export const StorefrontRetailPaymentTermPreferenceParamsSchema = Schema.Struct({ profileId: StorefrontSelectorSchema });
export type StorefrontRetailPaymentTermPreferenceParams = typeof StorefrontRetailPaymentTermPreferenceParamsSchema.Type;

/** A change's refusals; the preference read before it answers in the same words, as nothing was sent yet. */
const clearCodes = [
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_REVISION_REQUIRED',
  'ACTION_SERVICE_UNAVAILABLE',
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_DATA_NOT_FOUND',
  'CUSTOMER_SESSION_EXPIRED',
  'CUSTOMER_SESSION_INVALID',
  'INTERNAL_ERROR',
  'PROFILE_ACCESS_DENIED',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const retailPaymentTermPreferenceEndpoints = [
  HttpApiEndpoint.delete('clear', '/storefront/v1/retail-profiles/:profileId/payment-term-preference', {
    error: storefrontProblemSchemas,
    params: StorefrontRetailPaymentTermPreferenceParamsSchema,
    success: StorefrontRemovedSuccessSchema,
  }),
] as const;

export const RetailPaymentTermPreferenceChannelApi = HttpApi.make('RetailPaymentTermPreferenceChannelApi').add(
  HttpApiGroup.make('retail-payment-term-preference')
    .add(...retailPaymentTermPreferenceEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(retailPaymentTermPreferenceEndpoints, {
        clear: {
          acceptance: {
            negative: [composed('refusals', 'ID-03', 'ID-04', 'RD-08')],
            positive: [composed('payment-terms', 'ACT-01')],
          },
          audience: retail,
          errorCodes: clearCodes,
          ownerIssues: retailGates,
          ownerOperations: [
            CURRENT_APPLICATION,
            `${CUSTOMER_CONTEXT}.api.customer-payment-term-entitlement-read`,
            `${CUSTOMER_CONTEXT}.change-retail-payment-term-preference`,
          ],
          permission: `${CUSTOMER_CONTEXT}.change-retail-payment-term-preference; Retail grant retail.settings.payment_term_preference.manage on the bound profile`,
          purpose:
            'Clears the payment term preference of the signed-in customer’s own profile, against the payment terms revision in `If-Match` (the `ETag` of the payment terms read). A profile without a preference answers the same `204`.',
          waitingComponents: [],
        },
      }),
    ),
);
