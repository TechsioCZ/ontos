import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import {
  CATALOG_PRODUCT_DETAIL,
  composed,
  CUSTOMER_PURCHASING_CONTEXT,
  customerRead,
  customerReadCodes,
  PRICING_DECISION,
  PRICING_STOREFRONT_API_ADOPTION,
  PRODUCT_VISIBILITY,
  QUANTITY_PREPARATION,
  retail,
  retailGates,
  STOREFRONT_PURCHASING_CONTEXT,
} from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { StorefrontNoticesSchema } from './notices.ts';
import { StorefrontPriceSchema } from './price.ts';
import { StorefrontPriceProvenanceSchema } from './provenance.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { StorefrontProductVariantPurchaseQuerySchema, storefrontPurchaseSelectors } from './products.ts';
import { StorefrontSelectorSchema } from './retail-address.ts';

const { productId, variantId } = storefrontPurchaseSelectors;

const StorefrontRetailProductPriceReadParamsSchema = Schema.Struct({
  productId,
  profileId: StorefrontSelectorSchema,
  variantId,
});
/** The exact purchase asked about, with the anonymous price's own selectors; an undeclared one is refused. */
export const StorefrontRetailProductPriceReadQuerySchema = StorefrontProductVariantPurchaseQuerySchema;
export type StorefrontRetailProductPriceReadQuery = typeof StorefrontRetailProductPriceReadQuerySchema.Type;

/**
 * The signed-in customer's own display price of one exact purchase (ADR-0036), only for a Product the public visibility
 * context shows. Without a Current Pricing decision there is no amount.
 */
export const StorefrontRetailProductPriceReadResponseSchema = Schema.Struct({
  channel: Schema.Literal('B2C'),
  notices: StorefrontNoticesSchema,
  price: StorefrontPriceSchema,
  productId,
  profileId: StorefrontSelectorSchema,
  /** The owner capability each component of this answer comes from; none is named for a price no owner stated. */
  provenance: StorefrontPriceProvenanceSchema,
  visibilityContext: Schema.Literal('PUBLIC'),
});
export type StorefrontRetailProductPriceReadResponse = typeof StorefrontRetailProductPriceReadResponseSchema.Type;

const retailProductPriceEndpoints = [
  HttpApiEndpoint.get(
    'read',
    '/storefront/v1/retail-profiles/:profileId/products/:productId/variants/:variantId/price',
    {
      error: storefrontProblemSchemas,
      params: StorefrontRetailProductPriceReadParamsSchema,
      query: StorefrontRetailProductPriceReadQuerySchema,
      success: StorefrontRetailProductPriceReadResponseSchema,
    },
  ),
] as const;

export const RetailProductPriceChannelApi = HttpApi.make('RetailProductPriceChannelApi').add(
  HttpApiGroup.make('retail-product-price')
    .add(...retailProductPriceEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(retailProductPriceEndpoints, {
        read: customerRead({
          audience: retail,
          errorCodes: [
            ...customerReadCodes,
            'ASSORTMENT_VERIFICATION_UNAVAILABLE',
            'MARKET_SELECTION_REQUIRED',
            'MARKET_UNAVAILABLE_FOR_SELECTION',
            'PRODUCT_DATA_UNAVAILABLE',
            'PRODUCT_NOT_FOUND_OR_VISIBLE',
          ],
          ownerIssues: [...retailGates, PRICING_STOREFRONT_API_ADOPTION],
          ownerOperations: [
            PRODUCT_VISIBILITY,
            CATALOG_PRODUCT_DETAIL,
            STOREFRONT_PURCHASING_CONTEXT,
            CUSTOMER_PURCHASING_CONTEXT,
            QUANTITY_PREPARATION,
            PRICING_DECISION,
          ],
          permission:
            'As the customer: commerce.customer-context.customer-purchasing-context.read with retail.profile.read on the named profile, and commerce.pricing.decision.read. The other owner reads are the storefront workload’s',
          positive: [composed('price', 'ID-06', 'RD-04')],
          profile: false,
          purpose:
            'The signed-in Retail customer’s own display price of one exact purchase of a Variant, only for a Product the public visibility context shows. A customer with an assigned price group has no amount, never a general price. No B2B price is published.',
        }),
      }),
    ),
);
