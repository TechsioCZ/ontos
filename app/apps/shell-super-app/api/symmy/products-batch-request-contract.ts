import { SetProductLocalizedFactsPayloadSchema } from '@app/catalog/api/set-product-localized-facts-action';
import { SetProductSupplementaryFactsPayloadSchema } from '@app/catalog/api/set-product-supplementary-facts-action';
import { SetVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/set-variant-localized-facts-action';
import { ProductDescriptionSchema, ProductNameSchema } from '@app/catalog/domain/product';
import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { PriceNonNegativeDecimalSchema } from '@app/pricing-contracts/domain/price-definition';
import {
  SymmyGtinCandidateCodeSchema,
  SymmyProductCategoryIdsSchema,
  SymmyProductImagesSchema,
  SymmyProductPlanSizeSchema,
  SymmyProductUnitCodeSchema,
  SymmyProductVisibleInSchema,
  SymmyVatRateSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import { amountWithVatNotLower } from './price-row-request-fields.ts';

const text = (maximum: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));
const instant = Schema.DateTimeUtcFromString;

const localizedFacts = SetVariantLocalizedFactsPayloadSchema.fields;
const supplementaryFacts = SetProductSupplementaryFactsPayloadSchema.fields;
const GtinSchema = Schema.Struct({ code: SymmyGtinCandidateCodeSchema, effectiveAt: instant });
/** The texts and the locale are the owner's own, so what Catalog cannot store is refused here with 400. */
const LocalizedSchema = Schema.Struct({
  description: localizedFacts.facts.fields.description,
  locale: localizedFacts.locale,
  name: localizedFacts.facts.fields.name,
});

/**
 * A price exists only on a variant. Without a price group code it is the base price. `amount` is without VAT;
 * `amountWithVat`, when the ERP has it, is never lower. Channel, market, selling legal entity and unit basis are facts
 * of the route enrollment: the ERP does not know them.
 */
const PriceSchema = Schema.Struct({
  amount: PriceNonNegativeDecimalSchema,
  amountWithVat: Schema.optionalKey(PriceNonNegativeDecimalSchema),
  currencyCode: PricingCurrencyCodeSchema,
  effectiveFrom: Schema.optionalKey(instant),
  priceGroupCode: Schema.optionalKey(text(300)),
}).check(amountWithVatNotLower);

const VariantSchema = Schema.Struct({
  /** Exact Variant trade-item GTIN. Catalog requires an active Product and Variant and a company-scoped route. */
  gtin: Schema.optionalKey(GtinSchema),
  lifecycle: Schema.optionalKey(Schema.Literals(['WORK_IN_PROGRESS', 'ACTIVE', 'RETIRED'])),
  localized: LocalizedSchema.pipe(Schema.Array, Schema.optionalKey),
  prices: PriceSchema.pipe(Schema.Array, Schema.optionalKey),
  /** The ERP stock card code. */
  sku: text(300),
});

/**
 * The texts, facts, measure unit, VAT rate and categories are whole statements of the ERP: what a product does not
 * send, Catalog does not hold after the import. A VAT rate and a category id are ERP values the route configuration
 * and the categories route translate. A product and a variant without `lifecycle` are ACTIVE, new or held: the ERP
 * sells every card it sends, so DRAFT, WORK_IN_PROGRESS and RETIRED are only what a row states. A route that
 * enrolls no Catalog readiness cannot activate a product and leaves its lifecycle as it is.
 */
const SymmyProductSchema = Schema.Struct({
  categories: Schema.optionalKey(SymmyProductCategoryIdsSchema),
  description: Schema.optionalKey(ProductDescriptionSchema),
  /** The product's gallery in display order: absent leaves it alone, present (also empty) replaces it. */
  images: Schema.optionalKey(SymmyProductImagesSchema),
  internalDescription: supplementaryFacts.internalDescription,
  lifecycle: Schema.optionalKey(Schema.Literals(['DRAFT', 'ACTIVE', 'RETIRED'])),
  localized: LocalizedSchema.pipe(Schema.Array, Schema.optionalKey),
  name: ProductNameSchema,
  shortDescription: SetProductLocalizedFactsPayloadSchema.fields.facts.fields.shortDescription,
  /** The ERP key of the product: the grouping code of its stock cards, or the card code of a card without grouping. */
  sku: text(300),
  unit: Schema.optionalKey(SymmyProductUnitCodeSchema),
  vatRate: Schema.optionalKey(SymmyVatRateSchema),
  /**
   * The e-shops the product is offered in: absent leaves its visibility alone; present (also empty) offers it, among
   * the e-shops the route configures, in exactly the listed ones.
   */
  visibleIn: Schema.optionalKey(SymmyProductVisibleInSchema),
  /** The variants of a new product: the first one is the initial variant, created together with the product. */
  variants: Schema.NonEmptyArray(VariantSchema),
  volumeUnit: supplementaryFacts.volumeUnit,
  warrantyMonths: supplementaryFacts.warrantyMonths,
});

const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;

/**
 * The public body of `POST /products/batch`: one or more products, each with at least one variant, named by their ERP
 * SKUs. The body carries ERP data only and no OntOS id. There is no product-level price and no version field. A plan
 * holds `SYMMY_BATCH_MAX_PLAN_ITEMS` items, so a request whose products need more than that is refused (400). So is a
 * variant with more localized texts than one item writes, and a product or variant SKU named twice.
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
      (products) =>
        Schema.is(SymmyProductPlanSizeSchema)(products) ||
        'A request needs more than one plan holds: split it, and state at most 20 localized texts for a variant, one for each locale',
    ),
  ),
});
export type SymmyProductsBatchRequest = typeof SymmyProductsBatchRequestSchema.Type;
