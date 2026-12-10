import { executeCustomerPurchasingContextViewWithAuthorization } from '@app/commerce-customer-context-contracts/purchasing-context/client';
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
import { readStandalonePrice } from './product-price.ts';
import type { ExactPurchase } from './product-price.ts';
import { askStorefrontPurchasingContext, issuedPriceContext } from './purchasing-context.ts';
import { finishByOf, readVisibleProduct } from './visible-product.ts';

export const retailProductPriceChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.retail-product-price',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/**
 * The customer's own context, from the storefront's Market and currency reference of the same request. The profile is
 * checked by Customer Context alone. A context that cannot be issued is a declared refusal: this read has no price to
 * state without it.
 */
const customerPriceContext = Effect.fn('RetailProductPriceIngress.context')(function* customerContext(
  channel: StorefrontCustomerChannelContext,
  marketId: string,
  profileId: string,
) {
  const market = yield* callStorefrontOwner(channel, askStorefrontPurchasingContext(channel, marketId));
  if (market.outcome !== 'ISSUED') {
    return yield* channel.refuse({ code: 'CUSTOMER_DATA_UNAVAILABLE' });
  }
  const delegation = yield* channel.customer.delegate('commerce-customer-context');
  const view = yield* callCustomerOwner(
    channel,
    executeCustomerPurchasingContextViewWithAuthorization(
      { marketContextRef: market.marketContextRef, subject: { kind: 'RETAIL', profileId } },
      delegation.authorization,
      channel.correlationId,
      { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
    ),
  );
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
  const visible = yield* readVisibleProduct(channel, { ...query, productId });
  if (!visible.product.variants.some((variant) => variant.variantId === variantId)) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  const finishBy = yield* finishByOf('retail-product-price.read', channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );
  const purchase: ExactPurchase = { productId, quantity, unitId, variantId };
  const context = yield* customerPriceContext(channel, visible.marketId, profileId);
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
});

export const retailProductPriceChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'retail-product-price',
  (handlers) =>
    handlers.handle('read', customerRead({ channels: ['B2C'], routeKey: 'retail-product-price.read' }, answerRead)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(retailProductPriceChannelEntrypoint)));
