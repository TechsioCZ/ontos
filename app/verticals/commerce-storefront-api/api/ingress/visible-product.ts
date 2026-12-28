/**
 * One Product the storefront's public visibility shows, for every route that answers something about it. Assortment
 * answers first and Catalog is read only for a disclosable Product, so a hidden and an absent Product cannot be told
 * apart.
 */
import { StorefrontProductVisibilityRequestSchema } from '@app/assortment-storefront-contracts/storefront-product-visibility';
import { executeStorefrontProductVisibilityWithAuthorization } from '@app/assortment-storefront-contracts/storefront-product-visibility/client';
import { CustomerProductDetailRequestSchema } from '@app/catalog-customer-product-contracts/customer-product-detail';
import { executeCustomerProductDetailWithAuthorization } from '@app/catalog-customer-product-contracts/customer-product-detail/client';
import type {
  StorefrontChannelRequestContext,
  StorefrontOwnerDelegation,
} from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Redacted, Schema } from 'effect';

import { callStorefrontOwner } from './channel-gateway.ts';
import { channelRouteLimits } from './channel-routes.ts';
import type { ChannelRouteKey } from './channel-routes.ts';
import {
  mapAssortmentReadFailure,
  mapCatalogProductDetailFailure,
  productVisibilityRefusals,
} from './owner-outcome-mapping.ts';

/** The transport of one owner call under a fresh single-use credential of the storefront workload. */
export const ownerCall = (delegation: StorefrontOwnerDelegation) =>
  [
    Redacted.value(delegation.authorization),
    { baseUrl: delegation.apiBaseUrl, compositionRevision: delegation.compositionRevision },
  ] as const;

/**
 * Assortment decides for the storefront and company of the token. Catalog's customer reads forbid a Legal Entity, so
 * their credential is Tenant-scoped.
 */
export const assortmentCredential = (channel: StorefrontChannelRequestContext) => channel.delegate('assortment');
export const catalogCredential = (channel: StorefrontChannelRequestContext) => channel.delegate('catalog', 'tenant');

/** An owner request this edge cannot state is the owner's data being unavailable, never an empty answer. */
export const ownerRequest = <A, I>(channel: StorefrontChannelRequestContext, schema: Schema.Codec<A, I>, input: I) =>
  Schema.decodeEffect(schema)(input).pipe(
    Effect.catchTag('SchemaError', () => channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' })),
  );

/** Optional work ends with a quarter of the route's deadline to spare, counted from the start of the request. */
export const finishByOf = (routeKey: ChannelRouteKey, startedAtMillis: number) =>
  channelRouteLimits(routeKey).pipe(Effect.map(({ deadlineMillis }) => startedAtMillis + (deadlineMillis * 3) / 4));

/** The exact offer whose public sale is asked about beside the Product's visibility. */
interface AskedPurchase {
  readonly packageOptionId?: string | undefined;
  readonly variantId: string;
}

/**
 * Assortment answers anonymous B2C browsing unless it is asked about the public B2B Channel, and only there also
 * whether anyone may buy the asked offer.
 */
const withPublicChannel = <Question>(
  { channel }: StorefrontChannelRequestContext,
  question: Question,
  purchase: AskedPurchase | undefined,
) => {
  if (channel !== 'B2B') {
    return question;
  }
  if (purchase === undefined) {
    return { ...question, channel };
  }
  const { packageOptionId, variantId } = purchase;
  return {
    ...question,
    channel,
    purchase: packageOptionId === undefined ? { variantId } : { packageOptionId, variantId },
  };
};

interface ProductQuestion {
  readonly locale: string;
  readonly marketId?: string;
  readonly productId: string;
  readonly purchase?: AskedPurchase | undefined;
}

/** A detail may be asked only with the disclosure Assortment granted for this Product. */
export const discloseProduct = Effect.fn('StorefrontProduct.disclose')(function* disclose(
  channel: StorefrontChannelRequestContext,
  { locale, marketId, productId, purchase }: ProductQuestion,
  // Localized addresses already report a crossed owner reply as unavailable authorization evidence.
  mismatch: 'PRODUCT_DATA_UNAVAILABLE' | 'AUTHORIZATION_UNAVAILABLE' = 'PRODUCT_DATA_UNAVAILABLE',
) {
  const visibilityPayload = yield* ownerRequest(
    channel,
    StorefrontProductVisibilityRequestSchema,
    withPublicChannel(channel, marketId === undefined ? { productId } : { marketId, productId }, purchase),
  );
  const [assortment, assortmentOptions] = ownerCall(yield* assortmentCredential(channel));
  const visibility = yield* callStorefrontOwner(
    channel,
    executeStorefrontProductVisibilityWithAuthorization(
      visibilityPayload,
      assortment,
      channel.correlationId,
      assortmentOptions,
    ),
    mapAssortmentReadFailure,
  );
  if (visibility.outcome !== 'DISCLOSABLE') {
    return yield* channel.refuse(productVisibilityRefusals[visibility.outcome]);
  }
  // An answer about another Channel than the asked one says nothing about this request.
  if (visibility.channel !== channel.channel) {
    return yield* channel.refuse({ code: 'PRODUCT_DATA_UNAVAILABLE' });
  }
  if (marketId !== undefined && visibility.marketId !== marketId) {
    return yield* channel.refuse({ code: mismatch });
  }
  const detail = Effect.gen(function* readDisclosedDetail() {
    const payload = yield* ownerRequest(channel, CustomerProductDetailRequestSchema, { locale, productId });
    const [catalog, catalogOptions] = ownerCall(yield* catalogCredential(channel));
    const product = yield* callStorefrontOwner(
      channel,
      executeCustomerProductDetailWithAuthorization(payload, catalog, channel.correlationId, catalogOptions),
      mapCatalogProductDetailFailure,
    );
    if (product.productId !== productId || product.locale !== locale) {
      return yield* channel.refuse({ code: mismatch });
    }
    return product;
  });
  return { detail, marketId: visibility.marketId, purchaseEligibility: visibility.purchase };
});

export const readVisibleProduct = Effect.fn('StorefrontProduct.readVisible')(function* readVisible(
  channel: StorefrontChannelRequestContext,
  question: ProductQuestion,
  mismatch?: 'PRODUCT_DATA_UNAVAILABLE' | 'AUTHORIZATION_UNAVAILABLE',
) {
  const { detail, marketId, purchaseEligibility } = yield* discloseProduct(channel, question, mismatch);
  return { marketId, product: yield* detail, purchaseEligibility };
});
