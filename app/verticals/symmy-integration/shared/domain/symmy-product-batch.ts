import { ConfirmGtinPayloadSchema } from '@app/catalog/api/confirm-gtin-action';
import { ProductImportStateResponseSchema } from '@app/catalog/api/product-import-state';
import { ProductUnitsByCodeResponseSchema } from '@app/catalog/api/product-units-by-code';
import { SetProductSupplementaryFactsPayloadSchema } from '@app/catalog/api/set-product-supplementary-facts-action';
import { SetProductLocalizedFactsPayloadSchema } from '@app/catalog/api/set-product-localized-facts-action';
import { VariantGtinAssignmentsResponseSchema } from '@app/catalog/api/variant-gtin-assignments';
import { SetVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/set-variant-localized-facts-action';
import { CatalogSourceCorrelationSchema } from '@app/catalog/domain/catalog-source-correlation';
import {
  ProductDescriptionSchema,
  ProductNameSchema,
  ProductRevisionSchema,
  ProductUuidSchema,
  ProductVariantLifecycleSchema,
} from '@app/catalog/domain/product';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';

import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import { SymmyPriceGroupRefSchema } from './symmy-price-batch.ts';
import { amountWithVatNotLower } from './symmy-price-list-batch.ts';
import { SymmyGtinCandidateJsonSchema } from './symmy-gtin-candidate.ts';
import { SymmyProductImagesSchema } from './symmy-product-media.ts';
import { SymmyProductVisibleInSchema } from './symmy-product-visibility.ts';

const price = DefinePricePayloadSchema.fields;
const localized = SetVariantLocalizedFactsPayloadSchema.fields;

/** An item holds at most thirty-two effects. */
export const SYMMY_PRODUCT_MAX_EFFECTS = 32;
/**
 * The most localized texts one variant states. A variant's item then stays within its effects together with its
 * create or reactivation, its confirmation or retirement, its GTINs, its text removal, its Unit and its stock item.
 */
const variantTextLimit = 20;
const VARIANT_TEXT_LIMIT_REASON = 'A variant states at most 20 localized texts, one for each locale';

/**
 * The entity kind a route enrolls an operation under. A further variant writes its confirmation, Unit and stock item
 * from its own item with the operations the route enrolls for the products.
 */
export const symmyEnrollmentEntityKind = <Kind extends string>(
  entityKind: Kind,
  { entrypointKey }: { readonly entrypointKey: string },
): Kind | 'PRODUCT' =>
  entityKind === 'VARIANT' &&
  (entrypointKey === 'commerce.catalog.confirm-variant-combination' ||
    entrypointKey === 'commerce.catalog.set-product-unit-target-divisibility' ||
    entrypointKey === 'commerce.inventory.provision-source-stock-item')
    ? 'PRODUCT'
    : entityKind;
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

/** A price of a variant. The route enrollment supplies its channel, market, selling legal entity and unit basis. */
const SymmyProductPriceSchema = Schema.Struct({
  amount: price.monetaryAmount.fields.amount,
  amountWithVat: Schema.optionalKey(price.monetaryAmount.fields.amount),
  currencyCode: price.monetaryAmount.fields.currencyCode,
  effectiveFrom: Schema.optionalKey(price.effectiveFrom),
  priceGroupCode: Schema.optionalKey(identifierValue),
}).check(amountWithVatNotLower);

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

const supplementary = SetProductSupplementaryFactsPayloadSchema.fields;

/** The longest ERP measure unit code, category id and category list a product names. */
export const SYMMY_PRODUCT_UNIT_CODE_LENGTH = 80;
export const SYMMY_PRODUCT_CATEGORY_ID_LENGTH = 120;
export const SYMMY_PRODUCT_MAX_CATEGORIES = 50;

/** A measure unit is named by the ERP's own code, as Catalog stores codes: trimmed. */
export const SymmyProductUnitCodeSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SYMMY_PRODUCT_UNIT_CODE_LENGTH),
  Schema.isTrimmed(),
);

/** A decimal percentage such as `21` or `10.5`. */
export const SymmyVatRateSchema = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d?|100)(?:\.\d{1,4})?$/u));

/** A category as the ERP names it. */
export const SymmyErpCategoryIdSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(SYMMY_PRODUCT_CATEGORY_ID_LENGTH),
  Schema.isTrimmed(),
).pipe(Schema.brand('SymmyErpCategoryId'));

export const SymmyProductCategoryIdsSchema = Schema.Array(SymmyErpCategoryIdSchema).check(
  Schema.isMaxLength(SYMMY_PRODUCT_MAX_CATEGORIES),
  Schema.makeFilter((ids) => new Set(ids).size === ids.length || 'A product names each category once'),
);

/**
 * One public product as the owner admission receives it, with every field no intent can write already named in
 * `unsupported`. The first variant is the initial variant, created together with the product.
 */
