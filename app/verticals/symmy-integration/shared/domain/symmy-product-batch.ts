import { AssignSkuPayloadSchema } from '@app/catalog/api/assign-sku-action';
import { ConfirmGtinPayloadSchema } from '@app/catalog/api/confirm-gtin-action';
import { SetVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/set-variant-localized-facts-action';
import { ProductDescriptionSchema, ProductNameSchema } from '@app/catalog/domain/product';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { DefinePricePayloadSchema } from '@app/pricing/actions/define-price';
import { PricePositiveDecimalSchema } from '@app/pricing-contracts/domain/price-definition';
import { compareQuantityTierDecimalValues } from '@app/pricing-contracts/domain/quantity-tier';
import { Schema } from 'effect';

import { SymmyPriceGroupRefSchema } from './symmy-price-batch.ts';
import { SymmyGtinCandidateJsonSchema } from './symmy-gtin-candidate.ts';
import { SymmyShopUnitSchema } from './symmy-variant-unit.ts';

const price = DefinePricePayloadSchema.fields;
const identity = price.identityKey.fields;
const localized = SetVariantLocalizedFactsPayloadSchema.fields;

/** The reason and the evidence stem every Symmy product write states. The caller never supplies them. */
export const SYMMY_PRODUCT_REASON = 'Symmy product import';

/**
 * The public product fields no Symmy intent can write, and a variant unit code the shop has no unit for. Each one is
 * reported as an unsupported branch of the product item instead of being dropped; one kind stands for every field
 * of its group.
 */
export const SymmyProductHintKindSchema = Schema.Literals([
  'AttributeHint',
  'MediaHint',
  'VariantUpdateHint',
  'DescriptiveHint',
  'ClassificationHint',
  'VariantUnitHint',
]);
export type SymmyProductHintKind = typeof SymmyProductHintKindSchema.Type;

const ProductLifecycleSchema = Schema.Literals(['DRAFT', 'ACTIVE', 'RETIRED']);
const identifierValue = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));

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
  /** The quantity from which the price applies; left out or `1` it is the base price, other values are quantity tiers. */
  minimumQuantity: Schema.optionalKey(PricePositiveDecimalSchema),
  priceGroupCode: Schema.optionalKey(identifierValue),
  unitBasis: Schema.optionalKey(identity.unitBasis),
});

/** Whether a price entry is the base price: it names no minimum quantity, or the minimum quantity `1`. */
export const isSymmyBasePrice = (entry: { readonly minimumQuantity?: string | undefined }): boolean =>
  entry.minimumQuantity === undefined || compareQuantityTierDecimalValues(entry.minimumQuantity, '1') === 0;

/** Two rows with one identifier would be one source record, so rows naming an identifier twice are refused. */
const distinctIdentifiers = (
  rows: readonly { readonly identifier: { readonly type: string; readonly value: string } }[],
) => new Set(rows.map(({ identifier }) => `${identifier.type}\u0000${identifier.value}`)).size === rows.length;

/** The largest order quantity the shop takes on one line, the bound of every quantity the ERP states. */
const SYMMY_MAX_ORDER_QUANTITY = 1_000_000;

/** A quantity the ERP states in the variant's unit: a positive decimal text of at most six places. */
export const SymmyOrderQuantityTextSchema = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9]\d{0,6})(?:\.\d{1,6})?$/u),
  Schema.makeFilter(
    (text) =>
      (Number(text) > 0 && Number(text) <= SYMMY_MAX_ORDER_QUANTITY) ||
      `A quantity must be above 0 and at most ${String(SYMMY_MAX_ORDER_QUANTITY)}`,
  ),
);

/** A weight or length the ERP states: a positive decimal text of at most six places. */
const SymmyMeasurementTextSchema = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/u),
  Schema.makeFilter((text) => Number(text) > 0 || 'A measurement must be above 0'),
);

