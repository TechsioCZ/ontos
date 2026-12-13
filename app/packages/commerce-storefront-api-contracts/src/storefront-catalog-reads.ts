/**
 * Demo divergence (demo/sales-crm only): the demo storefronts' (AKROS, N1) reads of the Market Catalog and Catalog that
 * main's Storefront API answers otherwise (`markets.list`, `contents`). The demo storefronts still choose their market by
 * path locale from the current Market Catalog and serve the images of ERP-imported Catalog products themselves; each
 * answer holds only the fields they use, never an owner schema.
 */
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { edgeTest, publicRead } from './endpoint-facts.ts';
import type { StorefrontProblemCode } from './error-catalogue.ts';
import { storefrontProblemSchemas } from './problems.ts';

/** The Market Catalog's current markets and storefront associations. */
export const CURRENT_MARKET_CATALOG = 'commerce.market-catalog.api.current-market-catalog';
/** Catalog's governed delivery of one assigned Product image. */
export const CATALOG_MEDIA_CONTENT = 'commerce.catalog.api.catalog-media-content';

const TEST_FILE = 'storefront-catalog-reads';
const audience = { actors: ['guest'], channels: ['B2C', 'B2B'] } as const;
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const marketRef = Schema.Struct({ resourceId: Schema.toEncoded(text.pipe(Schema.brand('MarketId'))) });
const sellerRef = Schema.Struct({ resourceId: Schema.toEncoded(text.pipe(Schema.brand('SellingLegalEntityId'))) });
const storefrontRef = Schema.Struct({
  appId: Schema.toEncoded(text.pipe(Schema.brand('StorefrontAppId'))),
  tenantId: Schema.toEncoded(text.pipe(Schema.brand('TenantId'))),
});
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);
const period = Schema.Struct({ endsAt: Schema.optionalKey(instant), startsAt: instant });

/** The instant the market catalog is read at. */
export const StorefrontMarketCatalogQuestionSchema = Schema.Struct({ at: instant });
export type StorefrontMarketCatalogQuestion = typeof StorefrontMarketCatalogQuestionSchema.Type;

/** The current markets and storefront associations of the storefront's Tenant, with what a storefront chooses by. */
export const StorefrontMarketCatalogSchema = Schema.Struct({
  associations: Schema.Array(
    Schema.Struct({
      channel: Schema.Literals(['B2C', 'B2B']),
      effectivePeriod: period,
      marketRef,
      sellingLegalEntityRef: sellerRef,
      storefrontRef,
    }),
  ),
  markets: Schema.Array(
    Schema.Struct({
      effectivePeriod: period,
      jurisdictions: Schema.Array(
        Schema.Struct({
          code: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(40)),
          kind: Schema.Literals(['COUNTRY', 'REGION', 'JURISDICTION']),
        }),
      ),
      lifecycle: Schema.Literals(['ACTIVE', 'SUSPENDED', 'RETIRED']),
      marketCode: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
      marketRef,
      sellingLegalEntityRef: sellerRef,
      supportedLocales: Schema.Array(Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(35))),
    }),
  ),
});
export type StorefrontMarketCatalog = typeof StorefrontMarketCatalogSchema.Type;

/** One rendition of an image Catalog assigns to a Product of the storefront's Tenant. */
export const StorefrontCatalogMediaQuestionSchema = Schema.Struct({
  assetId: Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('MediaAssetId'))),
  productId: Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('CatalogProductId'))),
  rendition: Schema.Literals(['full', 'thumbnail']),
});
export type StorefrontCatalogMediaQuestion = typeof StorefrontCatalogMediaQuestionSchema.Type;

export const StorefrontCatalogMediaSchema = Schema.Struct({
  contentBase64: Schema.String,
  contentSha256: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  mimeType: Schema.String.check(Schema.isPattern(/^image\/[\da-z.+-]+$/u)),
});
export type StorefrontCatalogMedia = typeof StorefrontCatalogMediaSchema.Type;

const readCodes = [
  'AUTHORIZATION_UNAVAILABLE',
  'INTERNAL_ERROR',
  'ORIGIN_NOT_ALLOWED',
  'OWNER_SERVICE_TIMEOUT',
  'PRODUCT_DATA_UNAVAILABLE',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'STOREFRONT_CHANNEL_FORBIDDEN',
  'STOREFRONT_CONFIGURATION_UNAVAILABLE',
  'STOREFRONT_NOT_CURRENT',
  'STOREFRONT_NOT_PERMITTED',
] as const satisfies readonly StorefrontProblemCode[];

const storefrontCatalogReadsEndpoints = [
  HttpApiEndpoint.post('market-catalog', '/storefront/v1/catalog-reads/market-catalog', {
    error: storefrontProblemSchemas,
    payload: StorefrontMarketCatalogQuestionSchema,
    success: StorefrontMarketCatalogSchema,
  }),
  HttpApiEndpoint.post('media', '/storefront/v1/catalog-reads/media', {
    error: storefrontProblemSchemas,
    payload: StorefrontCatalogMediaQuestionSchema,
    success: StorefrontCatalogMediaSchema,
  }),
] as const;

export const StorefrontCatalogReadsChannelApi = HttpApi.make('StorefrontCatalogReadsChannelApi').add(
  HttpApiGroup.make('storefront-catalog-reads')
    .add(...storefrontCatalogReadsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(storefrontCatalogReadsEndpoints, {
        'market-catalog': publicRead({
          audience,
          errorCodes: readCodes,
          negative: [edgeTest(TEST_FILE, 'ID-03', 'RD-08')],
          ownerOperations: [CURRENT_MARKET_CATALOG],
          positive: [edgeTest(TEST_FILE, 'RD-01')],
          purpose:
            'The Market Catalog’s markets and storefront associations of the storefront’s Tenant at `at`: each market’s code, lifecycle, validity, jurisdictions, supported locales (primary first) and seller, and each association’s storefront, seller, Channel and validity. The storefront chooses its market from them by path locale.',
        }),
        media: publicRead({
          audience,
          errorCodes: [...readCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
          negative: [edgeTest(TEST_FILE, 'ID-03', 'RD-08')],
          ownerOperations: [CATALOG_MEDIA_CONTENT],
          positive: [edgeTest(TEST_FILE, 'RD-02')],
          purpose:
            'One rendition of an image Catalog assigns to a Product of the storefront’s Tenant, as base64 with its SHA-256 and media type; `404` `PRODUCT_NOT_FOUND_OR_VISIBLE` when Catalog does not serve it (removed, retired). Catalog records every delivery.',
        }),
      }),
    ),
);
