/**
 * Homepage product sections (#2466): what a manager configures. One card of a section is one concrete stock variant.
 * Merchandise owns the configuration; an unavailable variant never changes it.
 */
import { Schema } from 'effect';

import { MarketCurrencySchema } from '../domain/market-offers.ts';
import {
  CatalogCategoryIdSchema,
  MinorAmountSchema,
  ProductIdSchema,
  StorefrontAppIdSchema,
  VariantIdSchema,
} from '../domain/merchandise-model.ts';

export const HOMEPAGE_SECTION_DEFAULT_MAXIMUM_CARDS = 8;
export const HOMEPAGE_SECTION_DEFAULT_SALES_DAYS = 30;
export const HOMEPAGE_SECTIONS_MAX = 100;
export const HOMEPAGE_SECTION_MANUAL_ITEMS_MAX = 200;

export const HomepageSectionIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('MerchandiseHomepageSectionId'),
);
export type HomepageSectionId = typeof HomepageSectionIdSchema.Type;

export const HomepageSectionNameSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120));

/** A domain is the registered storefront application its host serves, e.g. `akros-storefront` or `akros-b2b`. */
export const HomepageSectionDomainSchema = StorefrontAppIdSchema;
export type HomepageSectionDomain = typeof HomepageSectionDomainSchema.Type;

/**
 * One concrete stock variant. A product sold without variants is its own only variant: its `variantId` is then the
 * product's id, as in the storefront feeds.
 */
export const HomepageSectionVariantRefSchema = Schema.Struct({
  productId: ProductIdSchema,
  variantId: VariantIdSchema,
});
export type HomepageSectionVariantRef = typeof HomepageSectionVariantRefSchema.Type;

/** Counted from 1. */
export const HomepageSectionPositionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** Manual mode shows the items by ascending position and skips a missing one; combined mode pins the card position. */
export const HomepageSectionManualItemSchema = Schema.Struct({
  position: HomepageSectionPositionSchema,
  variant: HomepageSectionVariantRefSchema,
});
export type HomepageSectionManualItem = typeof HomepageSectionManualItemSchema.Type;

const isDistinct = (values: readonly (number | string)[]) => new Set(values).size === values.length;

export const HomepageSectionManualItemsSchema = Schema.Array(HomepageSectionManualItemSchema).check(
  Schema.isMaxLength(HOMEPAGE_SECTION_MANUAL_ITEMS_MAX),
  Schema.makeFilter((items) =>
    isDistinct(items.map(({ position }) => position)) && isDistinct(items.map(({ variant }) => variant.variantId))
      ? undefined
      : 'Each variant and each position may be used only once',
  ),
);

export const HomepageSectionFlagSchema = Schema.Literals(['action', 'new', 'recommended', 'sale']);
export type HomepageSectionFlag = typeof HomepageSectionFlagSchema.Type;

/** Price of one sales unit with VAT. Bounds are inclusive; another market's currency compares the converted bounds. */
export const HomepageSectionPriceRangeSchema = Schema.Struct({
  currency: MarketCurrencySchema,
  maximumGrossMinor: Schema.optionalKey(MinorAmountSchema),
  minimumGrossMinor: Schema.optionalKey(MinorAmountSchema),
}).check(
  Schema.makeFilter(({ maximumGrossMinor, minimumGrossMinor }) =>
    maximumGrossMinor === undefined || minimumGrossMinor === undefined || minimumGrossMinor <= maximumGrossMinor
      ? undefined
      : 'The lowest price must not exceed the highest price',
  ),
);

/** One variant parameter, e.g. `Závit` with the values `M6` and `M8`. */
export const HomepageSectionParameterFilterSchema = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  unit: Schema.String.check(Schema.isMaxLength(40)),
  values: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(100),
  ),
});
export type HomepageSectionParameterFilter = typeof HomepageSectionParameterFilterSchema.Type;

/**
 * Filters of the automatic selection, evaluated on the concrete variant. Different groups (and different parameters)
 * must all hold; within one group one listed value is enough. An absent group does not filter.
 */
