import { ConfirmGtinPayloadSchema } from '@app/catalog/api/confirm-gtin-action';
import { SetVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/set-variant-localized-facts-action';
import { CatalogSourceCorrelationSchema } from '@app/catalog/domain/catalog-source-correlation';
import {
  ProductDescriptionSchema,
  ProductNameSchema,
  ProductRevisionSchema,
  ProductUuidSchema,
  ProductVariantLifecycleSchema,
} from '@app/catalog/domain/product';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';

import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import { SymmyPriceGroupRefSchema } from './symmy-price-batch.ts';
import { SymmyGtinCandidateJsonSchema } from './symmy-gtin-candidate.ts';

const price = DefinePricePayloadSchema.fields;
const identity = price.identityKey.fields;
const localized = SetVariantLocalizedFactsPayloadSchema.fields;

/** An item holds at most thirty-two effects. */
export const SYMMY_PRODUCT_MAX_EFFECTS = 32;
// A plain literal: the published contract check refuses a computed text, so the limit is not repeated here.
export const SYMMY_PRODUCT_PLAN_LIMIT_REASON =
  'The Product batch exceeds the enrolled route capacity of 32 owner effects per plan item or the plan item limit of one request. Split the batch or reduce its variants, localized values or prices.';

export class SymmyProductPlanLimitError extends Schema.TaggedError<SymmyProductPlanLimitError>()(
  'SymmyProductPlanLimitError',
  { reason: Schema.Literal(SYMMY_PRODUCT_PLAN_LIMIT_REASON) },
) {}

/** The reason and the evidence stem every Symmy product write states. The caller never supplies them. */
export const SYMMY_PRODUCT_REASON = 'Symmy product import';

/**
 * The public product fields no Symmy intent can write. Each one is reported as an unsupported branch of the
 * product item instead of being dropped; one kind stands for every field of its group.
 */
export const SymmyProductHintKindSchema = Schema.Literals([
  'AttributeHint',
  'MediaHint',
  'VariantUpdateHint',
  'DescriptiveHint',
  'ClassificationHint',
]);
export type SymmyProductHintKind = typeof SymmyProductHintKindSchema.Type;

const ProductLifecycleSchema = Schema.Literals(['DRAFT', 'ACTIVE', 'RETIRED']);
const identifierValue = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/** The ERP key that names a product or a variant: the grouping code of the stock cards, or a card's own code. */
const SymmyProductIdentifierSchema = Schema.Struct({ type: Schema.Literal('sku'), value: identifierValue });

const SymmyProductLocalizedSchema = Schema.Struct({
  description: localized.facts.fields.description,
  locale: localized.locale,
  name: localized.facts.fields.name,
}).check(
  Schema.makeFilter(
    ({ description, name }) => description !== undefined || name !== undefined || 'A localized text needs a value',
  ),
);

/** A price of a variant. Whatever the body leaves out, the route enrollment supplies or the price is reported. */
const SymmyProductPriceSchema = Schema.Struct({
  amount: price.monetaryAmount.fields.amount,
  commercialScope: Schema.optionalKey(
    Schema.Struct({
      channelId: Schema.optionalKey(identity.commercialScope.fields.channelId),
      marketId: Schema.optionalKey(identity.commercialScope.fields.marketId),
      sellingLegalEntityId: Schema.optionalKey(identity.commercialScope.fields.sellingLegalEntityId),
    }),
  ),
  currencyCode: price.monetaryAmount.fields.currencyCode,
  effectiveFrom: Schema.optionalKey(price.effectiveFrom),
  priceGroupCode: Schema.optionalKey(identifierValue),
  unitBasis: Schema.optionalKey(identity.unitBasis),
});

const SymmyProductVariantSchema = Schema.Struct({
  gtin: Schema.optionalKey(
    Schema.Struct({
      candidateJson: SymmyGtinCandidateJsonSchema,
      effectiveAt: ConfirmGtinPayloadSchema.fields.effectiveAt,
    }),
  ),
  identifier: SymmyProductIdentifierSchema,
  lifecycle: Schema.optionalKey(ProductVariantLifecycleSchema),
  localized: Schema.Array(SymmyProductLocalizedSchema),
  prices: Schema.Array(SymmyProductPriceSchema),
});

/**
 * One public product as the owner admission receives it, with every field no intent can write already named in
 * `unsupported`. The first variant is the initial variant, created together with the product.
 */
export const SymmyProductRowSchema = Schema.Struct({
  categories: Schema.optionalKey(
    Schema.Array(ProductCategoryRefSchema).check(
      Schema.makeFilter(
        (refs) =>
          new Set(refs.map(({ resourceId }) => resourceId)).size === refs.length || 'Category refs must be distinct',
      ),
    ),
  ),
  description: Schema.optionalKey(ProductDescriptionSchema),
  identifier: SymmyProductIdentifierSchema,
  lifecycle: Schema.optionalKey(ProductLifecycleSchema),
  name: ProductNameSchema,
  unsupported: Schema.Array(SymmyProductHintKindSchema).check(
    Schema.makeFilter(
      (kinds) => new Set(kinds).size === kinds.length || 'A product names each unsupported group at most once',
    ),
  ),
  variants: Schema.NonEmptyArray(SymmyProductVariantSchema),
});
export type SymmyProductRow = typeof SymmyProductRowSchema.Type;

interface SizedProduct {
  readonly categories?: readonly unknown[] | undefined;
  readonly lifecycle?: 'DRAFT' | 'ACTIVE' | 'RETIRED' | undefined;
  readonly variants: readonly {
    readonly gtin?: unknown;
    readonly localized?: readonly unknown[] | undefined;
    readonly prices?: readonly unknown[] | undefined;
  }[];
}

/**
 * What a product needs in a plan: a create (and an update for a lifecycle other than the created DRAFT), one
 * create per further variant, one text effect per localized text and one define per price. A source record
 * belongs to one item, so the product, each variant that has its own effects and each price is an item.
 */
export const symmyProductPlanSize = ({ categories, lifecycle, variants }: SizedProduct) => {
  const texts = variants.reduce((total, variant) => total + (variant.localized?.length ?? 0), 0);
  const prices = variants.reduce((total, variant) => total + (variant.prices?.length ?? 0), 0);
  const gtins = variants.filter((variant) => variant.gtin !== undefined).length;
  const variantItems = variants.filter(
    (variant, index) => index > 0 || (variant.localized?.length ?? 0) > 0 || variant.gtin !== undefined,
  ).length;
  return {
    effects:
      1 +
      (categories?.length ?? 0) +
      (lifecycle === 'ACTIVE' || lifecycle === 'RETIRED' ? 1 : 0) +
      (variants.length - 1) +
      texts +
      gtins +
      prices,
    items: 1 + variantItems + prices,
  };
};

/** Why a request cannot be planned, or undefined when it fits one plan. */
export const symmyProductBatchLimit = (products: readonly SizedProduct[]): string | undefined => {
  const sizes = products.map(symmyProductPlanSize);
  if (sizes.some(({ effects }) => effects > SYMMY_PRODUCT_MAX_EFFECTS)) {
    return `A product needs at most ${SYMMY_PRODUCT_MAX_EFFECTS} owner effects`;
  }
  return sizes.reduce((total, { items }) => total + items, 0) > SYMMY_BATCH_MAX_PLAN_ITEMS
    ? `A request needs at most ${SYMMY_BATCH_MAX_PLAN_ITEMS} plan items: its products, their variants with effects of their own and their prices`
    : undefined;
};

/**
 * The sizes of public products, whatever their other fields: the plan limit a request body is checked against
 * before it is mapped, so a request no plan can hold is refused at the decoder.
 */
export const SymmyProductPlanSizeSchema = Schema.Array(
  Schema.Struct({
    categories: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    lifecycle: Schema.optionalKey(ProductLifecycleSchema),
    variants: Schema.Array(
      Schema.Struct({
        gtin: Schema.optionalKey(Schema.Unknown),
        localized: Schema.optionalKey(Schema.Array(Schema.Unknown)),
        prices: Schema.optionalKey(Schema.Array(Schema.Unknown)),
      }),
    ),
  }),
).check(Schema.makeFilter((products) => symmyProductBatchLimit(products)));

export const SymmyProductRowsSchema = Schema.NonEmptyArray(SymmyProductRowSchema).check(
  Schema.makeFilter((products) => symmyProductBatchLimit(products)),
);
export type SymmyProductRows = typeof SymmyProductRowsSchema.Type;

/**
 * The price list each named price group code resolves to, read when the request arrives from the lists this
 * route's own source created. It is a fact of the route, never caller intent.
 */
export const SymmyProductPriceGroupFactsSchema = Schema.Array(
  Schema.Struct({ code: identifierValue, priceGroupRef: SymmyPriceGroupRefSchema }),
).check(Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS));
export type SymmyProductPriceGroupFacts = typeof SymmyProductPriceGroupFactsSchema.Type;