/**
 * The sales terms the ERP owns on one variant. `orderMultiple` is the quantity a line must be a multiple of (Abra
 * `storeunits.x_indivisiblequantity`). A separate `minimumQuantity` sets the lower bound. `packageQuantity` is the pack the
 * shop sells as whole packs beside loose pieces. `null` states that the ERP holds none (no multiple: no step, any
 * quantity from 1; no pack): what the ERP set earlier goes, what staff set stays. A term left out is not stated: the
 * shop keeps what it has. `weightGrams` is the weight of one sales unit (of one metre for goods sold by the metre) and
 * `lengthMm` the longest side of one piece; the delivery limits read both, under the same `null` and left-out rule.
 */
export const SymmyVariantSalesTermsSchema = Schema.Struct({
  discountsExcluded: Schema.optionalKey(Schema.Boolean),
  // An external codec on purpose: `null` (the ERP holds none) and a left-out key (not stated) mean different things.
  lengthMm: SymmyMeasurementTextSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
  minimumQuantity: SymmyOrderQuantityTextSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
  orderMultiple: SymmyOrderQuantityTextSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
  packageQuantity: SymmyOrderQuantityTextSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
  weightGrams: SymmyMeasurementTextSchema.pipe(Schema.OptionFromNullOr, Schema.toEncoded, Schema.optionalKey),
});
export type SymmyVariantSalesTerms = typeof SymmyVariantSalesTermsSchema.Type;

/**
 * One quantity break the ERP states for a Variant: the quantity from which the net unit price applies and that price
 * in exact haléře. `priceNetMinor` is left out when the ERP amount is not exact hundredths (more than two decimals);
 * the shop then takes the product off sale rather than rounding.
 */
export const SymmyKeptPriceTierSchema = Schema.Struct({
  minimumQuantity: PricePositiveDecimalSchema,
  priceNetMinor: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type SymmyKeptPriceTier = typeof SymmyKeptPriceTierSchema.Type;

/**
 * The SEO title and meta description the ERP states for a product, at most what the shop stores. `null` (or a blank
 * text) returns the shop to its automatic text; a text left out is not stated, so the shop keeps what it has.
 */
export const SymmyProductSeoSchema = Schema.Struct({
  // An external codec on purpose: `null` (automatic) and a left-out key (not stated) mean different things.
  seoDescription: Schema.String.check(Schema.isMaxLength(500)).pipe(
    Schema.OptionFromNullOr,
    Schema.toEncoded,
    Schema.optionalKey,
  ),
  seoTitle: Schema.String.check(Schema.isMaxLength(200)).pipe(
    Schema.OptionFromNullOr,
    Schema.toEncoded,
    Schema.optionalKey,
  ),
});

/**
 * What the shop keeps per Variant from the ERP: the product's SEO texts with when each was stated, the packaging terms, the shop unit the card's unit code maps to and
 * the quantity tiers of the shop's base price table. The unit is never a public field: the route maps `unitCode` and
 * only the mapped unit is kept. An empty `priceTiers` states the ERP has no breaks; absent keeps what was kept.
 */
export const SymmyKeptVariantSalesTermsSchema = Schema.Struct({
  ...SymmyVariantSalesTermsSchema.fields,
  ...SymmyProductSeoSchema.fields,
  priceTiers: SymmyKeptPriceTierSchema.pipe(Schema.Array, Schema.optionalKey),
  seoDescriptionStatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString.pipe(Schema.toEncoded)),
  seoTitleStatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString.pipe(Schema.toEncoded)),
  unit: Schema.optionalKey(SymmyShopUnitSchema),
});
export type SymmyKeptVariantSalesTerms = typeof SymmyKeptVariantSalesTermsSchema.Type;

