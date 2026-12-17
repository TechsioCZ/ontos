import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import {
  STOREFRONT_APPLICATION_HOSTS,
  anonymousProductCodes,
  anonymousVisitor,
  apiContextTest,
  CATALOG_PRODUCT_DETAIL,
  CATALOG_PRODUCT_PAGE,
  composed,
  CURRENT_AVAILABILITY,
  PRICING_DECISION,
  PRODUCT_LISTING,
  PRODUCT_VISIBILITY,
  publicRead,
  QUANTITY_PREPARATION,
  STOREFRONT_PURCHASING_CONTEXT,
  waitingProductComponents,
} from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { storefrontProblemSchemas } from './problems.ts';

import {
  StorefrontResourceUrlFields,
  LocalizedProductQuerySchema,
  LocalizedProductResponseSchema,
  localizedSelectors,
  StorefrontPublicPathSchema,
} from './host-bindings.ts';
import { localizedRead } from './contents.ts';
import {
  StorefrontProductsListQuerySchema,
  StorefrontProductsListResponseSchema,
  storefrontPurchaseSelectors,
  StorefrontProductsDetailQuerySchema,
  StorefrontProductsDetailResponseSchema,
  StorefrontProductVariantParamsSchema,
  StorefrontProductVariantPurchaseQuerySchema,
  StorefrontProductVariantPriceResponseSchema,
  StorefrontProductVariantAvailabilityResponseSchema,
  storefrontVariantAxesCheck,
} from './product-model.ts';

export {
  STOREFRONT_PRODUCT_PAGE_MAXIMUM,
  STOREFRONT_PRODUCT_PAGE_DEFAULT,
  STOREFRONT_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM,
  STOREFRONT_PRODUCT_VARIANT_AXIS_MAXIMUM,
  STOREFRONT_PRODUCT_VARIANT_MAXIMUM,
  storefrontPurchaseSelectors,
  storefrontVariantAxesDescribeVariants,
  StorefrontVariantAxisSchema,
  type StorefrontVariantAxis,
  StorefrontVariantAxisValueItemSchema,
  type StorefrontVariantAxisValueItem,
  StorefrontProductsListQuerySchema,
  type StorefrontProductsListQuery,
  ProductDestinationSchema,
  type StorefrontProduct,
  StorefrontProductsListResponseSchema,
  type StorefrontProductsListResponse,
  StorefrontProductsDetailQuerySchema,
  type StorefrontProductsDetailQuery,
  StorefrontProductsDetailResponseSchema,
  type StorefrontProductsDetailResponse,
  StorefrontProductVariantPurchaseQuerySchema,
  type StorefrontProductVariantPurchaseQuery,
  type StorefrontProductAvailability,
  StorefrontProductVariantAvailabilityResponseSchema,
  type StorefrontProductVariantAvailabilityResponse,
  StorefrontProductVariantPriceResponseSchema,
  type StorefrontProductVariantPriceResponse,
} from './product-model.ts';
export const StorefrontProductDetailParamsSchema = Schema.Struct({
  productId: Schema.Union([storefrontPurchaseSelectors.productId, StorefrontPublicPathSchema]),
});
export type StorefrontProductDetailParams = typeof StorefrontProductDetailParamsSchema.Type;

const productQuery = LocalizedProductQuerySchema.fields;
export const StorefrontProductDetailInputSchema = Schema.Struct({
  ...localizedSelectors,
  hintVariantId: productQuery.hintVariantId,
  language: productQuery.language,
  locale: Schema.optionalKey(StorefrontProductsDetailQuerySchema.fields.locale),
  marketId: productQuery.marketId,
  productUses: productQuery.productUses,
  quantity: productQuery.quantity,
  variantId: productQuery.variantId,
}).check(
  Schema.makeFilter((input) =>
    input.host === undefined
      ? input.locale !== undefined &&
        input.language === undefined &&
        input.variantId === undefined &&
        input.hintVariantId === undefined &&
        input.quantity === undefined &&
        input.productUses === undefined &&
        input.sellingLegalEntityId === undefined &&
        input.includeHomepage === undefined &&
        input.homepageUses === undefined
      : input.locale === undefined,
  ),
);
export type StorefrontProductDetailInput = typeof StorefrontProductDetailInputSchema.Type;
export const StorefrontProductDetailResultSchema = Schema.Union([
  Schema.Struct({ ...StorefrontProductsDetailResponseSchema.fields, ...StorefrontResourceUrlFields }).check(
    storefrontVariantAxesCheck,
  ),
  LocalizedProductResponseSchema,
]);
export type StorefrontProductDetailResult = typeof StorefrontProductDetailResultSchema.Type;