const sourceKey = CatalogSourceCorrelationSchema.fields;

/**
 * What Catalog holds for the products of one qualified source, read when the request arrives. They are facts of the
 * owner, never caller intent: a source record Catalog already holds keeps its ids, and every write to it is fenced
 * with these revisions. A product Catalog does not hold has no entry. `initialVariantId` is the Variant created with
 * the product, whatever order the body lists the variants in.
 */
export const SymmyProductCatalogFactsSchema = Schema.Struct({
  issuerId: sourceKey.issuerId,
  products: Schema.Array(
    Schema.Struct({
      createInvocationId: ProductUuidSchema,
      description: Schema.optionalKey(ProductDescriptionSchema),
      initialVariantId: ProductUuidSchema,
      lifecycle: ProductLifecycleSchema,
      name: Schema.optionalKey(ProductNameSchema),
      productRef: ProductRefSchema,
      recordId: sourceKey.recordId,
      revision: ProductRevisionSchema,
      variants: Schema.Array(
        Schema.Struct({
          lifecycle: ProductVariantLifecycleSchema,
          recordId: sourceKey.recordId,
          variantId: ProductUuidSchema,
        }),
      ),
    }),
  ).check(Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS)),
  recordNamespace: sourceKey.recordNamespace,
  routeScope: sourceKey.routeScope,
});
export type SymmyProductCatalogFacts = typeof SymmyProductCatalogFactsSchema.Type;