export const HomepageSectionFiltersSchema = Schema.Struct({
  brands: Schema.optionalKey(
    Schema.Array(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(100),
    ),
  ),
  /** A category includes its subcategories. */
  categoryIds: Schema.optionalKey(
    Schema.Array(CatalogCategoryIdSchema).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  ),
  flags: Schema.optionalKey(Schema.Array(HomepageSectionFlagSchema).check(Schema.isMinLength(1))),
  /** Only variants whose price is below their original price. */
  onSale: Schema.optionalKey(Schema.Literal(true)),
  parameters: Schema.optionalKey(
    Schema.Array(HomepageSectionParameterFilterSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  ),
  priceRange: Schema.optionalKey(HomepageSectionPriceRangeSchema),
});
export type HomepageSectionFilters = typeof HomepageSectionFiltersSchema.Type;

/** The period orders are counted in, by the time the shop accepted the order. */
export const HomepageSectionSalesPeriodSchema = Schema.Union([
  Schema.Struct({
    days: Schema.Int.check(Schema.isBetween({ maximum: 3650, minimum: 1 })),
    kind: Schema.Literal('last-days'),
  }),
  Schema.Struct({ kind: Schema.Literal('whole-history') }),
]);
export type HomepageSectionSalesPeriod = typeof HomepageSectionSalesPeriodSchema.Type;

/** `discount-desc` orders by the discount percentage. Only `bestselling` has a sales period. */
export const HomepageSectionSortSchema = Schema.Union([
  Schema.Struct({ by: Schema.Literal('bestselling'), salesPeriod: HomepageSectionSalesPeriodSchema }),
  Schema.Struct({ by: Schema.Literals(['newest', 'price-asc', 'price-desc', 'discount-desc', 'random']) }),
]);
export type HomepageSectionSort = typeof HomepageSectionSortSchema.Type;

export const HomepageSectionAutomaticRulesSchema = Schema.Struct({
  filters: HomepageSectionFiltersSchema,
  sort: HomepageSectionSortSchema,
});
export type HomepageSectionAutomaticRules = typeof HomepageSectionAutomaticRulesSchema.Type;

export const HomepageSectionSelectionSchema = Schema.Union([
  Schema.Struct({ items: HomepageSectionManualItemsSchema, mode: Schema.Literal('manual') }),
  Schema.Struct({ automatic: HomepageSectionAutomaticRulesSchema, mode: Schema.Literal('automatic') }),
  Schema.Struct({
    automatic: HomepageSectionAutomaticRulesSchema,
    items: HomepageSectionManualItemsSchema,
    mode: Schema.Literal('combined'),
  }),
]);
export type HomepageSectionSelection = typeof HomepageSectionSelectionSchema.Type;

/** `validFrom` is included, `validUntil` is the first moment outside. An absent bound is unlimited. */
export const HomepageSectionValiditySchema = Schema.Struct({
  validFrom: Schema.optionalKey(Schema.DateTimeUtcFromString),
  validUntil: Schema.optionalKey(Schema.DateTimeUtcFromString),
}).check(
  Schema.makeFilter(({ validFrom, validUntil }) =>
    validFrom === undefined || validUntil === undefined || validFrom.epochMilliseconds < validUntil.epochMilliseconds
      ? undefined
      : 'The validity must start before it ends',
  ),
);
export type HomepageSectionValidity = typeof HomepageSectionValiditySchema.Type;

const settingsFields = {
  domains: Schema.Array(HomepageSectionDomainSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(20),
    Schema.makeFilter((domains) => (isDistinct(domains) ? undefined : 'Each domain may be used only once')),
  ),
  /** An upper limit: a section never fills up from outside its rules. */
  maximumCards: Schema.Int.check(Schema.isBetween({ maximum: 48, minimum: 1 })),
  /**
   * The lowest stock a variant needs, in its own sales unit. It applies to manual items too, so it belongs to the
   * section and not to the automatic filters; the variant's minimum order must be covered in any case.
   */
  minimumStock: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  name: HomepageSectionNameSchema,
  selection: HomepageSectionSelectionSchema,
  validity: HomepageSectionValiditySchema,
} as const;

/** Everything a manager edits in one form; activity and order have their own commands. */
export const HomepageSectionSettingsSchema = Schema.Struct(settingsFields).check(
  Schema.makeFilter(({ maximumCards, selection }) =>
    selection.mode !== 'combined' || selection.items.every(({ position }) => position <= maximumCards)
      ? undefined
      : 'A pinned position must be within the maximum number of cards',
  ),
);
export type HomepageSectionSettings = typeof HomepageSectionSettingsSchema.Type;

/** A stored section. `position` orders the company's sections; each domain shows its own in this order. */
export const HomepageSectionSchema = Schema.Struct({
  active: Schema.Boolean,
  createdAt: Schema.DateTimeUtcFromString,
  id: HomepageSectionIdSchema,
  position: HomepageSectionPositionSchema,
  /** Grows with every change of this section; a command names the revision it was prepared from. */
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  settings: HomepageSectionSettingsSchema,
  updatedAt: Schema.DateTimeUtcFromString,
});
export type HomepageSection = typeof HomepageSectionSchema.Type;
