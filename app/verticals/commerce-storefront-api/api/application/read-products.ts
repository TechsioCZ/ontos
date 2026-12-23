import { projectPublicB2bAvailability, readPublicB2bAvailability } from '../ingress/public-b2b-availability.ts';
import { projectPublicB2bPrice, readPublicB2bPrice } from '../ingress/public-b2b-price.ts';
import type { PublicPriceContext } from '../ingress/public-b2b-price.ts';
import type {
  StorefrontProductsDetailQuery,
  StorefrontProductVariantPurchaseQuery,
  StorefrontProductsListQuery,
} from '@app/commerce-storefront-api-contracts/products';
import {
  projectProductAvailability,
  projectProductAvailabilityAnswer,
  projectProductList,
  projectProductPrice,
} from '../ingress/product-projection.ts';
import { publicDetail } from './read-page.ts';
import { StorefrontProductListingRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-listing';
import type { StorefrontProductListingResponse } from '@app/assortment-storefront-contracts/storefront-product-listing';
import { executeStorefrontProductListingWithAuthorization } from '@app/assortment-storefront-contracts/storefront-product-listing/client';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import { askCatalogList, productDestinations } from '../ingress/product-destinations.ts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { STOREFRONT_PRODUCT_PAGE_DEFAULT } from '@app/commerce-storefront-api-contracts/products';
import { Effect, Option } from 'effect';
import type { Array as EffectArray } from 'effect';
import { callStorefrontOwner } from '../ingress/channel-gateway.ts';
import { PRODUCT_SCAN_PAGE_SIZE } from '../ingress/channel-routes.ts';
import { mapAssortmentReadFailure, productVisibilityRefusals } from '../ingress/owner-outcome-mapping.ts';
import { readProductAvailability } from '../ingress/product-availability.ts';
import { readOptionalPrice } from '../ingress/product-price.ts';
import { openProductCursor, productCursorKey, sealProductCursor } from '../ingress/product-cursor.ts';
import type { ProductCursorBinding } from '../ingress/product-cursor.ts';
import { scanProducts } from '../ingress/product-scan.ts';
import { purchaseContextFor, issuedPriceContext } from '../ingress/purchasing-context.ts';
import {
  assortmentCredential,
  finishByOf,
  ownerCall,
  ownerRequest,
  readVisibleProduct,
} from '../ingress/visible-product.ts';

const PUBLIC_B2B_PRICE_ROUTE = 'products.b2b-price';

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

export const answerList = Effect.fn('ProductsIngress.list')(function* listProducts(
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
  const page = projectProductList(items, nextCursor);
  const links = yield* productDestinations(
    channel,
    { locale: query.locale },
    page.items.flatMap((item) => (item.name === undefined ? [] : [item.productId])),
  );
  const byId = new Map(links.map(({ productId, url }) => [productId, url]));
  return {
    ...page,
    items: page.items.map((item) => {
      const url = byId.get(item.productId);
      return url === undefined ? item : { ...item, url };
    }),
  };
});

interface VariantPurchase {
  readonly params: { readonly productId: string; readonly variantId: string };
  readonly query: StorefrontProductVariantPurchaseQuery;
}

/**
 * The exact purchase of a Variant the visible Product lists, and the purchasing context it is asked in, issued for the
 * Market Assortment decided. An unrecorded Variant is not confirmed or denied: it is an invalid request.
 */
const visiblePurchase = Effect.fnUntraced(function* visiblePurchase(
  { params, query }: VariantPurchase,
  channel: StorefrontChannelRequestContext,
  routeKey: 'products.availability' | 'products.b2b-availability' | typeof PUBLIC_B2B_PRICE_ROUTE | 'products.price',
) {
  const { productId, variantId } = params;
  const { packageOptionId } = query;
  // Availability asks the purchase rules itself; the public price of a B2B Channel has them asked with visibility.
  const purchaseQuestion = routeKey === PUBLIC_B2B_PRICE_ROUTE ? { packageOptionId, variantId } : undefined;
  const visible = yield* readVisibleProduct(channel, { ...query, productId, purchase: purchaseQuestion });
  const listed = visible.product.variants.find((variant) => variant.variantId === variantId);
  const pack = listed?.packageOptions?.find((option) => option.packageDefinitionId === packageOptionId);
  // A pack is asked about only under the Variant that lists it.
  if (listed === undefined || (packageOptionId !== undefined && pack === undefined)) {
    return yield* channel.refuse({ code: 'REQUEST_INVALID' });
  }
  const finishBy = yield* finishByOf(routeKey, channel.startedAtMillis).pipe(
    Effect.catchTag('ConfigError', () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );

  const exact = { productId, quantity: query.quantity, unitId: query.unitId, variantId };
  return {
    finishBy,
    marketId: visible.marketId,
    purchase:
      pack === undefined
        ? exact
        : {
            ...exact,
            packageOption: {
              packageDefinitionId: pack.packageDefinitionId,
              revision: pack.contentRevision,
              revisionId: pack.contentRevisionId,
            },
          },
    purchaseEligibility: visible.purchaseEligibility,
    ...(yield* purchaseContextFor(channel, visible.marketId, finishBy)),
  };
});

/** The display price beside nothing else: a price no owner verified in time is unverified, with its notice. */
export const answerPrice = Effect.fn('ProductsIngress.price')(function* readPrice(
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
export const answerAvailability = Effect.fn('ProductsIngress.availability')(function* readAvailability(
  request: VariantPurchase,
  channel: StorefrontChannelRequestContext,
) {
  const { finishBy, marketId, purchase, purchasingContext } = yield* visiblePurchase(
    request,
    channel,
    'products.availability',
  );
  // Stock is asked only for the Market Assortment decided and the purchasing context was issued for.
  const answer = yield* readProductAvailability(channel, purchasingContext, { ...purchase, marketId }, finishBy);
  return projectProductAvailabilityAnswer(purchase.productId, projectProductAvailability(purchase, answer));
});

export const answerPublicB2bDetail = Effect.fn('ProductsIngress.publicB2bDetail')(function* readPublicB2bProduct(
  request: { readonly params: { readonly productId: string }; readonly query: StorefrontProductsDetailQuery },
  channel: StorefrontChannelRequestContext,
) {
  const visible = yield* readVisibleProduct(channel, { ...request.query, productId: request.params.productId });
  const detail = yield* publicDetail(channel, visible.product);
  return { ...detail, channel: 'B2B' as const };
});

/**
 * The public price of a public B2B Channel. Customer Context states that Channel's Market and Purchase Currency to
 * anyone; it issues no purchasing context of a buyer there, and none is needed.
 */
export const answerPublicB2bPrice = Effect.fn('ProductsIngress.publicB2bPrice')(function* readPublicPrice(
  request: VariantPurchase,
  channel: StorefrontChannelRequestContext,
) {
  const { finishBy, purchase, purchaseEligibility, purchasingContext } = yield* visiblePurchase(
    request,
    channel,
    PUBLIC_B2B_PRICE_ROUTE,
  );
  const context = purchasingContext.pipe(
    Effect.map((view): Option.Option<PublicPriceContext> =>
      view.outcome === 'ISSUED' && view.channelId === 'B2B'
        ? Option.some({ channelId: view.channelId, currencyCode: view.currencyCode, marketId: view.marketId })
        : Option.none(),
    ),
  );
  const priced = yield* readPublicB2bPrice(channel, purchase, purchaseEligibility, context, finishBy);
  return projectPublicB2bPrice(purchase.productId, priced);
});

export const answerPublicB2bAvailability = Effect.fn('ProductsIngress.publicB2bAvailability')(
  function* readPublicAvailability(request: VariantPurchase, channel: StorefrontChannelRequestContext) {
    const { finishBy, marketId, purchase } = yield* visiblePurchase(request, channel, 'products.b2b-availability');
    const answer = yield* readPublicB2bAvailability(channel, marketId, purchase, finishBy);
    return projectPublicB2bAvailability(purchase, answer);
  },
);