const productsEndpoints = [
  HttpApiEndpoint.get('list', '/storefront/v1/products', {
    error: storefrontProblemSchemas,
    query: StorefrontProductsListQuerySchema,
    success: StorefrontProductsListResponseSchema,
  }),
  HttpApiEndpoint.get('detail', '/storefront/v1/products/:productId', {
    error: storefrontProblemSchemas,
    params: StorefrontProductDetailParamsSchema,
    query: StorefrontProductDetailInputSchema,
    success: StorefrontProductDetailResultSchema,
  }),
  HttpApiEndpoint.get('price', '/storefront/v1/products/:productId/variants/:variantId/price', {
    error: storefrontProblemSchemas,
    params: StorefrontProductVariantParamsSchema,
    query: StorefrontProductVariantPurchaseQuerySchema,
    success: StorefrontProductVariantPriceResponseSchema,
  }),
  HttpApiEndpoint.get('availability', '/storefront/v1/products/:productId/variants/:variantId/availability', {
    error: storefrontProblemSchemas,
    params: StorefrontProductVariantParamsSchema,
    query: StorefrontProductVariantPurchaseQuerySchema,
    success: StorefrontProductVariantAvailabilityResponseSchema,
  }),
] as const;

export const ProductsChannelApi = HttpApi.make('ProductsChannelApi').add(
  HttpApiGroup.make('products')
    .add(...productsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(productsEndpoints, {
        availability: publicRead({
          audience: anonymousVisitor,
          errorCodes: [...anonymousProductCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
          ownerOperations: [
            PRODUCT_VISIBILITY,
            CATALOG_PRODUCT_DETAIL,
            STOREFRONT_PURCHASING_CONTEXT,
            CURRENT_AVAILABILITY,
          ],
          positive: [composed('availability', 'RD-05')],
          purpose:
            'The informational availability of one exact purchase of a Variant of a Product an anonymous visitor may see. It reserves nothing; an availability no owner could verify is INDETERMINATE with a notice, never a negative. A Variant the Product does not list is an invalid request.',
          waitingComponents: [waitingProductComponents.availability],
        }),
        detail: localizedRead(
          'Read a visible Product and its recorded Variants. Supply a Product UUID and locale, or supply host with either a percent-encoded public path in productId or a UUID and language. Hidden and missing Products are indistinguishable. Host reads return canonical and verified alternate URLs or a routing outcome. Supply marketId and sellingLegalEntityId together when needed. Use variantId for an exact selection or hintVariantId for a navigation hint. Include quantity with the exact variant for public price and availability in its unit. Optional productUses accepts up to eight comma-separated TENANT:key, CHANNEL:key or STOREFRONT:key pairs. Only verified notes are included. Set includeHomepage=true for an optional homepage breadcrumb verified against homepageUses at the same routing revision.',
          apiContextTest('ID-05', 'RD-01', 'RD-02'),
          [STOREFRONT_PURCHASING_CONTEXT, QUANTITY_PREPARATION, PRICING_DECISION, CURRENT_AVAILABILITY],
        ),
        list: publicRead({
          audience: anonymousVisitor,
          errorCodes: anonymousProductCodes,
          ownerOperations: [CATALOG_PRODUCT_PAGE, PRODUCT_LISTING, STOREFRONT_APPLICATION_HOSTS],
          positive: [apiContextTest('ID-05', 'RD-01', 'RD-02'), composed('identity', 'ID-02')],
          purpose:
            'The Products of one page that an anonymous visitor of the storefront may see. Never a complete or counted set. A page is full or the last one; when the bounded candidate scan of a request ends before either is proven, the whole request is the declared retryable error PRODUCT_DATA_UNAVAILABLE, without Products or a cursor.',
        }),
        price: publicRead({
          audience: anonymousVisitor,
          errorCodes: [...anonymousProductCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
          ownerOperations: [
            PRODUCT_VISIBILITY,
            CATALOG_PRODUCT_DETAIL,
            STOREFRONT_PURCHASING_CONTEXT,
            QUANTITY_PREPARATION,
            PRICING_DECISION,
          ],
          positive: [composed('price', 'ID-06', 'RD-04')],
          purpose:
            'The display price of one exact purchase of a Variant of a Product an anonymous visitor may see. A price no owner could verify has no amount and answers a notice; a Variant the Product does not list is an invalid request.',
          waitingComponents: [waitingProductComponents.price],
        }),
      }),
    ),
);
