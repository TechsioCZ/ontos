import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import {
  StorefrontCatalogMediaSchema,
  StorefrontMarketCatalogSchema,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import type {
  StorefrontCatalogMediaQuestion,
  StorefrontInventoryOnHandQuestion,
  StorefrontMarketCatalogQuestion,
  StorefrontInventoryOnHandSchema,
} from '@app/commerce-storefront-api-contracts/storefront-catalog-reads';
import { defineTenantModuleEntrypoint } from '@app/core-runtime';
import { HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Match, Schema } from 'effect';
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
const INVENTORY = 'inventory';
const onHandQuantity = Schema.Struct({ amount: Schema.String });
const ownerPositionSchema = Schema.Struct({
  onHand: Schema.Union([
    Schema.TaggedStruct('SOURCE_REPORTED', { quantity: onHandQuantity }),
    Schema.TaggedStruct('OWNER_RECORDED', { quantity: onHandQuantity }),
    Schema.TaggedStruct('NOT_ESTABLISHED', { state: Schema.String }),
  ]),
  stockLocation: Schema.Struct({ displayName: Schema.String }),
});
const ownerItemSchema = Schema.Struct({
  outcome: Schema.String,
  positions: Schema.optionalKey(Schema.Array(ownerPositionSchema)),
  variantRef: Schema.Struct({
    resourceId: Schema.String.pipe(Schema.brand('CatalogVariantId')),
  }),
});
const ownerAnswerSchema = Schema.Struct({ items: Schema.Array(ownerItemSchema) });

const quantityOf = (onHand: (typeof ownerPositionSchema.Type)['onHand']): string | null =>
  Match.value(onHand).pipe(
    Match.tag('SOURCE_REPORTED', 'OWNER_RECORDED', ({ quantity }) => quantity.amount),
    Match.tag('NOT_ESTABLISHED', () => null),
    Match.exhaustive,
  );

/** The public answer: one item per requested variant, only the warehouses and whether each has a figure. */
const inventoryAnswer = (answer: typeof ownerAnswerSchema.Type): typeof StorefrontInventoryOnHandSchema.Type => ({
  items: answer.items.map((item) => ({
    positions: (item.positions ?? []).map(({ onHand, stockLocation }) => {
      const quantity = quantityOf(onHand);
      return quantity === null
        ? { locationName: stockLocation.displayName }
        : { locationName: stockLocation.displayName, quantity };
    }),
    variantId: item.variantRef.resourceId,
  })),
});

/** An image Catalog does not serve stays hidden; any other refusal leaves it unavailable. */
const mediaCause = ownerReadCause({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' }, unavailable);

/** An on-hand read Inventory refuses is not permitted, never read again; an owner outage is (`RETRY_READ`). */
const inventoryOnHandCause = ownerReadCause({ code: 'STOREFRONT_NOT_PERMITTED' }, unavailable);

/** A market catalog the owner does not grant is not permitted; an owner outage is read again (`RETRY_READ`). */
const marketCatalogCause = ownerReadCause({ code: 'STOREFRONT_NOT_PERMITTED' }, unavailable);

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

/** The warehouses of the requested Catalog Variants of the storefront's own Tenant: refs are built from its Tenant. */
const inventoryOnHand = (
  { payload }: { readonly payload: StorefrontInventoryOnHandQuestion },
  channel: StorefrontChannelRequestContext,
) =>
  callStorefrontOwner(
    channel,
    ownerJson(channel, {
      answer: ownerAnswerSchema,
      body: {
        customerConfigurationId: payload.customerConfigurationId,
        variantRefs: payload.variantIds.map((resourceId: string) => ({
          moduleId: 'commerce.catalog',
          resourceId,
          resourceType: 'commerce.catalog.variant',
          tenantId: channel.tenantId,
        })),
      },
      method: 'POST',
      owner: INVENTORY,
      path: '/reads/catalog-variant-on-hand-page',
    }),
    inventoryOnHandCause,
  ).pipe(Effect.map(inventoryAnswer));

export const storefrontCatalogReadsChannelIngressLive = HttpApiBuilder.group(
  commerceStorefrontApiApi,
  'storefront-catalog-reads',
  (handlers) =>
    handlers
      .handle(
        'market-catalog',
        publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-catalog-reads.market-catalog' }, marketCatalog),
      )
      .handle('media', publicRead({ channels: ['B2C', 'B2B'], routeKey: 'storefront-catalog-reads.media' }, media))
      .handle(
        'inventory-on-hand',
        publicRead(
          { channels: ['B2C', 'B2B'], routeKey: 'storefront-catalog-reads.inventory-on-hand' },
          inventoryOnHand,
        ),
      ),
).pipe(
  Layer.provide(storefrontChannelBoundaryLive(storefrontCatalogReadsChannelEntrypoint)),
  Layer.provide(FetchHttpClient.layer),
);
