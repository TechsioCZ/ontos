import { Schema } from 'effect';
import { HttpApiEndpoint } from 'effect/http-api';
import {
  anonymousProductCodes,
  anonymousVisitor,
  edgeTest,
  PRODUCT_LISTING,
  publicRead,
  STOREFRONT_APPLICATION_HOSTS,
} from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';
import {
  ProductDestinationSchema,
  STOREFRONT_PRODUCT_VARIANT_MAXIMUM,
  storefrontPurchaseSelectors,
} from './product-model.ts';

const { locale, marketId, productId, unitId, variantId } = storefrontPurchaseSelectors;
const uuid = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const categoryId = Schema.toEncoded(uuid.pipe(Schema.brand('CategoryId')));
const assetId = Schema.toEncoded(uuid.pipe(Schema.brand('MediaAssetId')));
export const STOREFRONT_PRODUCT_FACTS_MAXIMUM = 24;
export const StorefrontProductFactsQuestionSchema = Schema.Struct({
  locale,
  marketId,
  productIds: Schema.Array(productId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(STOREFRONT_PRODUCT_FACTS_MAXIMUM),
    Schema.makeFilter((ids) => new Set(ids).size === ids.length),
  ),
});
export type StorefrontProductFactsQuestion = typeof StorefrontProductFactsQuestionSchema.Type;

const variant = Schema.Struct({
  description: Schema.optionalKey(Schema.NonEmptyString),
  name: Schema.optionalKey(Schema.NonEmptyString),
  sku: Schema.optionalKey(Schema.NonEmptyString),
  unit: Schema.optionalKey(Schema.Struct({ label: Schema.NonEmptyString, unitId })),
  variantId,
});
const product = Schema.Struct({
  categoryIds: Schema.Array(categoryId),
  description: Schema.optionalKey(Schema.NonEmptyString),
  imageAssetIds: Schema.Array(assetId),
  name: Schema.NonEmptyString,
  productId,
  url: Schema.optionalKey(ProductDestinationSchema.fields.url),
  variants: Schema.Array(variant).check(Schema.isMaxLength(STOREFRONT_PRODUCT_VARIANT_MAXIMUM)),
});
export const StorefrontProductFactsSchema = Schema.Struct({
  categories: Schema.Array(
    Schema.Struct({ categoryId, name: Schema.NonEmptyString, parentId: Schema.optionalKey(categoryId) }),
  ),
  items: Schema.Array(product).check(Schema.isMaxLength(STOREFRONT_PRODUCT_FACTS_MAXIMUM)),
  locale,
  marketId,
});
export type StorefrontProductFacts = typeof StorefrontProductFactsSchema.Type;

export const productFactsEndpoint = HttpApiEndpoint.post(
  'product-facts',
  '/storefront/v1/catalog-reads/product-facts',
  {
    error: storefrontProblemSchemas,
    payload: StorefrontProductFactsQuestionSchema,
    success: StorefrontProductFactsSchema,
  },
);
export const productFacts = publicRead({
  audience: anonymousVisitor,
  errorCodes: anonymousProductCodes,
  negative: [edgeTest('catalog-product-facts', 'ID-03', 'RD-08')],
  ownerOperations: [PRODUCT_LISTING, 'commerce.catalog.api.product-page', STOREFRONT_APPLICATION_HOSTS],
  positive: [edgeTest('catalog-product-facts', 'RD-02')],
  purpose:
    'Current B2C facts for up to 24 exact Product ids in request order. Only visible, ACTIVE, Catalog-ready Products named in this locale, their active Variants, assigned image ids, displayable category branches and verified public links. No offer, price, stock or staff inventory.',
});
