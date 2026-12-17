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

import { LocalizedProductQuerySchema, LocalizedProductResponseSchema } from './host-bindings.ts';
import { localizedRead } from './contents.ts';
import {
  StorefrontProductsListQuerySchema,
  StorefrontProductsListResponseSchema,
  StorefrontProductsDetailParamsSchema,
  StorefrontProductsDetailQuerySchema,
  StorefrontProductsDetailResponseSchema,
  StorefrontProductVariantParamsSchema,
  StorefrontProductVariantPurchaseQuerySchema,
  StorefrontProductVariantPriceResponseSchema,
  StorefrontProductVariantAvailabilityResponseSchema,
} from './product-model.ts';

export {
  STOREFRONT_PRODUCT_PAGE_MAXIMUM,
  STOREFRONT_PRODUCT_PAGE_DEFAULT,
  STOREFRONT_PRODUCT_VARIANT_MAXIMUM,
  storefrontPurchaseSelectors,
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
const productsEndpoints = [
  HttpApiEndpoint.get('localized', '/storefront/v1/product-details', {
    error: storefrontProblemSchemas,
    query: LocalizedProductQuerySchema,
    success: LocalizedProductResponseSchema,
  }),
  HttpApiEndpoint.get('list', '/storefront/v1/products', {
    error: storefrontProblemSchemas,
    query: StorefrontProductsListQuerySchema,
    success: StorefrontProductsListResponseSchema,
  }),
  HttpApiEndpoint.get('detail', '/storefront/v1/products/:productId', {
    error: storefrontProblemSchemas,
    params: StorefrontProductsDetailParamsSchema,
    query: StorefrontProductsDetailQuerySchema,
    success: StorefrontProductsDetailResponseSchema,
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
        detail: publicRead({
          audience: anonymousVisitor,
          errorCodes: [...anonymousProductCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
          ownerOperations: [PRODUCT_VISIBILITY, CATALOG_PRODUCT_DETAIL],
          positive: [apiContextTest('ID-05', 'RD-01', 'RD-02')],
          purpose:
            'One Product an anonymous visitor of the storefront may see, with its recorded Variants. A hidden and an absent Product answer the same refusal.',
        }),
        list: publicRead({
          audience: anonymousVisitor,
          errorCodes: anonymousProductCodes,
          ownerOperations: [CATALOG_PRODUCT_PAGE, PRODUCT_LISTING, STOREFRONT_APPLICATION_HOSTS],
          positive: [apiContextTest('ID-05', 'RD-01', 'RD-02'), composed('identity', 'ID-02')],
          purpose:
            'The Products of one page that an anonymous visitor of the storefront may see. Never a complete or counted set. A page is full or the last one; when the bounded candidate scan of a request ends before either is proven, the whole request is the declared retryable error PRODUCT_DATA_UNAVAILABLE, without Products or a cursor.',
        }),
        localized: localizedRead(
          'Read a localized product by host and path or by host, language and product:UUID. Returns the visible product and variants. Use variantId for an exact selection or hintVariantId for a navigation hint. Include quantity with the exact variant for public price and availability in its unit. Optional productUses accepts up to eight comma-separated TENANT:key, CHANNEL:key or STOREFRONT:key pairs. Only verified notes are included. Supply marketId and sellingLegalEntityId together when needed. Returns canonical and verified alternate URLs or a routing outcome. Set includeHomepage=true for an optional homepage breadcrumb verified against homepageUses at the same routing revision.',
          [STOREFRONT_PURCHASING_CONTEXT, QUANTITY_PREPARATION, PRICING_DECISION, CURRENT_AVAILABILITY],
        ),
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
