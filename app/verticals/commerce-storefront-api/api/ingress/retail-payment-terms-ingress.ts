import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { answerVersionedRead } from './change-semantics.ts';
import { customerRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { readPaymentTerms } from './payment-terms-read.ts';
import { retailProfileRef } from './retail-projection.ts';

export const retailPaymentTermsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-payment-terms',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/* Customer Context decides the read by the customer's own binding to the named Retail profile. */
const answerRead = Effect.fn('RetailPaymentTermsIngress.read')(function* readRetailTerms(
  { params }: { readonly params: { readonly profileId: string } },
  channel: StorefrontCustomerChannelContext,
) {
  const terms = yield* readPaymentTerms(channel, (asOf) => ({
    asOf,
    authorizationSubject: { kind: 'RETAIL' },
    includeHistorical: false,
    profileRef: retailProfileRef(channel, params.profileId),
  }));
  return answerVersionedRead({ ...terms, profileId: params.profileId }, terms.revision);
});

export const retailPaymentTermsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-payment-terms',
  (handlers) =>
    handlers.handle('read', customerRead({ channels: ['B2C'], routeKey: 'retail-payment-terms.read' }, answerRead)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailPaymentTermsChannelEntrypoint)));
