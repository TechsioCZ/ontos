import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import type { StorefrontProductListingResponse } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { executeStorefrontProductListingWithAuthorization } from '@app/assortment-storefront-contracts/storefront-product-listing/client';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import { CustomerProductPageRequestSchema } from '@app/catalog-customer-product-contracts/customer-product-page';
import type { CustomerProductPageRequest } from '@app/catalog-customer-product-contracts/customer-product-page';
import { executeCustomerProductPageWithAuthorization } from '@app/catalog-customer-product-contracts/customer-product-page/client';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_PRODUCT_PAGE_DEFAULT } from '@app/commerce-storefront-api-contracts/products';
import type {
  StorefrontProductVariantPurchaseQuery,
  StorefrontProductsDetailQuery,
  StorefrontProductsListQuery,
} from '@app/commerce-storefront-api-contracts/products';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Clock, Duration, Effect, Result } from 'effect';
import type { Array as EffectArray } from 'effect';
import { Aead } from 'effect/crypto';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callStorefrontOwner, publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { PRODUCT_SCAN_PAGE_SIZE } from './channel-routes.ts';
import {
  mapAssortmentReadFailure,
  mapCatalogProductPageFailure,
  productVisibilityRefusals,
} from './owner-outcome-mapping.ts';
import { readProductAvailability } from './product-availability.ts';
import { readOptionalPrice } from './product-price.ts';
import { openProductCursor, productCursorKey, sealProductCursor } from './product-cursor.ts';
import type { ProductCursorBinding } from './product-cursor.ts';
import {
  projectProductAvailability,
  projectProductAvailabilityAnswer,
  projectProductDetail,
  projectProductList,
  projectProductPrice,
} from './product-projection.ts';
import { scanProducts } from './product-scan.ts';
import { askStorefrontPurchasingContext, issuedPriceContext } from './purchasing-context.ts';
import {
  assortmentCredential,
  catalogCredential,
  finishByOf,
  ownerCall,
  ownerRequest,
  readVisibleProduct,
} from './visible-product.ts';

export const productsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.products',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

/** One question to Catalog's customer Product list read, under its own single-use credential. */
const askCatalogList = Effect.fnUntraced(function* askCatalogList(
  channel: StorefrontChannelRequestContext,
  request: CustomerProductPageRequest['request'],
) {
  const payload = yield* ownerRequest(channel, CustomerProductPageRequestSchema, { request });
  const [credential, options] = ownerCall(yield* catalogCredential(channel));
  return yield* callStorefrontOwner(
    channel,
    executeCustomerProductPageWithAuthorization(payload, credential, channel.correlationId, options),
    mapCatalogProductPageFailure,
  );
});

/** Which Products of one candidate page may be disclosed, and the Market that was decided. */
const decidePage = Effect.fnUntraced(function* decidePage(
  channel: StorefrontChannelRequestContext,
  marketId: string | undefined,
  productIds: readonly CustomerProductId[],
) {
  const payload = yield* ownerRequest(
    channel,
    StorefrontProductListingRequestSchema,
    marketId === undefined ? { productIds } : { marketId, productIds },
  );
  const [credential, options] = ownerCall(yield* assortmentCredential(channel));
  const answer: StorefrontProductListingResponse = yield* callStorefrontOwner(
    channel,
    executeStorefrontProductListingWithAuthorization(payload, credential, channel.correlationId, options),
    mapAssortmentReadFailure,
  );
  return answer.outcome === 'EVALUATED' ? answer : yield* channel.refuse(productVisibilityRefusals[answer.outcome]);
});

/** An owner that answers another question than it was asked leaves the Product data unavailable. */
const otherAnswer = (channel: StorefrontChannelRequestContext) => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' });

/*
 * Catalog candidates, the Assortment answer for all of them, and Catalog summaries of the disclosable ones only.
 * Assortment is asked even about a candidate page without a Product, so a refused Market or missing configuration never
 * depends on the page's content.
 */
const productScanSource = (channel: StorefrontChannelRequestContext, query: StorefrontProductsListQuery) => ({
  candidates: Effect.fnUntraced(function* candidates(after: CustomerProductId | undefined) {
    const page = { limit: PRODUCT_SCAN_PAGE_SIZE, view: 'CANDIDATES' as const };
    const answer = yield* askCatalogList(channel, after === undefined ? page : { ...page, cursor: after });
    if (answer.view !== 'CANDIDATES') {
      return yield* otherAnswer(channel);
    }
    return {
      next: answer.completeness === 'MORE_CANDIDATES' ? answer.nextCursor : undefined,
      productIds: answer.productIds,
    };
  }),
  decide: (productIds: readonly CustomerProductId[]) => decidePage(channel, query.marketId, productIds),
  summarize: Effect.fnUntraced(function* summarize(productIds: EffectArray.NonEmptyReadonlyArray<CustomerProductId>) {
    const answer = yield* askCatalogList(channel, { locale: query.locale, productIds, view: 'SUMMARIES' });
    return answer.view === 'SUMMARIES' ? answer : yield* otherAnswer(channel);
  }),
});

