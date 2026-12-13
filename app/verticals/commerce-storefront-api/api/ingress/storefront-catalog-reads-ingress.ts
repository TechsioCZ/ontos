import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  StorefrontCatalogMediaSchema,
  StorefrontMarketCatalogSchema,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import type {
  StorefrontCatalogMediaQuestion,
  StorefrontMarketCatalogQuestion,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { FetchHttpClient } from 'effect/http';

import { commerceStorefrontApiApi } from '../../shared/api.ts';
import { callStorefrontOwner, publicRead, storefrontChannelBoundaryLive } from './channel-gateway.ts';
import { ownerJson, ownerReadCause } from './owner-json.ts';

/*
 * Demo divergence (demo/sales-crm only), see the contract `storefront-catalog-reads.ts`: each route asks its owner one
 * read, as this edge relaying the Storefront client, and answers only the fields the contract states.
 */

export const storefrontCatalogReadsChannelEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'authenticated_principal' },
  entrypointKey: 'commerce.storefront-api.api.storefront-catalog-reads',
  moduleKey: 'commerce.storefront-api',
  role: 'api',
});

const unavailable = { code: 'PRODUCT_DATA_UNAVAILABLE' } as const;

/** An image Catalog does not serve stays hidden; any other refusal leaves it unavailable. */
const mediaCause = ownerReadCause({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' }, unavailable);

/** A market catalog the owner does not grant is not permitted; any other refusal leaves the configuration unavailable. */
const marketCatalogCause = ownerReadCause(
  { code: 'STOREFRONT_NOT_PERMITTED' },
  { code: 'STOREFRONT_CONFIGURATION_UNAVAILABLE' },
);

const marketCatalog = (
  { payload }: { readonly payload: StorefrontMarketCatalogQuestion },
  channel: StorefrontChannelRequestContext,
) =>
  callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: StorefrontMarketCatalogSchema,
      body: payload,
      method: 'POST',
      owner: 'commerce-market-catalog',
      path: '/reads/current-market-catalog',
    }),
    marketCatalogCause,
  );

/** The image of a Product of the storefront's own Tenant: the storefront never names another Tenant. */
const media = (
  { payload }: { readonly payload: StorefrontCatalogMediaQuestion },
  channel: StorefrontChannelRequestContext,
) =>
  callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: StorefrontCatalogMediaSchema,
      body: {
        assetId: payload.assetId,
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: payload.productId,
          resourceType: 'commerce.catalog.product',
          tenantId: channel.tenantId,
        },
        rendition: payload.rendition,
      },
      method: 'POST',
      owner: 'catalog',
      path: '/reads/catalog-media-content',
    }),
    mediaCause,
  );

export const storefrontCatalogReadsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'storefront-catalog-reads',
  (handlers) =>
    handlers
      .handle(
        'market-catalog',
        publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-catalog-reads.market-catalog' }, marketCatalog),
      )
      .handle('media', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-catalog-reads.media' }, media)),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(storefrontCatalogReadsChannelEntrypoint)),
  Layer.provide(FetchHttpClient.layer),
);