export const SymmyProductRowSchema = Schema.Struct({
  categories: Schema.optionalKey(SymmyProductCategoryIdsSchema),
  description: Schema.optionalKey(ProductDescriptionSchema),
  identifier: SymmyProductIdentifierSchema,
  /** The gallery of the product, in display order; absent leaves its images alone. */
  images: Schema.optionalKey(SymmyProductImagesSchema),
  internalDescription: supplementary.internalDescription,
  lifecycle: Schema.optionalKey(ProductLifecycleSchema),
  name: ProductNameSchema,
  shortDescription: SetProductLocalizedFactsPayloadSchema.fields.facts.fields.shortDescription,
  unit: Schema.optionalKey(SymmyProductUnitCodeSchema),
  unsupported: Schema.Array(SymmyProductHintKindSchema).check(
    Schema.makeFilter(
      (kinds) => new Set(kinds).size === kinds.length || 'A product names each unsupported group at most once',
    ),
  ),
  variants: Schema.NonEmptyArray(SymmyProductVariantSchema),
  vatRate: Schema.optionalKey(SymmyVatRateSchema),
  /** The e-shops the product is offered in; absent leaves its visibility alone. */
  visibleIn: Schema.optionalKey(SymmyProductVisibleInSchema),
  volumeUnit: supplementary.volumeUnit,
  warrantyMonths: supplementary.warrantyMonths,
});
export type SymmyProductRow = typeof SymmyProductRowSchema.Type;

interface SizedProduct {
  readonly variants: readonly {
    readonly gtin?: unknown;
    readonly localized?: readonly { readonly locale: string }[] | undefined;
    readonly prices?: readonly unknown[] | undefined;
  }[];
}

/**
 * The plan items a product needs. A source record belongs to one item, so the product, each variant that has its own
 * effects and each price is an item. What a product item holds does not grow with its variants: every further
 * variant writes from its own item.
 */
export const symmyProductPlanItems = ({ variants }: SizedProduct) => {
  const prices = variants.reduce((total, variant) => total + (variant.prices?.length ?? 0), 0);
  const variantItems = variants.filter(
    (variant, index) => index > 0 || (variant.localized?.length ?? 0) > 0 || variant.gtin !== undefined,
  ).length;
  return 1 + variantItems + prices;
};

const statesTooManyTexts = ({ variants }: SizedProduct) =>
  variants.some(({ localized: stated = [] }) => {
    const locales = new Set(stated.map(({ locale }) => locale));
    return stated.length > variantTextLimit || locales.size !== stated.length;
  });

/** Why a request cannot be planned, or undefined when it fits one plan. */
export const symmyProductBatchLimit = (products: readonly SizedProduct[]): string | undefined => {
  if (products.some(statesTooManyTexts)) {
    return VARIANT_TEXT_LIMIT_REASON;
  }
  return products.reduce((total, product) => total + symmyProductPlanItems(product), 0) > SYMMY_BATCH_MAX_PLAN_ITEMS
    ? `A request needs at most ${SYMMY_BATCH_MAX_PLAN_ITEMS} plan items: its products, their variants with effects of their own and their prices`
    : undefined;
};

/**
 * The sizes of public products, whatever their other fields: the plan limit a request body is checked against
 * before it is mapped, so a request no plan can hold is refused at the decoder.
 */
export const SymmyProductPlanSizeSchema = Schema.Array(
  Schema.Struct({
    variants: Schema.Array(
      Schema.Struct({
        gtin: Schema.optionalKey(Schema.Unknown),
        localized: Schema.Struct({ locale: Schema.String }).pipe(Schema.Array, Schema.optionalKey),
        prices: Schema.Unknown.pipe(Schema.Array, Schema.optionalKey),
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
  /**
   * The assignments of the GTINs the request states, whichever Variant holds them; absent without a company route.
   */
  gtinCodes: Schema.optionalKey(VariantGtinAssignmentsResponseSchema.fields.assignments),
  issuerId: sourceKey.issuerId,
  products: Schema.Array(
    Schema.Struct({
      /** The direct Categories of the Product, whoever assigned them; absent when the route cannot read them. */
      categoryRefs: ProductCategoryRefSchema.pipe(Schema.Array, Schema.optionalKey),
      createInvocationId: ProductUuidSchema,
      description: Schema.optionalKey(ProductDescriptionSchema),
      /** The GTINs attributed to the Product's Variants, retired ones included; absent without a company route. */
      gtins: Schema.optionalKey(VariantGtinAssignmentsResponseSchema.fields.assignments),
      /** Everything a re-import compares with and fences its writes on; absent when the route does not read it. */
      importState: Schema.optionalKey(ProductImportStateResponseSchema),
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
  /** The ERP category ids of the request the categories route created; absent when that route is not enrolled. */
  categories: Schema.Struct({ categoryId: SymmyErpCategoryIdSchema, categoryRef: ProductCategoryRefSchema }).pipe(
    Schema.Array,
    Schema.optionalKey,
  ),
  recordNamespace: sourceKey.recordNamespace,
  routeScope: sourceKey.routeScope,
  /** The Catalog units the measure unit codes of the request name; a code Catalog does not know is absent. */
  units: Schema.optionalKey(ProductUnitsByCodeResponseSchema.fields.units),
});
export type SymmyProductCatalogFacts = typeof SymmyProductCatalogFactsSchema.Type;
