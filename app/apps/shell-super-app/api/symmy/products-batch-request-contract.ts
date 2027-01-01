import { SetVariantLocalizedFactsPayloadSchema } from '@app/catalog/api/set-variant-localized-facts-action';
import { ProductDescriptionSchema, ProductNameSchema } from '@app/catalog/domain/product';
import { AttributeDefinitionRefSchema } from '@app/catalog/resources/attribute-definition';
import { BrandRefSchema } from '@app/catalog-selection-contracts/resources/brand';
import { ControlledAttributeValueRefSchema } from '@app/catalog/resources/controlled-attribute-value';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { ProductTypeRefSchema } from '@app/catalog/resources/product-type';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { MarketRefSchema } from '@app/commerce-market-catalog/resources/market';
import { LegalEntityRefSchema } from '@app/core-runtime/resources/legal-entity';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { PricingChannelIdSchema } from '@app/pricing-contracts/domain/pricing-commercial-scope';
import {
  PriceNonNegativeDecimalSchema,
  PricePositiveDecimalSchema,
} from '@app/pricing-contracts/domain/price-definition';
import { compareQuantityTierDecimalValues } from '@app/pricing-contracts/domain/quantity-tier';
import { isSymmyBasePrice } from '@app/symmy-integration/symmy-product-batch';
import {
  SymmyGtinCandidateCodeSchema,
  SymmyProductSeoSchema,
  SymmyVariantSalesTermsSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { makeFairTurn } from '@app/core-runtime/runtime/fair-turn';
import { Effect, Schema } from 'effect';

const text = (maximum: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));
const instant = Schema.DateTimeUtcFromString;

/**
 * An owner reference object whose owner schema is not exported: sizes, media documents and the price channel.
 * It keeps the shape every owner reference has, so a bare string is refused. The owner names the exact type later.
 */
const SymmyOwnerRefSchema = Schema.Struct({
  moduleId: text(300),
  resourceId: text(300),
  resourceType: text(300),
  tenantId: Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyOwnerRefTenantId')),
});

/** The channel is the owner's own closed vocabulary, so any other value is refused here and not at the owner. */
const SymmyChannelRefSchema = Schema.Struct({ ...SymmyOwnerRefSchema.fields, resourceId: PricingChannelIdSchema });

const localizedFacts = SetVariantLocalizedFactsPayloadSchema.fields;
const EffectivePeriodSchema = Schema.Struct({
  effectiveFrom: Schema.optionalKey(instant),
  effectiveTo: Schema.optionalKey(instant),
});
const GtinSchema = Schema.Struct({ code: SymmyGtinCandidateCodeSchema, effectiveAt: instant });
/** The texts and the locale are the owner's own, so what Catalog cannot store is refused here with 400. */
const LocalizedSchema = Schema.Struct({
  description: localizedFacts.facts.fields.description,
  locale: localizedFacts.locale,
  name: localizedFacts.facts.fields.name,
});

const AttributeValueSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('TEXT'), text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal('CONTROLLED'), valueRef: ControlledAttributeValueRefSchema }),
  Schema.Struct({ amount: Schema.Finite, kind: Schema.Literal('MEASUREMENT'), unit: text(300) }),
  Schema.Struct({ kind: Schema.Literal('SPECIAL'), state: Schema.Literals(['UNKNOWN', 'NONE', 'NOT_APPLICABLE']) }),
]);
const AttributeSchema = Schema.Struct({
  attributeDefinitionRef: AttributeDefinitionRefSchema,
  values: AttributeValueSchema.pipe(Schema.Array, Schema.optionalKey),
});

/** `brandRef` exists only for kind `brand`. */
const BrandSchema = Schema.Union([
  Schema.Struct({ brandRef: BrandRefSchema, kind: Schema.Literal('brand') }),
  Schema.Struct({ kind: Schema.Literals(['unknown', 'confirmed_unbranded']) }),
]);
const ManufacturerSchema = Schema.Struct({
  effectivePeriod: Schema.optionalKey(EffectivePeriodSchema),
  target: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('PARTY'), partyRef: PartyRefSchema }),
    Schema.Struct({ kind: Schema.Literal('LEGAL_ENTITY'), legalEntityRef: LegalEntityRefSchema }),
  ]),
});
const MediaSchema = Schema.Struct({
  order: Schema.Finite,
  purpose: text(300),
  resourceKind: Schema.Literals(['MEDIA', 'DOCUMENT']),
  resourceRef: SymmyOwnerRefSchema,
});
const RelationshipSchema = Schema.Struct({
  effectivePeriod: Schema.optionalKey(EffectivePeriodSchema),
  target: Schema.Union([ProductRefSchema, VariantRefSchema]),
  type: Schema.Literals(['ACCESSORY_FOR', 'RELATED_PRODUCT', 'SUCCESSOR']),
});

