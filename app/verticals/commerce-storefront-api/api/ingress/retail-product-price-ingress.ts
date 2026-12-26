import type { StorefrontCustomerChannelContext } from '@app/commerce-storefront-api-contracts/channel-request';
import type { StorefrontRetailProductPriceReadQuery } from '@app/commerce-storefront-api-contracts/retail-product-price';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Option } from 'effect';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import {
  callCustomerOwner,
  callStorefrontOwner,
  customerRead,
  storefrontChannelBoundaryLive,
} from './channel-gateway.ts';
import { STOREFRONT_OWNER_CAPABILITIES } from '@app/commerce-storefront-api-contracts/provenance';
import type { StorefrontPriceProvenance } from '@app/commerce-storefront-api-contracts/provenance';
import { beginOwnerWork } from './overlapped-owner-work.ts';
import { readStandalonePrice } from './product-price.ts';
import type { ExactPurchase } from './product-price.ts';
import { askStorefrontPurchasingContext, issuedPriceContext, retailContextCall } from './purchasing-context.ts';
import { discloseProduct, finishByOf } from './visible-product.ts';

export const retailProductPriceChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-product-price',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const customerPriceContext = Effect.fn('RetailProductPriceIngress.context')(function* customerContext(
  channel: StorefrontCustomerChannelContext,
  marketContextRef: string,
  profileId: string,
) {
  const delegation = yield* channel.customer.delegate('commerce-customer-context');
  const view = yield* callCustomerOwner(channel, retailContextCall(channel, marketContextRef, profileId, delegation));
  if (view.outcome === 'PROFILE_NOT_AVAILABLE') {
    return yield* channel.refuse({ code: 'PROFILE_ACCESS_DENIED' });
  }
  if (view.outcome === 'PROFILE_RECONCILIATION_REQUIRED') {
    return yield* channel.refuse({ code: 'PROFILE_RECONCILIATION_REQUIRED' });
  }
  const issued = issuedPriceContext(view);
  return Option.isSome(issued) ? issued.value : yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
});

/*
 * Public visibility is decided first, exactly as the Product detail decides it, so a signed-in customer is priced only
 * for what the storefront already shows anyone.
 */
const answerRead = Effect.fn('RetailProductPriceIngress.read')(function* readRetailPrice(
  {
    params,
    query,
  }: {
    readonly params: { readonly productId: string; readonly profileId: string; readonly variantId: string };
    readonly query: StorefrontRetailProductPriceReadQuery;
  },
  channel: StorefrontCustomerChannelContext,
) {
  const { productId, profileId, variantId } = params;
  const { quantity, unitId } = query;
  const { detail, marketId } = yield* discloseProduct(channel, { ...query, productId });
  // The guest Market depends on disclosure, not on the detail. Keep the Variant refusal first, and do not
  // ask for the customer's context before both are established. Its issuance must precede the handoff.
  // Keep the concurrent delegations' failure and Retry-After evidence separate until needed.
  const market = yield* beginOwnerWork(callStorefrontOwner(channel, askStorefrontPurchasingContext(channel, marketId)));
  const product = yield* detail;
  if (!product.variants.some((variant) => variant.variantId === variantId)) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  const finishBy = yield* finishByOf('retail-product-price.read', channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );
  const purchase: ExactPurchase = { productId, quantity, unitId, variantId };
  const issued = yield* market.answer;
  if (
    issued.outcome !== 'ISSUED' ||
    issued.marketId !== marketId ||
    issued.channelId !== channel.channel ||
    issued.sellingLegalEntityId !== channel.sellingLegalEntityId
  ) {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const context = yield* customerPriceContext(channel, issued.marketContextRef, profileId);
  const { notices, price, suppliedBy } = yield* readStandalonePrice(
    channel,
    purchase,
    context,
    channel.customer.delegate('pricing'),
    finishBy,
  );
  const provenance: StorefrontPriceProvenance =
    suppliedBy === undefined
      ? { visibility: STOREFRONT_OWNER_CAPABILITIES.visibility }
      : { price: suppliedBy, visibility: STOREFRONT_OWNER_CAPABILITIES.visibility };
  return {
    channel: 'B2C' as const,
    notices,
    price,
    productId,
    profileId,
    provenance,
    visibilityContext: 'PUBLIC' as const,
  };
}, Effect.scoped);

export const retailProductPriceChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-product-price',
  (handlers) =>
    handlers.handle('read', customerRead({ channels: ['B2C'], routeKey: 'retail-product-price.read' }, answerRead)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailProductPriceChannelEntrypoint)));
