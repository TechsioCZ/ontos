import { Schema } from 'effect';
import { HttpApiEndpoint } from 'effect/http-api';

import {
  anonymousProductCodes,
  anonymousVisitor,
  CURRENT_AVAILABILITY_SET,
  edgeTest,
  PRODUCT_LISTING,
  publicRead,
  STOREFRONT_PURCHASING_CONTEXT,
} from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontPurchaseSelectors } from './product-model.ts';

/** One Availability set, for plain Variants in their own Units, not packages. */
export const STOREFRONT_STOCK_MAXIMUM = 30;
const { marketId, productId, unitId, variantId } = storefrontPurchaseSelectors;
const selection = { productId, unitId, variantId };
const amount = Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/u));

export const StorefrontCatalogStockQuestionSchema = Schema.Struct({
  items: Schema.Array(Schema.Struct(selection)).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(STOREFRONT_STOCK_MAXIMUM),
    Schema.makeFilter((items) => new Set(items.map((item) => item.variantId)).size === items.length),
  ),
  marketId,
});
export type StorefrontCatalogStockQuestion = typeof StorefrontCatalogStockQuestionSchema.Type;

export const StorefrontCatalogStockSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({ ...selection, state: Schema.Literal('UNKNOWN') }),
      Schema.Struct({ ...selection, amount, state: Schema.Literals(['IN_STOCK', 'OUT_OF_STOCK']) }),
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(STOREFRONT_STOCK_MAXIMUM)),
  marketId,
});
export type StorefrontCatalogStock = typeof StorefrontCatalogStockSchema.Type;

export const catalogStockEndpoint = HttpApiEndpoint.post('stock', '/storefront/v1/catalog-reads/stock', {
  error: storefrontProblemSchemas,
  payload: StorefrontCatalogStockQuestionSchema,
  success: StorefrontCatalogStockSchema,
});

export const catalogStockFacts = publicRead({
  audience: anonymousVisitor,
  errorCodes: anonymousProductCodes,
  negative: [edgeTest('catalog-stock', 'ID-03', 'RD-08')],
  ownerOperations: [PRODUCT_LISTING, STOREFRONT_PURCHASING_CONTEXT, CURRENT_AVAILABILITY_SET],
  positive: [edgeTest('catalog-stock', 'RD-05')],
  purpose:
    'Current informational stock for up to 30 distinct Variants in the selected B2C Market, in request order. Availability states a reusable amount in the requested Unit only when proven. Hidden, absent and unverified selections are UNKNOWN without an amount. No reservation or purchase promise.',
});