/** A price exists only on a variant. Without a price group code it is the base price. */
const PriceSchema = Schema.Struct({
  amount: PriceNonNegativeDecimalSchema,
  commercialScope: Schema.optionalKey(
    Schema.Struct({
      channelRef: Schema.optionalKey(SymmyChannelRefSchema),
      commerceMarketRef: Schema.optionalKey(MarketRefSchema),
      sellingLegalEntityRef: Schema.optionalKey(LegalEntityRefSchema),
    }),
  ),
  currencyCode: PricingCurrencyCodeSchema,
  effectiveFrom: Schema.optionalKey(instant),
  /**
   * The quantity from which this price applies (decimal text). Left out or `1` it is the base price; the other prices of
   * the same currency, price group, scope and unit basis form its quantity tiers, each strictly cheaper than the one below.
   */
  minimumQuantity: Schema.optionalKey(PricePositiveDecimalSchema),
  priceGroupCode: Schema.optionalKey(text(300)),
  unitBasis: Schema.optionalKey(Schema.Struct({ quantity: PricePositiveDecimalSchema, unitRef: ProductUnitRefSchema })),
});

/** Two rows with one identifier would be one source record, so a body naming an identifier twice is refused. */
const distinctIdentifiers = (
  rows: readonly { readonly identifier: { readonly type: string; readonly value: string } }[],
) => new Set(rows.map(({ identifier }) => `${identifier.type}\u0000${identifier.value}`)).size === rows.length;

/** The prices that are one price table: the same currency, price group, commercial scope and unit basis. */
const priceTableKeyOf = (price: typeof PriceSchema.Type) =>
  [
    price.currencyCode,
    price.priceGroupCode ?? '',
    price.commercialScope?.channelRef?.resourceId ?? '',
    price.commercialScope?.commerceMarketRef?.resourceId ?? '',
    price.commercialScope?.sellingLegalEntityRef?.resourceId ?? '',
    price.unitBasis === undefined ? '' : `${price.unitBasis.quantity}@${price.unitBasis.unitRef.resourceId}`,
  ].join('\u0000');

/**
 * Why the prices of a variant do not form quantity tiers, or undefined when they do. A price table that names a tier
 * (a minimum quantity above `1`) needs its base price at `1`, a distinct minimum quantity for every entry, and each tier
 * strictly cheaper than the one below it. A table that names no tier is not checked, so prices without tiers stay as they are.
 */
const priceTierProblem = (prices: readonly (typeof PriceSchema.Type)[]): string | undefined => {
  // Prices that name no tier form no table to check, and no variant without tiers pays for grouping them.
  if (prices.every(isSymmyBasePrice)) {
    return undefined;
  }
  for (const table of Map.groupBy(prices, priceTableKeyOf).values()) {
    if (table.every(isSymmyBasePrice)) {
      continue;
    }
    const [base, ...tiers] = table.toSorted((left, right) =>
      compareQuantityTierDecimalValues(left.minimumQuantity ?? '1', right.minimumQuantity ?? '1'),
    );
    if (base === undefined || !isSymmyBasePrice(base)) {
      return 'A quantity tier needs the base price at minimumQuantity 1 for the same currency, price group, scope and unit basis';
    }
    let below = base;
    for (const tier of tiers) {
      if (compareQuantityTierDecimalValues(tier.minimumQuantity ?? '1', below.minimumQuantity ?? '1') === 0) {
        return 'Quantity tiers of one price need distinct minimumQuantity values';
      }
      if (compareQuantityTierDecimalValues(tier.amount, below.amount) >= 0) {
        return 'Each quantity tier must be strictly cheaper than the tier below it as the quantity grows';
      }
      below = tier;
    }
  }
  return undefined;
};

