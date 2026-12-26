import { Schema } from 'effect';
import { HttpApiEndpoint } from 'effect/http-api';
import { STOREFRONT_PRODUCT_FACTS_MAXIMUM, StorefrontProductFactsSchema } from './catalog-product-facts.ts';
import { anonymousProductCodes, anonymousVisitor, edgeTest, PRODUCT_LISTING, publicRead } from './endpoint-facts.ts';
import { storefrontProblemSchemas } from './problems.ts';
import { storefrontPurchaseSelectors } from './product-model.ts';

const { locale, marketId, productId, variantId } = storefrontPurchaseSelectors;
const product = StorefrontProductFactsSchema.fields.items.value.fields;
const { categoryId } = StorefrontProductFactsSchema.fields.categories.value.fields;
const key = Schema.String.check(Schema.isMaxLength(120), Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u));
const groupId = Schema.toEncoded(key.pipe(Schema.brand('ListingGroupId')));
const memberId = Schema.toEncoded(key.pipe(Schema.brand('ListingMemberId')));
const slug = Schema.String.check(Schema.isMaxLength(240), Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u));
const cursor = Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024), Schema.isPattern(/^[\w-]+$/u)));
const selection = Schema.Struct({ productId, variantId });
const limit = Schema.Int.check(Schema.isBetween({ maximum: STOREFRONT_PRODUCT_FACTS_MAXIMUM, minimum: 1 }));
export const StorefrontProductGroupsQuestionSchema = Schema.Struct({
  cursor,
  locale,
  marketId,
  selector: Schema.Union([
    Schema.Struct({ groupId, operation: Schema.Literal('ID') }),
    Schema.Struct({ operation: Schema.Literal('SLUG'), slug }),
    Schema.Struct({ categoryId: Schema.optionalKey(categoryId), limit, operation: Schema.Literal('PAGE') }),
    Schema.Struct({
      operation: Schema.Literal('MEMBERS'),
      selections: Schema.Array(selection).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(STOREFRONT_PRODUCT_FACTS_MAXIMUM),
        Schema.makeFilter((rows) => new Set(rows.map((row) => row.variantId)).size === rows.length),
      ),
    }),
  ]),
}).check(Schema.makeFilter((question) => question.selector.operation !== 'MEMBERS' || question.cursor === undefined));
export type StorefrontProductGroupsQuestion = typeof StorefrontProductGroupsQuestionSchema.Type;
const member = Schema.Struct({
  ...selection.fields,
  imageAssetIds: product.imageAssetIds,
  memberId,
  unit: product.variants.value.fields.unit,
});
const group = Schema.Struct({
  categoryIds: product.categoryIds,
  groupId,
  members: Schema.Array(member).check(Schema.isMinLength(1), Schema.isMaxLength(STOREFRONT_PRODUCT_FACTS_MAXIMUM)),
  name: Schema.NonEmptyString,
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  slug,
});
export const StorefrontProductGroupsSchema = Schema.Struct({
  categories: StorefrontProductFactsSchema.fields.categories,
  groups: Schema.Array(group).check(Schema.isMaxLength(STOREFRONT_PRODUCT_FACTS_MAXIMUM)),
  locale,
  marketId,
  nextCursor: cursor,
});
export type StorefrontProductGroups = typeof StorefrontProductGroupsSchema.Type;
export const productGroupsEndpoint = HttpApiEndpoint.post(
  'product-groups',
  '/storefront/v1/catalog-reads/product-groups',
  {
    error: storefrontProblemSchemas,
    payload: StorefrontProductGroupsQuestionSchema,
    success: StorefrontProductGroupsSchema,
  },
);
export const productGroups = publicRead({
  audience: anonymousVisitor,
  errorCodes: [...anonymousProductCodes, 'SEARCH_RESTART_REQUIRED'],
  negative: [edgeTest('catalog-product-groups', 'ID-03', 'RD-08')],
  ownerOperations: ['commerce.catalog.api.listing-groups', PRODUCT_LISTING, 'commerce.catalog.api.product-page'],
  positive: [edgeTest('catalog-product-groups', 'RD-02')],
  purpose:
    'B2C listing groups by ID or locale slug, by category in group id order (PAGE), or by ranked exact selections (MEMBERS). Only visible ACTIVE selections, their assigned images and displayable paths. A page scans at most 24 members. Follow nextCursor even after an empty page; combine fragments by group id and revision. SEARCH_RESTART_REQUIRED discards earlier pages. MEMBERS returns only the named selections, once per group in first visible match order.',
});
