/**
 * The signed-in Retail customer's payment term preference: set it to one of the terms the profile holds, or clear it.
 * Setting one makes Customer Context relay the customer to Payment Term Catalog over the Shell's reviewed pair
 * commerce-customer-context → payment-term-catalog (ADR-0035, amendment of 8 December 2026).
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { composed, CUSTOMER_CONTEXT, retail, retailGates } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { StorefrontPaymentTermPreferenceSchema } from './payment-term.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontOwnerRemovedSuccessSchema, storefrontChangedSuccess } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const CURRENT_APPLICATION = 'commerce.storefront-registry.api.current-storefront-application';

export const StorefrontRetailPaymentTermPreferenceParamsSchema = Schema.Struct({ profileId: StorefrontSelectorSchema });
export type StorefrontRetailPaymentTermPreferenceParams = typeof StorefrontRetailPaymentTermPreferenceParamsSchema.Type;

/** The term to prefer, by the `paymentTermId` the payment terms read names; the revision travels in `If-Match`. */
export const StorefrontRetailPaymentTermPreferenceSetRequestSchema = Schema.Struct({
  paymentTermId: StorefrontSelectorSchema,
});
export type StorefrontRetailPaymentTermPreferenceSetRequest =
  typeof StorefrontRetailPaymentTermPreferenceSetRequestSchema.Type;

/** `UNCHANGED`: the term was already the preference and nothing was changed. The new revision is the `ETag`. */
export const StorefrontRetailPaymentTermPreferenceSetResponseSchema = Schema.Struct({
  outcome: Schema.Literals(['SET', 'UNCHANGED']),
  preference: StorefrontPaymentTermPreferenceSchema,
});
export type StorefrontRetailPaymentTermPreferenceSetResponse =
  typeof StorefrontRetailPaymentTermPreferenceSetResponseSchema.Type;

/** A change's refusals; the preference read before it answers in the same words, as nothing was sent yet. */
const changeCodes = [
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
  'ORIGIN_NOT_ALLOWED',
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

const ownerOperations = [
  CURRENT_APPLICATION,
  `${CUSTOMER_CONTEXT}.api.customer-payment-term-entitlement-read`,
  `${CUSTOMER_CONTEXT}.change-retail-payment-term-preference`,
] as const;
const permission = `${CUSTOMER_CONTEXT}.change-retail-payment-term-preference; Retail grant retail.settings.payment_term_preference.manage on the bound profile`;

const retailPaymentTermPreferenceEndpoints = [
  HttpApiEndpoint.put('set', '/storefront/v1/retail-profiles/:profileId/payment-term-preference', {
    error: storefrontProblemSchemas,
    params: StorefrontRetailPaymentTermPreferenceParamsSchema,
    payload: StorefrontRetailPaymentTermPreferenceSetRequestSchema,
    success: storefrontChangedSuccess(StorefrontRetailPaymentTermPreferenceSetResponseSchema),
  }),
  HttpApiEndpoint.delete('clear', '/storefront/v1/retail-profiles/:profileId/payment-term-preference', {
    error: storefrontProblemSchemas,
    params: StorefrontRetailPaymentTermPreferenceParamsSchema,
    success: StorefrontOwnerRemovedSuccessSchema,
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
          errorCodes: changeCodes,
          ownerIssues: retailGates,
          ownerOperations,
          permission,
          purpose:
            'Clears the payment term preference of the signed-in customer’s own profile, against the payment terms revision in `If-Match` (the `ETag` of the payment terms read). A profile without a preference answers the same `204`.',
          waitingComponents: [],
        },
        set: {
          acceptance: {
            negative: [composed('refusals', 'ID-03', 'ID-04', 'RD-08')],
            positive: [composed('payment-terms', 'ACT-01', 'ACT-04')],
          },
          audience: retail,
          errorCodes: changeCodes,
          ownerIssues: retailGates,
          ownerOperations,
          permission,
          purpose:
            'Sets the payment term preference of the signed-in customer’s own profile to a term it holds now, against the payment terms revision in `If-Match` (the `ETag` of the payment terms read); a term the profile does not hold is `422` before anything is sent. Customer Context takes the instant from its own commit, so a repeat with the same Idempotency-Key states the same change and Customer Context’s idempotency answers it: a repeat while the first send runs waits for its answer, a repeat of a refused change answers the same refusal, and a repeat of a committed change answers its saved reply with `Idempotent-Replayed: true`. No owner Action grants a Retail profile a payment term yet, so until one does every set answers `422`.',
          waitingComponents: [],
        },
      }),
    ),
);