const VariantSchema = Schema.Struct({
  attributes: AttributeSchema.pipe(Schema.Array, Schema.optionalKey),
  /** Exact Variant trade-item GTIN. Catalog requires an active Product and Variant and a company-scoped route. */
  gtin: Schema.optionalKey(GtinSchema),
  /** The stable business identity of the variant: a re-sent variant with the same identifier is the same Variant. */
  identifier: Schema.Struct({ type: Schema.Literals(['sku', 'ean', 'variantId']), value: text(300) }),
  lifecycle: Schema.optionalKey(Schema.Literals(['WORK_IN_PROGRESS', 'ACTIVE', 'RETIRED'])),
  localized: LocalizedSchema.pipe(Schema.Array, Schema.optionalKey),
  /**
   * The ERP's sales terms of the variant, owned by the ERP while it states them. `orderMultiple` (Abra
   * `storeunits.x_indivisiblequantity` of the main unit) is the step from zero. `minimumQuantity` is the independent minimum.
   * `packageQuantity`: the pieces in one pack, sold as whole packs beside loose pieces. `null` states there is none
   * (no step forced; what the ERP set earlier goes). A term left out keeps what the shop has.
   * `weightGrams` and `lengthMm` are the measurements the delivery limits are checked with, under the same rule.
   */
  packaging: Schema.optionalKey(SymmyVariantSalesTermsSchema),
  prices: Schema.optionalKey(
    Schema.Array(PriceSchema).check(Schema.makeFilter((prices) => priceTierProblem(prices) ?? true)),
  ),
  sku: Schema.optionalKey(text(300)),
  /**
   * The ERP's main unit code of the card (Abra), e.g. `ks`, `m`, `kg`. The plan maps it to the shop's unit; a code the
   * mapping has no unit for is reported unsupported and the rest of the product still imports. Left out, the shop
   * keeps its unit.
   */
  unitCode: Schema.optionalKey(text(16)),
});

const SymmyProductSchema = Schema.Struct({
  attributes: AttributeSchema.pipe(Schema.Array, Schema.optionalKey),
  brand: Schema.optionalKey(BrandSchema),
  categories: ProductCategoryRefSchema.pipe(Schema.Array, Schema.optionalKey),
  description: Schema.optionalKey(ProductDescriptionSchema),
  /** Unsupported: Catalog has no Product GTIN target. Put an exact trade-item GTIN on its Variant instead. */
  gtin: Schema.optionalKey(GtinSchema),
  /** The stable business identity of the product: a re-sent product with the same identifier is the same Product. */
  identifier: Schema.Struct({ type: Schema.Literals(['sku', 'ean', 'erpId']), value: text(300) }),
  lifecycle: Schema.optionalKey(Schema.Literals(['DRAFT', 'ACTIVE', 'RETIRED'])),
  localized: LocalizedSchema.pipe(Schema.Array, Schema.optionalKey),
  manufacturer: Schema.optionalKey(ManufacturerSchema),
  media: MediaSchema.pipe(Schema.Array, Schema.optionalKey),
  name: ProductNameSchema,
  productType: Schema.optionalKey(ProductTypeRefSchema),
  relationships: RelationshipSchema.pipe(Schema.Array, Schema.optionalKey),
  /** The title and meta description of the shop page. `null` returns to the automatic text; left out, it stays. */
  ...SymmyProductSeoSchema.fields,
  sizes: SymmyOwnerRefSchema.pipe(Schema.Array, Schema.optionalKey),
  sku: Schema.optionalKey(text(300)),
  /** The first variant is the initial variant, created together with the product. */
  variants: Schema.NonEmptyArray(VariantSchema).check(
    Schema.makeFilter(
      (variants) => distinctIdentifiers(variants) || 'The variants of a product need distinct identifiers',
    ),
  ),
});

/** Paces the products of all requests together. */
const productTurn = makeFairTurn();
const SymmyProductInTurnSchema = SymmyProductSchema.pipe(
  Schema.middlewareDecoding((decode) => Effect.andThen(productTurn, decode)),
);

/**
 * The public body of `POST /products/batch`: any number of products, each with at least one variant.
 * There is no product-level price and no version field. OntOS cuts a large request into jobs itself.
 */
const batchOf = <Product extends typeof SymmyProductSchema | typeof SymmyProductInTurnSchema>(product: Product) =>
  Schema.Struct({
    products: Schema.NonEmptyArray(product).check(
      Schema.makeFilter(
        (products) => distinctIdentifiers(products) || 'The products of a request need distinct identifiers',
      ),
    ),
  });
export const SymmyProductsBatchRequestSchema = batchOf(SymmyProductSchema);
export type SymmyProductsBatchRequest = typeof SymmyProductsBatchRequestSchema.Type;
/** The same body as the route reads it: a whole catalogue is seconds of work, and every shop page passes the Shell. */
export const SymmyProductsBatchPayloadSchema = batchOf(SymmyProductInTurnSchema);
