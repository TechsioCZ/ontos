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
import { Config, Effect, Redacted, Schema } from 'effect';

import { callStorefrontOwner } from './channel-gateway.ts';
import { ChannelRouteLimitsSchema } from './channel-routes.ts';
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

const routeLimits = Config.schema(Schema.fromJsonString(ChannelRouteLimitsSchema), 'ONTOS_STOREFRONT_ROUTE_LIMITS');

/** Optional work ends with a quarter of the route's deadline to spare, counted from the start of the request. */
export const finishByOf = (routeKey: ChannelRouteKey, startedAtMillis: number) =>
  routeLimits.pipe(Effect.map((limits) => startedAtMillis + (limits[routeKey].deadlineMillis * 3) / 4));

export const readVisibleProduct = Effect.fn('StorefrontProduct.readVisible')(function* readVisible(
  channel: StorefrontChannelRequestContext,
  { locale, marketId, productId }: { readonly locale: string; readonly marketId?: string; readonly productId: string },
) {
  const visibilityPayload = yield* ownerRequest(
    channel,
    StorefrontProductVisibilityRequestSchema,
    marketId === undefined ? { productId } : { marketId, productId },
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
  const payload = yield* ownerRequest(channel, CustomerProductDetailRequestSchema, { locale, productId });
  const [catalog, catalogOptions] = ownerCall(yield* catalogCredential(channel));
  const product = yield* callStorefrontOwner(
    channel,
    executeCustomerProductDetailWithAuthorization(payload, catalog, channel.correlationId, catalogOptions),
    mapCatalogProductDetailFailure,
  );
  /** `marketId` is the Market Assortment decided, which anything asked about the Product is asked in. */
  return { marketId: visibility.marketId, product };
});