const SymmyProductVariantSchema = Schema.Struct({
  gtin: Schema.optionalKey(
    Schema.Struct({
      candidateJson: SymmyGtinCandidateJsonSchema,
      effectiveAt: ConfirmGtinPayloadSchema.fields.effectiveAt,
    }),
  ),
  /** The variant's source record: a re-sent variant with the same identifier is the same Variant. */
  identifier: Schema.Struct({ type: Schema.Literals(['sku', 'ean', 'variantId']), value: identifierValue }),
  localized: Schema.Array(SymmyProductLocalizedSchema),
  prices: Schema.Array(SymmyProductPriceSchema),
  /** The ERP's sales terms of the variant, kept per Catalog Variant for the shop (no owner effect). */
  salesTerms: Schema.optionalKey(SymmyVariantSalesTermsSchema),
  /** The ERP item number, assigned as the Variant's SKU in Catalog. */
  sku: Schema.optionalKey(AssignSkuPayloadSchema.fields.code),
  /** The ERP's main unit code of the card, mapped to the shop unit by the plan; an unmapped code is unsupported. */
  unitCode: Schema.optionalKey(identifierValue),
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
  /** The product's source record: a re-sent product with the same identifier is the same Product. */
  identifier: Schema.Struct({ type: Schema.Literals(['sku', 'ean', 'erpId']), value: identifierValue }),
  lifecycle: Schema.optionalKey(ProductLifecycleSchema),
  /** The Product's own texts, one per locale, written as Catalog's localized Product facts. */
  localized: SymmyProductLocalizedSchema.pipe(Schema.Array, Schema.optionalKey),
  name: ProductNameSchema,
  /** Kept with each Variant's sales terms for the shop (no owner effect). */
  ...SymmyProductSeoSchema.fields,
  unsupported: Schema.Array(SymmyProductHintKindSchema).check(
    Schema.makeFilter(
      (kinds) => new Set(kinds).size === kinds.length || 'A product names each unsupported group at most once',
    ),
  ),
  variants: Schema.NonEmptyArray(SymmyProductVariantSchema).check(
    Schema.makeFilter(
      (variants) => distinctIdentifiers(variants) || 'The variants of a product need distinct identifiers',
    ),
  ),
});
export type SymmyProductRow = typeof SymmyProductRowSchema.Type;

interface SizedProduct {
  readonly categories?: readonly unknown[] | undefined;
  readonly lifecycle?: 'DRAFT' | 'ACTIVE' | 'RETIRED' | undefined;
  readonly localized?: readonly unknown[] | undefined;
  readonly variants: readonly {
    readonly gtin?: unknown;
    readonly localized?: readonly unknown[] | undefined;
    readonly prices?: readonly unknown[] | undefined;
    readonly sku?: unknown;
  }[];
}

/**
 * What a product needs in a plan: a create (and an update for a lifecycle other than the created DRAFT), one text
 * effect per localized text of the product, one create per further variant, one text effect per localized text of a
 * variant, one SKU effect per variant that names its SKU and one define per price. A source record belongs to one
 * item, so the product, each variant that has its own effects and each price is an item.
 */
export const symmyProductPlanSize = ({ categories, lifecycle, localized: productTexts, variants }: SizedProduct) => {
  const texts = variants.reduce(
    (total, variant) => total + (variant.localized?.length ?? 0),
    productTexts?.length ?? 0,
  );
  const prices = variants.reduce((total, variant) => total + (variant.prices?.length ?? 0), 0);
  const skus = variants.filter((variant) => variant.sku !== undefined).length;
  const gtins = variants.filter((variant) => variant.gtin !== undefined).length;
  const variantItems = variants.filter(
    (variant, index) =>
      index > 0 || (variant.localized?.length ?? 0) > 0 || variant.sku !== undefined || variant.gtin !== undefined,
  ).length;
  return {
    effects:
      1 +
      (categories?.length ?? 0) +
      (lifecycle === 'ACTIVE' || lifecycle === 'RETIRED' ? 1 : 0) +
      (variants.length - 1) +
      texts +
      skus +
      gtins +
      prices,
    items: 1 + variantItems + prices,
  };
};

/** The products of one request, however many: OntOS cuts them into jobs itself (`symmyAdmissionUnits`). */
export const SymmyProductRowsSchema = Schema.NonEmptyArray(SymmyProductRowSchema).check(
  Schema.makeFilter(
    (products) => distinctIdentifiers(products) || 'The products of a request need distinct identifiers',
  ),
);
export type SymmyProductRows = typeof SymmyProductRowsSchema.Type;

/**
 * The price list each named price group code resolves to, read when the request arrives from the lists this
 * route's own source created. It is a fact of the route, never caller intent.
 */
export const SymmyProductPriceGroupFactsSchema = Schema.Array(
  Schema.Struct({ code: identifierValue, priceGroupRef: SymmyPriceGroupRefSchema }),
);
export type SymmyProductPriceGroupFacts = typeof SymmyProductPriceGroupFactsSchema.Type;
