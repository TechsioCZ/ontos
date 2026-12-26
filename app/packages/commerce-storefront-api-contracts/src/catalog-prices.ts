import { Schema } from 'effect';
import { HttpApiEndpoint } from 'effect/http-api';

import {
  anonymousProductCodes,
  CATALOG_TAX_CATEGORY,
  edgeTest,
  PRODUCT_LISTING,
  PUBLIC_GROSS_PRICE,
  PUBLIC_OFFER_PRICE,
  publicRead,
  QUANTITY_PREPARATION,
  STOREFRONT_PURCHASING_CONTEXT,
} from './endpoint-facts.ts';
import { portalAnswer, portalOperations, portalReadCodes } from './portal-realm.ts';
import { StorefrontCurrencyCodeSchema, StorefrontExactQuantitySchema, StorefrontPriceSchema } from './price.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontPurchaseSelectors } from './product-model.ts';

/** Each exact display price still requires its own visibility, quantity and Tax proofs. */
export const STOREFRONT_PRICE_PAGE_MAXIMUM = 30;
const { locale, marketId, productId, unitId, variantId } = storefrontPurchaseSelectors;
const selection = { productId, unitId, variantId };
const amount = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,28})(?:\.\d{1,9})?$/u));

export const StorefrontCatalogPricesQuestionSchema = Schema.Struct({
  /** Require the portal's own adjudication. Never turn a lost session into a public quote. */
  customer: Schema.Boolean,
  items: Schema.Array(Schema.Struct(selection)).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(STOREFRONT_PRICE_PAGE_MAXIMUM),
    Schema.makeFilter(
      (items) => new Set(items.map((item) => item.variantId)).size === items.length || 'Each Variant is priced once',
    ),
  ),
  locale,
  marketId,
});
export type StorefrontCatalogPricesQuestion = typeof StorefrontCatalogPricesQuestionSchema.Type;

/** Amounts are for one loose Unit, in the Market's Purchase Currency. Only the public price carries Tax evidence. */
const item = Schema.Union([
  Schema.Struct({ ...selection, outcome: Schema.Literals(['NO_PRICE', 'UNAVAILABLE']) }),
  Schema.Struct({
    ...selection,
    baseNetAmount: amount,
    display: StorefrontPriceSchema,
    group: Schema.optionalKey(
      Schema.Struct({
        netAmount: amount,
        priceGroupId: Schema.toEncoded(Schema.String.check(Schema.isUUID()).pipe(Schema.brand('PriceGroupId'))),
      }),
    ),
    outcome: Schema.Literal('PRICED'),
    tiers: Schema.Array(Schema.Struct({ netAmount: amount, thresholdQuantity: StorefrontExactQuantitySchema })),
  }),
]);
export const StorefrontCatalogPricesSchema = Schema.Struct({
  currencyCode: StorefrontCurrencyCodeSchema,
  /** Present, including zero, only for a portal-admitted customer. */
  dealerDiscountBps: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 9999, minimum: 0 }))),
  items: Schema.Array(item).check(Schema.isMinLength(1), Schema.isMaxLength(STOREFRONT_PRICE_PAGE_MAXIMUM)),
  marketId,
});
export type StorefrontCatalogPrices = typeof StorefrontCatalogPricesSchema.Type;

export const catalogPricesEndpoint = HttpApiEndpoint.post('prices', '/storefront/v1/catalog-reads/prices', {
  error: storefrontProblemSchemas,
  payload: StorefrontCatalogPricesQuestionSchema,
  success: portalAnswer(StorefrontCatalogPricesSchema),
});

export const catalogPricesFacts = publicRead({
  audience: { actors: ['guest', 'portal'], channels: ['B2C'] },
  errorCodes: [...new Set([...anonymousProductCodes, ...portalReadCodes]), 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
  negative: [edgeTest('catalog-prices', 'ID-03', 'RD-08')],
  ownerOperations: [
    PRODUCT_LISTING,
    'commerce.catalog.api.product-page',
    STOREFRONT_PURCHASING_CONTEXT,
    portalOperations.catalogPagePrices,
    QUANTITY_PREPARATION,
    CATALOG_TAX_CATEGORY,
    PUBLIC_OFFER_PRICE,
    PUBLIC_GROSS_PRICE,
  ],
  positive: [edgeTest('catalog-prices', 'RD-04')],
  purpose:
    'Display prices for up to 30 visible Variants in one Market, in request order. Hidden and absent Products are indistinguishable and never priced. With customer=true the portal must prove Ontos-Customer-Session; the account rate is separate from the net amounts. No order commitment.',
});