const answerList = Effect.fn('ProductsIngress.list')(function* listProducts(
  { query }: { readonly query: StorefrontProductsListQuery },
  channel: StorefrontChannelRequestContext,
) {
  // Without the key no page could be continued without exposing a candidate position, so the route answers nothing.
  const key = yield* productCursorKey.pipe(
    Effect.catch((error) =>
      Effect.logError('The Product cursor key is unusable', { failure: error._tag }).pipe(
        Effect.andThen(channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
      ),
    ),
  );
  const binding: ProductCursorBinding = {
    channel: 'B2C',
    locale: query.locale,
    marketSelector: query.marketId ?? null,
    sellingLegalEntityId: channel.sellingLegalEntityId,
    storefrontAppId: channel.storefrontAppId,
    tenantId: channel.tenantId,
  };
  const position =
    query.cursor === undefined
      ? undefined
      : yield* openProductCursor(key, binding, query.cursor).pipe(
          Effect.catchTag('ProductCursorRefused', () => channel.refuse({ code: 'REQUEST_INVALID' })),
        );
  const finishBy = yield* finishByOf('products.list', channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );
  const limit = query.limit ?? STOREFRONT_PRODUCT_PAGE_DEFAULT;
  const { items, marketId, next } = yield* scanProducts(
    { finishBy, limit, source: productScanSource(channel, query) },
    position,
  ).pipe(
    Effect.catchTags({
      // A traversal stays in the Market it started in; a changed default needs a new first page.
      ProductScanMarketChanged: () =>
        channel.refuse({ code: position === undefined ? 'ASSORTMENT_VERIFICATION_UNAVAILABLE' : 'REQUEST_INVALID' }),
      // A page the scan could not complete is no page: no Product, no cursor and no hint of what was left out.
      ProductScanIncomplete: () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' }),
    }),
  );
  const nextCursor = next === undefined ? undefined : yield* sealProductCursor(key, binding, { after: next, marketId });
  return projectProductList(items, nextCursor);
});

const answerDetail = Effect.fn('ProductsIngress.detail')(function* readProduct(
  { params, query }: { readonly params: { readonly productId: string }; readonly query: StorefrontProductsDetailQuery },
  channel: StorefrontChannelRequestContext,
) {
  const visible = yield* readVisibleProduct(channel, { ...query, productId: params.productId });
  return projectProductDetail(visible.product);
});

interface VariantPurchase {
  readonly params: { readonly productId: string; readonly variantId: string };
  readonly query: StorefrontProductVariantPurchaseQuery;
}

/**
 * The context of a presented Guest session, asked before the price or availability it belongs to. A session the owner
 * does not hold as Current refuses the request: it is never answered as an anonymous one. Anything else the owner did
 * not answer is kept as it is, so an unavailable owner leaves the answer unverified as without a session.
 */
const guestPurchasingContext = Effect.fnUntraced(function* guestPurchasingContext(
  channel: StorefrontChannelRequestContext,
  asked: ReturnType<typeof askStorefrontPurchasingContext>,
  finishBy: number,
) {
  const remaining = Math.max(0, finishBy - (yield* Clock.currentTimeMillis));
  const answered = yield* asked.pipe(Effect.timeout(Duration.millis(remaining)), Effect.result);
  if (Result.isSuccess(answered) && answered.success.outcome === 'GUEST_SESSION_NOT_CURRENT') {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  return answered;
});

/**
 * The exact purchase of a Variant the visible Product lists, and the purchasing context it is asked in, issued for the
 * Market Assortment decided. An unrecorded Variant is not confirmed or denied: it is an invalid request.
 */
const visiblePurchase = Effect.fnUntraced(function* visiblePurchase(
  { params, query }: VariantPurchase,
  channel: StorefrontChannelRequestContext,
  routeKey: 'products.availability' | 'products.price',
) {
  const { productId, variantId } = params;
  const visible = yield* readVisibleProduct(channel, { ...query, productId });
  if (!visible.product.variants.some((variant) => variant.variantId === variantId)) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  const finishBy = yield* finishByOf(routeKey, channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );
  const asked = askStorefrontPurchasingContext(channel, visible.marketId);
  return {
    finishBy,
    marketId: visible.marketId,
    purchase: { productId, quantity: query.quantity, unitId: query.unitId, variantId },
    purchasingContext:
      channel.guestSessionRef === undefined
        ? asked
        : Effect.fromResult(yield* guestPurchasingContext(channel, asked, finishBy)),
  };
});

/** The display price beside nothing else: a price no owner verified in time is unverified, with its notice. */
const answerPrice = Effect.fn('ProductsIngress.price')(function* readPrice(
  request: VariantPurchase,
  channel: StorefrontChannelRequestContext,
) {
  const { finishBy, purchase, purchasingContext } = yield* visiblePurchase(request, channel, 'products.price');
  const priced = yield* readOptionalPrice(
    channel,
    purchase,
    purchasingContext.pipe(Effect.map(issuedPriceContext)),
    channel.delegate('pricing'),
    finishBy,
  );
  return projectProductPrice(purchase.productId, priced);
});

/** The informational availability: one Availability did not conclude in time is INDETERMINATE, with its notice. */
const answerAvailability = Effect.fn('ProductsIngress.availability')(function* readAvailability(
  request: VariantPurchase,
  channel: StorefrontChannelRequestContext,
) {
  const { finishBy, marketId, purchase, purchasingContext } = yield* visiblePurchase(
    request,
    channel,
    'products.availability',
  );
  const answer = yield* readProductAvailability(channel, purchasingContext, { ...purchase, marketId }, finishBy);
  return projectProductAvailabilityAnswer(purchase.productId, projectProductAvailability(purchase, answer));
});

export const productsChannelIngressLive = HttpApiBuilder.group(commerceStorefrontApiApi, 'products', (handlers) =>
  handlers
    .handle('list', publicRead({ channels: ['B2C'], routeKey: 'products.list' }, answerList))
    .handle('detail', publicRead({ channels: ['B2C'], routeKey: 'products.detail' }, answerDetail))
    .handle('price', publicRead({ channels: ['B2C'], routeKey: 'products.price' }, answerPrice))
    .handle('availability', publicRead({ channels: ['B2C'], routeKey: 'products.availability' }, answerAvailability)),
).pipe(Layer.provide(storefrontChannelBoundaryLive(productsChannelEntrypoint)), Layer.provide(Aead.layerWebCrypto));
