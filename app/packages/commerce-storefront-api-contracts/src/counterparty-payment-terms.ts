import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { counterparty, CUSTOMER_CONTEXT, paymentTermsRead } from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  StorefrontPaymentTermPreferenceSchema,
  StorefrontPaymentTermSchema,
  StorefrontPaymentTermsRevisionSchema,
} from './payment-term.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontVersionedReadSuccess } from './request-headers.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const profileParams = Schema.Struct({ counterpartyId: StorefrontSelectorSchema, profileId: StorefrontSelectorSchema });

/** The public answer: the terms the Counterparty's purchasing profile holds now and the preferred one. */
export const StorefrontCounterpartyPaymentTermsReadResponseSchema = Schema.Struct({
  counterpartyId: StorefrontSelectorSchema,
  preference: Schema.optionalKey(StorefrontPaymentTermPreferenceSchema),
  profileId: StorefrontSelectorSchema,
  revision: StorefrontPaymentTermsRevisionSchema,
  terms: Schema.Array(StorefrontPaymentTermSchema),
});
export type StorefrontCounterpartyPaymentTermsReadResponse =
  typeof StorefrontCounterpartyPaymentTermsReadResponseSchema.Type;

const counterpartyPaymentTermsEndpoints = [
  HttpApiEndpoint.get('read', '/storefront/v1/counterparties/:counterpartyId/profiles/:profileId/payment-terms', {
    error: storefrontProblemSchemas,
    params: profileParams,
    success: storefrontVersionedReadSuccess(StorefrontCounterpartyPaymentTermsReadResponseSchema),
  }),
] as const;

export const CounterpartyPaymentTermsChannelApi = HttpApi.make('CounterpartyPaymentTermsChannelApi').add(
  HttpApiGroup.make('counterparty-payment-terms')
    .add(...counterpartyPaymentTermsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(counterpartyPaymentTermsEndpoints, {
        read: paymentTermsRead({
          audience: counterparty,
          permission: `${CUSTOMER_CONTEXT}.customer-payment-term-entitlement.read; Counterparty permission counterparty.profile.read on the named Counterparty`,
          purpose:
            'The payment terms of a Counterparty’s purchasing profile and the preferred one. No change is published.',
        }),
      }),
    ),
);
