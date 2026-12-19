import { SetVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/set-variant-localized-facts-action';
import { ProductDescriptionSchema, ProductNameSchema } from '@app/catalog/domain/product';
import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { PriceNonNegativeDecimalSchema } from '@app/pricing-contracts/domain/price-definition';
import {
  SymmyGtinCandidateCodeSchema,
  SymmyProductPlanSizeSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

const text = (maximum: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));
const instant = Schema.DateTimeUtcFromString;

const localizedFacts = SetVariantLocalizedFactsPayloadSchema.fields;
const GtinSchema = Schema.Struct({ code: SymmyGtinCandidateCodeSchema, effectiveAt: instant });
/** The texts and the locale are the owner's own, so what Catalog cannot store is refused here with 400. */
const LocalizedSchema = Schema.Struct({
  description: localizedFacts.facts.fields.description,
  locale: localizedFacts.locale,
  name: localizedFacts.facts.fields.name,
});

/**
 * A price exists only on a variant. Without a price group code it is the base price. Channel, market, selling legal
 * entity and unit basis are facts of the route enrollment: the ERP does not know them.
 */
const PriceSchema = Schema.Struct({
  amount: PriceNonNegativeDecimalSchema,
  currencyCode: PricingCurrencyCodeSchema,
  effectiveFrom: Schema.optionalKey(instant),
  priceGroupCode: Schema.optionalKey(text(300)),
});

const VariantSchema = Schema.Struct({
  /** Exact Variant trade-item GTIN. Catalog requires an active Product and Variant and a company-scoped route. */
  gtin: Schema.optionalKey(GtinSchema),
  lifecycle: Schema.optionalKey(Schema.Literals(['WORK_IN_PROGRESS', 'ACTIVE', 'RETIRED'])),
  localized: Schema.optionalKey(Schema.Array(LocalizedSchema)),
  prices: Schema.optionalKey(Schema.Array(PriceSchema)),
  /** The ERP stock card code. */
  sku: text(300),
});

const SymmyProductSchema = Schema.Struct({
  description: Schema.optionalKey(ProductDescriptionSchema),
  lifecycle: Schema.optionalKey(Schema.Literals(['DRAFT', 'ACTIVE', 'RETIRED'])),
  localized: Schema.optionalKey(Schema.Array(LocalizedSchema)),
  name: ProductNameSchema,
  /** The ERP key of the product: the grouping code of its stock cards, or the card code of a card without grouping. */
  sku: text(300),
  /** The variants of a new product: the first one is the initial variant, created together with the product. */
  variants: Schema.NonEmptyArray(VariantSchema),
});

const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;

/**
 * The public body of `POST /products/batch`: one or more products, each with at least one variant, named by their ERP
 * SKUs. The body carries ERP data only and no OntOS id. There is no product-level price and no version field. A plan
 * holds `SYMMY_BATCH_MAX_PLAN_ITEMS` items of at most thirty-two effects, so a request whose products need more than
 * that is refused (400), and so is a product or variant SKU named twice.
 */
export const SymmyProductsBatchRequestSchema = Schema.Struct({
  products: Schema.NonEmptyArray(SymmyProductSchema).check(
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
    Schema.makeFilter(
      (products) => distinct(products.map(({ sku }) => sku)) || 'A request names each product SKU once',
    ),
    Schema.makeFilter(
      (products) =>
        distinct(products.flatMap(({ variants }) => variants.map(({ sku }) => sku))) ||
        'A request names each variant SKU once',
    ),
    Schema.makeFilter(
      (products) => Schema.is(SymmyProductPlanSizeSchema)(products) || 'A request needs more than one plan holds',
    ),
  ),
});
export type SymmyProductsBatchRequest = typeof SymmyProductsBatchRequestSchema.Type;
