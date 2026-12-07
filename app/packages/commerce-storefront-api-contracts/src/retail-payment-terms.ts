import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { CUSTOMER_CONTEXT, paymentTermsRead, retail } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontPaymentTermPreferenceSchema,
  StorefrontPaymentTermSchema,
  StorefrontPaymentTermsRevisionSchema,
} from './payment-term.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const profileParams = Schema.Struct({ profileId: StorefrontSelectorSchema });

/** The public answer: the terms the profile holds now, the preferred one, and the revision a change states. */
export const StorefrontRetailPaymentTermsReadResponseSchema = Schema.Struct({
  preference: Schema.optionalKey(StorefrontPaymentTermPreferenceSchema),
  profileId: StorefrontSelectorSchema,
  revision: StorefrontPaymentTermsRevisionSchema,
  terms: Schema.Array(StorefrontPaymentTermSchema),
});
export type StorefrontRetailPaymentTermsReadResponse = typeof StorefrontRetailPaymentTermsReadResponseSchema.Type;

const retailPaymentTermsEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/retail-profiles/:profileId/payment-terms', {
    error: storefrontProblemSchemas,
    params: profileParams,
    success: StorefrontRetailPaymentTermsReadResponseSchema,
  }),
] as const;

export const RetailPaymentTermsChannelApi = HttpApi.make('RetailPaymentTermsChannelApi').add(
  HttpApiGroup.make('retail-payment-terms')
    .add(...retailPaymentTermsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(retailPaymentTermsEndpoints, {
        read: paymentTermsRead({
          audience: retail,
          permission: `${CUSTOMER_CONTEXT}.customer-payment-term-entitlement.read; Retail grant retail.profile.read on the bound profile`,
          purpose:
            'The payment terms the bound Retail profile holds now, the preferred one and the revision a change states. A held term the catalog cannot name makes the whole answer unavailable.',
        }),
      }),
    ),
);
