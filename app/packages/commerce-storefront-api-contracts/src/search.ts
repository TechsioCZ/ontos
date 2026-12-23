import { Match, Option, Order, Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import {
  anonymousSearchCodes,
  CURRENT_AVAILABILITY_SET,
  CUSTOMER_CONTEXT,
  CUSTOMER_PURCHASING_CONTEXT,
  customerReadCodes,
  edgeTest,
  GUEST_PREVIEW,
  PRICING_ALTERNATIVES,
  publicRead,
  STOREFRONT_PRODUCT_SEARCH,
  STOREFRONT_PURCHASING_CONTEXT,
  STOREFRONT_SEARCH,
  STOREFRONT_SEARCH_SUGGESTIONS,
  STOREFRONT_WORKLOAD_PERMISSION,
} from './endpoint-facts.ts';
import { StorefrontCurrencyCodeSchema, StorefrontPriceSchema } from './price.ts';
import { storefrontProblemSchemas } from './problems.ts';

/*
 * The public questions and answers of Storefront Search: a Product search, a Full Search of Products, Categories and
 * Content, suggestions for the text typed so far, and the preview of a staff member's configuration draft.
 * Each is a question (ADR-0037, decision 8, proposed): the whole
 * question is the JSON body of one POST that answers 200 and creates nothing, so the text a customer typed never
 * travels in a URL, a header, a correlation id or a log. These schemas belong to this edge: the
 * edge maps every question to Commerce Search and projects every answer field by field, so a change of the owner's
 * contract never changes this one unseen.
 */

/** The most items one page answers, and the most a storefront may ask for with `limit`. */
export const STOREFRONT_SEARCH_PAGE_MAXIMUM = 24;
/** The most filters of one kind a Product search states. */
export const STOREFRONT_SEARCH_FILTER_MAXIMUM = 20;

const notNul = '\u0000';
/** Text a question may carry: well-formed UTF-16 (no unpaired surrogate) and no U+0000. */
const representable = Schema.makeFilter((value: string) => value.isWellFormed() && !value.includes(notNul));

/**
 * A public identifier is a lower-case UUID selector the owners check; it grants nothing. Anything else, including a
 * UUID-shaped text with no UUID version and variant, identifies nothing and is an invalid request.
 */
const selector = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const attributeId = Schema.toEncoded(selector.pipe(Schema.brand('AttributeId')));
const attributeValueId = Schema.toEncoded(selector.pipe(Schema.brand('AttributeValueId')));
const brandId = Schema.toEncoded(selector.pipe(Schema.brand('BrandId')));
const categoryId = Schema.toEncoded(selector.pipe(Schema.brand('CategoryId')));
const packageId = Schema.toEncoded(selector.pipe(Schema.brand('PackageId')));
const productId = Schema.toEncoded(selector.pipe(Schema.brand('ProductId')));
const revisionId = Schema.toEncoded(selector.pipe(Schema.brand('RevisionId')));
const unitId = Schema.toEncoded(selector.pipe(Schema.brand('ProductUnitId')));
const variantId = Schema.toEncoded(selector.pipe(Schema.brand('VariantId')));

const canonicalLocales = Option.liftThrowable((tag: string) => Intl.getCanonicalLocales(tag));

/**
 * One well-formed BCP 47 language tag, in any spelling `Intl` accepts (`cs-cz` as well as `cs-CZ`); `cs_CZ` or a list
 * is no language tag. Matched exactly against stored texts; no fallback language is substituted.
 */
const locale = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(64),
  Schema.isTrimmed(),
  Schema.makeFilter((tag: string) => Option.exists(canonicalLocales(tag), (tags) => tags.length === 1)),
);
/** The text the customer typed, kept byte for byte (an exact code spelling included). */
const query = Schema.String.check(Schema.isMaxLength(200), representable);
/** Opaque and held by the client; the owner checks it again on every continuation. */
const pageCursor = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024), representable);
const pageLimit = Schema.Int.check(Schema.isBetween({ maximum: STOREFRONT_SEARCH_PAGE_MAXIMUM, minimum: 1 }));
const name = Schema.String.check(Schema.isMinLength(1));
const count = Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }));
/** An exact decimal in text form; a measured value is never rounded or converted. */
const decimal = Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u));
type Decimal = typeof decimal.Type;

/** The sign, whole digits and significant fraction digits of a decimal: `-0.10` and `0.1` differ only in spelling. */
const decimalParts = (value: Decimal) => {
  const negative = value.startsWith('-');
  const [whole = '', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const significant = fraction.slice(0, fraction.split('').findLastIndex((digit) => digit !== '0') + 1);
  return { fraction: significant, negative: negative && (whole !== '0' || significant !== ''), whole };
};

/** One spelling per exact value. */
const canonicalDecimal = (value: Decimal): string => {
  const { fraction, negative, whole } = decimalParts(value);
  const magnitude = fraction === '' ? whole : `${whole}.${fraction}`;
  return negative ? `-${magnitude}` : magnitude;
};

/** Magnitudes in order: more whole digits first, then the digits themselves (no leading or trailing zero to skew). */
const compareMagnitudes = Order.combineAll<ReturnType<typeof decimalParts>>([
  Order.mapInput(Order.Number, ({ whole }) => whole.length),
  Order.mapInput(Order.String, ({ whole }) => whole),
  Order.mapInput(Order.String, ({ fraction }) => fraction),
]);

/** Exact order of two decimals, digit by digit: no floating point number rounds them. */
const compareDecimals = (left: Decimal, right: Decimal) => {
  const leftParts = decimalParts(left);
  const rightParts = decimalParts(right);
  if (leftParts.negative !== rightParts.negative) {
    return leftParts.negative ? -1 : 1;
  }
  return leftParts.negative ? compareMagnitudes(rightParts, leftParts) : compareMagnitudes(leftParts, rightParts);
};

/** The value of an attribute, as a facet answers it and a filter asks for it. */
const attributeValueVariants = [
  Schema.Struct({ kind: Schema.Literal('controlled'), valueId: attributeValueId }),
  Schema.Struct({
    kind: Schema.Literal('text'),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500), Schema.isTrimmed(), representable),
  }),
  Schema.Struct({ amount: decimal, kind: Schema.Literal('measurement'), unitId }),
  /** A state Catalog recorded explicitly; never the text of the same spelling and never a missing value. */
  Schema.Struct({ kind: Schema.Literal('special'), state: Schema.Literals(['UNKNOWN', 'NONE', 'NOT_APPLICABLE']) }),
] as const;
export const StorefrontSearchAttributeValueSchema = Schema.Union(attributeValueVariants);
export type StorefrontSearchAttributeValue = typeof StorefrontSearchAttributeValueSchema.Type;

/** The exact value an attribute value states: a measured value in its unit, whatever the spelling of its amount. */
const attributeValueKey = (value: StorefrontSearchAttributeValue): string =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      controlled: ({ kind, valueId }) => `${kind}:${valueId}`,
      measurement: ({ amount, kind, unitId: unit }) => `${kind}:${unit}:${canonicalDecimal(amount)}`,
      special: ({ kind, state }) => `${kind}:${state}`,
      text: ({ kind, text }) => `${kind}:${text}`,
    }),
  );

/** A range states at least one bound, and a lower bound never above the upper one. */
const attributeRange = Schema.Struct({
  max: Schema.optionalKey(decimal),
  min: Schema.optionalKey(decimal),
  unitId,
}).check(
  Schema.makeFilter(({ max, min }) =>
    max === undefined ? min !== undefined : min === undefined || compareDecimals(min, max) <= 0,
  ),
);

/** An attribute filter asks for distinct listed values or for one range in one unit, never both. */
const StorefrontSearchAttributeFilterSchema = Schema.Struct({
  attributeId,
  range: Schema.optionalKey(attributeRange),
  values: Schema.optionalKey(
    Schema.Array(StorefrontSearchAttributeValueSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(50),
      Schema.makeFilter((values) => new Set(values.map(attributeValueKey)).size === values.length),
    ),
  ),
}).check(Schema.makeFilter(({ range, values }) => (range === undefined) !== (values === undefined)));
export type StorefrontSearchAttributeFilter = typeof StorefrontSearchAttributeFilterSchema.Type;

const filterList = <Item extends Schema.Top>(item: Item) =>
  Schema.optionalKey(Schema.Array(item).check(Schema.isMaxLength(STOREFRONT_SEARCH_FILTER_MAXIMUM)));

/** A price is never below zero: an exact decimal in text form, without a sign. */
const priceBound = Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u));
const priceRangeDescription =
  'Signed-in B2C listings with `retail.pricing: "one_unit"` only. Matches a Product whose lowest one-unit pre-tax price among the `prices` it shows (those of its relevant Variants and packages; of an exact choice, that choice alone) lies within the bounds, both inclusive. A Product that shows no price (`prices: []`) never matches.';

/**
 * The Product price range, inclusive at both bounds: at least one bound, never a lower bound above the upper one. It
 * compares the lowest of the prices each Product shows, those of its relevant Variants and packages in the customer's
 * own one-unit price basis; a Product that shows no price never matches.
 */
export const StorefrontSearchPriceRangeSchema = Schema.Union([
  Schema.Struct({ max: Schema.optionalKey(priceBound), min: priceBound }).check(
    Schema.makeFilter(({ max, min }) => max === undefined || compareDecimals(min, max) <= 0),
  ),
  // A dropped lower bound must never turn an inverted range into a valid upper one.
  Schema.Struct({ max: priceBound, min: Schema.optionalKey(Schema.Never) }),
]).annotate({ description: priceRangeDescription });
export type StorefrontSearchPriceRange = typeof StorefrontSearchPriceRangeSchema.Type;

/** A stock amount in a Variant's own Unit: an exact decimal in canonical text form, never signed. */
const stockAmount = Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/u));
export const StorefrontSearchStockFilterSchema = Schema.Struct({
  inStock: Schema.optionalKey(Schema.Literal(true)),
  minimum: Schema.optionalKey(
    stockAmount.check(Schema.makeFilter((amount: string) => amount !== '0' || 'A minimum is above zero')),
  ),
})
  .annotate({
    description:
      "Requires `stock` and applies only over a complete answer of at most `limit` Products; a larger answer is REQUEST_TOO_LARGE. `inStock` keeps Products in stock. `minimum` keeps Products with an IN_STOCK Variant whose amount, in that Variant's Unit, is at least `minimum`. UNKNOWN never matches.",
  })
  .check(
    Schema.makeFilter(
      ({ inStock, minimum }) =>
        inStock !== undefined || minimum !== undefined || 'A stock filter states inStock, minimum or both',
    ),
  );
export type StorefrontSearchStockFilter = typeof StorefrontSearchStockFilterSchema.Type;

export const StorefrontSearchFiltersSchema = Schema.Struct({
  attributes: filterList(StorefrontSearchAttributeFilterSchema),
  brandIds: filterList(brandId),
  categoryIds: filterList(categoryId),
  /** Narrows a query or another filter; on its own it is no browse. */
  price: Schema.optionalKey(StorefrontSearchPriceRangeSchema),
  stock: Schema.optionalKey(StorefrontSearchStockFilterSchema),
});
export type StorefrontSearchFilters = typeof StorefrontSearchFiltersSchema.Type;

/**
 * The orders a storefront may ask for. `PRICE_ASC` and `PRICE_DESC` order by the same lowest price each Product shows,
 * with Products that show none last, ties and those by Product id; only signed-in B2C listings with
 * `retail.pricing: "one_unit"` have it.
 */
export const StorefrontSearchSortSchema = Schema.Literals([
  'RELEVANCE',
  'TITLE_ASC',
  'TITLE_DESC',
  'PRICE_ASC',
  'PRICE_DESC',
]);
export type StorefrontSearchSort = typeof StorefrontSearchSortSchema.Type;

const hasFilter = (filters: StorefrontSearchFilters | undefined) =>
  (filters?.attributes?.length ?? 0) + (filters?.brandIds?.length ?? 0) + (filters?.categoryIds?.length ?? 0) > 0;

const selectedMarketId = Schema.toEncoded(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed(), representable).pipe(
    Schema.brand('MarketId'),
  ),
);

export const StorefrontSearchStockQuestionSchema = Schema.Struct({ marketId: selectedMarketId }).annotate({
  description:
    "B2C only, never with `b2b`: asks the informational stock of each listed Product's Variants now, read by Availability in this Market's display purchasing context. Reserves nothing. With `retail`, the same Market; beside `retail.pricing` it is the stock of the Variants the prices are of.",
});
export type StorefrontSearchStockQuestion = typeof StorefrontSearchStockQuestionSchema.Type;

const retailProfileId = Schema.toEncoded(selector.pipe(Schema.brand('RetailCustomerProfileId')));

/** Customer Context must prove this exact profile for the signed-in customer on every request. */
export const StorefrontSearchRetailSchema = Schema.Struct({ marketId: selectedMarketId, retailProfileId }).annotate({
  description:
    'Select signed-in B2C discovery for one Retail profile of the signed-in customer. Requires Ontos-Customer-Session on every request; refused on B2B. Omit for Guest discovery. Answers only what that profile may see, never prices.',
});
export type StorefrontSearchRetail = typeof StorefrontSearchRetailSchema.Type;

/** The listing's Retail selection, which alone can ask for the customer's own display prices. */
export const StorefrontProductSearchRetailSchema = Schema.Struct({
  marketId: selectedMarketId,
  pricing: Schema.optionalKey(Schema.Literal('one_unit')),
  retailProfileId,
}).annotate({
  description:
    'Select a signed-in B2C public listing. Requires Ontos-Customer-Session. Omit for Guest discovery. Only explicit `pricing: "one_unit"` requests authorized display prices, and only it allows a price range or price order. Omit pricing when using a cursor.',
});
export type StorefrontProductSearchRetail = typeof StorefrontProductSearchRetailSchema.Type;

/** Customer Context must prove, on every page, that the signed-in representative acts for exactly this company. */
export const StorefrontSearchCompanySchema = Schema.Struct({
  counterpartyId: Schema.toEncoded(selector.pipe(Schema.brand('CounterpartyId'))),
  marketId: selectedMarketId,
}).annotate({
  description:
    'Select signed-in B2B discovery for one company the signed-in representative acts for. Required on the B2B Channel, refused on B2C; requires Ontos-Customer-Session on every page. Answers only what that company may see, never prices.',
});
export type StorefrontSearchCompany = typeof StorefrontSearchCompanySchema.Type;

/** One audience per question: a business buyer is never also a Retail shopper. */
const oneAudience = Schema.makeFilter(
  ({ b2b, retail }: { readonly b2b?: unknown; readonly retail?: unknown }) => b2b === undefined || retail === undefined,
);

/**
 * A Product search: a query, a browse of at least one filter, or both. `facets: true` asks for the facet groups of the
 * answer; left out, the answer has none. `limit` is at most 24.
 */
export const StorefrontProductSearchRequestSchema = Schema.Struct({
  b2b: Schema.optionalKey(StorefrontSearchCompanySchema),
  cursor: Schema.optionalKey(pageCursor),
  facets: Schema.optionalKey(Schema.Boolean),
  filters: Schema.optionalKey(StorefrontSearchFiltersSchema),
  limit: Schema.optionalKey(pageLimit),
  locale,
  query: Schema.optionalKey(query),
  retail: Schema.optionalKey(StorefrontProductSearchRetailSchema),
  sort: Schema.optionalKey(StorefrontSearchSortSchema),
  stock: Schema.optionalKey(StorefrontSearchStockQuestionSchema),
}).check(
  Schema.makeFilter(({ filters, query: text }) => text !== undefined || hasFilter(filters)),
  oneAudience,
  Schema.makeFilter(({ cursor, retail }) => cursor === undefined || retail?.pricing === undefined),
  // Only the signed-in customer's own released prices can order or narrow by price.
  Schema.makeFilter(
    ({ filters, retail, sort }) =>
      (filters?.price === undefined && sort !== 'PRICE_ASC' && sort !== 'PRICE_DESC') || retail?.pricing === 'one_unit',
  ),
  Schema.makeFilter(
    ({ filters, stock }) => filters?.stock === undefined || stock !== undefined || 'A stock filter requires stock',
  ),
  Schema.makeFilter(
    ({ cursor, filters }) =>
      filters?.stock === undefined || cursor === undefined || 'A stock filter answers one complete page',
  ),
  Schema.makeFilter(
    ({ b2b, stock }) => stock === undefined || b2b === undefined || 'Stock is answered for B2C storefronts only',
  ),
  Schema.makeFilter(
    ({ retail, stock }) =>
      stock === undefined ||
      retail === undefined ||
      stock.marketId === retail.marketId ||
      'Stock is asked in the selected Market',
  ),
);
export type StorefrontProductSearchRequest = typeof StorefrontProductSearchRequestSchema.Type;

/** A Full Search of Products, Categories and Content for one query; `cursor` and `limit` page the Products. */
export const StorefrontSearchRequestSchema = Schema.Struct({
  b2b: Schema.optionalKey(StorefrontSearchCompanySchema),
  cursor: Schema.optionalKey(pageCursor),
  filters: Schema.optionalKey(Schema.Struct({ stock: StorefrontSearchStockFilterSchema })),
  limit: Schema.optionalKey(pageLimit),
  locale,
  query,
  retail: Schema.optionalKey(StorefrontSearchRetailSchema),
  stock: Schema.optionalKey(StorefrontSearchStockQuestionSchema),
}).check(
  oneAudience,
  Schema.makeFilter(
    ({ filters, stock }) => filters?.stock === undefined || stock !== undefined || 'A stock filter requires stock',
  ),
  Schema.makeFilter(
    ({ cursor, filters }) =>
      filters?.stock === undefined || cursor === undefined || 'A stock filter answers one complete page',
  ),
  // Full Search `retail` selects a profile and Market only and never asks prices, so stock never meets Retail pricing.
  Schema.makeFilter(
    ({ b2b, stock }) => stock === undefined || b2b === undefined || 'Stock is answered for B2C storefronts only',
  ),
  Schema.makeFilter(
    ({ retail, stock }) =>
      stock === undefined ||
      retail === undefined ||
      stock.marketId === retail.marketId ||
      'Stock is asked in the selected Market',
  ),
);
export type StorefrontSearchRequest = typeof StorefrontSearchRequestSchema.Type;

/** Suggestions for the text typed so far. */
export const StorefrontSearchSuggestionsRequestSchema = Schema.Struct({
  b2b: Schema.optionalKey(StorefrontSearchCompanySchema),
  locale,
  query: query.check(Schema.isMinLength(1)),
  retail: Schema.optionalKey(StorefrontSearchRetailSchema),
}).check(oneAudience);
export type StorefrontSearchSuggestionsRequest = typeof StorefrontSearchSuggestionsRequestSchema.Type;

/** The text that matched: which public field, and how. An attribute is never named in a match. */
const textMatch = Schema.Struct({
  field: Schema.Literals([
    'ATTRIBUTE',
    'BRAND_NAME',
    'CATEGORY_TITLE',
    'PRODUCT_DESCRIPTION',
    'PRODUCT_TITLE',
    'VARIANT_AXIS_VALUE',
  ]),
  kind: Schema.Literal('text'),
  mechanism: Schema.Literals(['DIRECT', 'EXACT_TITLE', 'MORPHOLOGY', 'PREFIX', 'SYNONYM', 'TYPO']),
});
/** A code matched; `historical` when it is a code the Product's Variant no longer carries. */
const codeMatch = Schema.Struct({
  code: Schema.Literals(['GTIN', 'SKU']),
  historical: Schema.Boolean,
  kind: Schema.Literal('code'),
});
/** An applied filter the Product satisfies; the filter's kind only, never its value. */
const filterMatch = Schema.Struct({
  filter: Schema.Literals(['ATTRIBUTE', 'BRAND', 'CATEGORY']),
  kind: Schema.Literal('filter'),
});
export const StorefrontSearchMatchSchema = Schema.Union([textMatch, codeMatch, filterMatch]);
export type StorefrontSearchMatch = typeof StorefrontSearchMatchSchema.Type;

export const StorefrontSearchExactTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('variant'), variantId }),
  Schema.Struct({ kind: Schema.Literal('package'), packageId, variantId }),
]).annotate({
  description:
    'Exact code match within this Product, not a purchase grant. A Variant link selects that Variant. A package match retains both IDs but links to the Product canonical without preselection.',
});
export type StorefrontSearchExactTarget = typeof StorefrontSearchExactTargetSchema.Type;

/**
 * Search passes on only addresses confirmed for this answer. An exact Variant link selects that Variant.
 * A package links to the Product canonical with navigationHint not_applied. Unroutable Categories and Content are omitted.
 */
export const StorefrontSearchLinkSchema = Schema.Union([
  Schema.Struct({
    navigationHint: Schema.optionalKey(Schema.Literals(['applied', 'not_applied'])),
    state: Schema.Literal('available'),
    url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
  }),
  Schema.Struct({
    reason: Schema.Literals(['NO_ROUTE', 'TEMPORARILY_UNAVAILABLE']),
    state: Schema.Literal('unavailable'),
  }),
]).annotate({
  description:
    'The public address confirmed by the owning storefront for this answer. An exact Variant link selects that Variant. A package links to the Product canonical with navigationHint not_applied. NO_ROUTE means a Product has no public route; Categories and Content without routes are omitted. TEMPORARILY_UNAVAILABLE means no address was confirmed.',
});
export type StorefrontSearchLink = typeof StorefrontSearchLinkSchema.Type;

/** One Product, once however many of its Variants matched, with why it matched. */
export const StorefrontSearchProductSchema = Schema.Struct({
  link: StorefrontSearchLinkSchema,
  matches: Schema.Array(StorefrontSearchMatchSchema),
  name,
  productId,
  /** Omission requests the Product alone; clients must not infer a choice from matches. */
  exactTarget: Schema.optionalKey(StorefrontSearchExactTargetSchema),
});
export type StorefrontSearchProduct = typeof StorefrontSearchProductSchema.Type;

export const StorefrontSearchCategorySchema = Schema.Struct({
  categoryId,
  link: StorefrontSearchLinkSchema,
  name,
});
export type StorefrontSearchCategory = typeof StorefrontSearchCategorySchema.Type;

/** One published Content unit: the use (`useKey`) and language it is published for. */
export const StorefrontSearchContentSchema = Schema.Struct({
  contentId: Schema.toEncoded(name.pipe(Schema.brand('ContentId'))),
  language: name,
  link: StorefrontSearchLinkSchema,
  name,
  useKey: Schema.toEncoded(name.pipe(Schema.brand('ContentUseKey'))),
});
export type StorefrontSearchContent = typeof StorefrontSearchContentSchema.Type;

export const StorefrontSearchDisplayPriceSchema = Schema.Struct({
  ...StorefrontPriceSchema.members[0].fields,
  packageId: Schema.optionalKey(packageId),
  quantity: Schema.Literal('1'),
});
export type StorefrontSearchDisplayPrice = typeof StorefrontSearchDisplayPriceSchema.Type;

const listingPriceMaximum = 30;
const stockState = Schema.Literals(['IN_STOCK', 'OUT_OF_STOCK', 'UNKNOWN']);
const variantStock = Schema.Struct({
  available: Schema.optionalKey(Schema.Struct({ amount: stockAmount, unitId })),
  state: stockState,
  variantId,
}).check(
  Schema.makeFilter(
    ({ available, state }) =>
      (state === 'UNKNOWN') === (available === undefined) || 'Only a proven stock state states its amount',
  ),
);
export const storefrontProductStockState = (
  variants: readonly { readonly state: typeof stockState.Type }[],
): typeof stockState.Type => {
  if (variants.some(({ state }) => state === 'IN_STOCK')) {
    return 'IN_STOCK';
  }
  return variants.length > 0 && variants.every(({ state }) => state === 'OUT_OF_STOCK') ? 'OUT_OF_STOCK' : 'UNKNOWN';
};
export const StorefrontSearchStockSchema = Schema.Struct({
  state: stockState,
  variants: Schema.Array(variantStock).check(Schema.isMaxLength(listingPriceMaximum)),
})
  .annotate({
    description:
      'The informational stock of a Product now, never a reservation or purchase promise. `state` is IN_STOCK when a Variant is, OUT_OF_STOCK when all are, otherwise UNKNOWN. Each Variant states its stock and, only when proven, its amount in its own Unit, never summed across Variants.',
  })
  .check(
    Schema.makeFilter(
      ({ state, variants }) =>
        state === storefrontProductStockState(variants) ||
        'A Product is in stock when a Variant is, out of stock when all are',
    ),
  );
export type StorefrontSearchStock = typeof StorefrontSearchStockSchema.Type;

const listingProduct = Schema.Struct({
  ...StorefrontSearchProductSchema.fields,
  prices: Schema.optionalKey(
    Schema.Array(StorefrontSearchDisplayPriceSchema).check(Schema.isMaxLength(listingPriceMaximum)).annotate({
      description:
        'Only on a signed-in `retail.pricing: "one_unit"` answer whose prices were released: the customer\'s own price of each relevant Variant and package of the Product, or of an `exactTarget` that choice alone; under `filters.stock` with `metricScope: MATCHING_SELECTIONS`, only of those that pass it. The same prices order it and match it against a price range. `[]`: this customer has no price for any of them, because Pricing proved there is none, or Catalog hands over none of them to price. Never zero, and no availability.',
    }),
  ),
  stock: Schema.optionalKey(StorefrontSearchStockSchema),
});
const stockedProduct = Schema.Struct({
  ...StorefrontSearchProductSchema.fields,
  stock: Schema.optionalKey(StorefrontSearchStockSchema),
});

/** An exact choice answers its own price, or `prices: []` when Pricing proved it has none for this customer. */
const pricedSelectionMatches = ({ exactTarget, prices }: typeof listingProduct.Type) => {
  if (prices === undefined) {
    return false;
  }
  if (exactTarget === undefined) {
    const selections = new Set(prices.map((price) => `${price.variantId}:${price.packageId ?? ''}`));
    return selections.size === prices.length;
  }
  const [price] = prices;
  return (
    price === undefined ||
    (prices.length === 1 &&
      price.variantId === exactTarget.variantId &&
      price.packageId === (exactTarget.kind === 'package' ? exactTarget.packageId : undefined))
  );
};

/** One page of Products. `total` is present only when the count is exact; `nextCursor` only when more follow. */
/** A page or group of public Products: at most one page. */
const products = Schema.Array(StorefrontSearchProductSchema).check(Schema.isMaxLength(STOREFRONT_SEARCH_PAGE_MAXIMUM));

const productPageFields = {
  nextCursor: Schema.optionalKey(pageCursor),
  total: Schema.optionalKey(count),
};

const facetKey = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('category') }),
  Schema.Struct({ kind: Schema.Literal('brand') }),
  Schema.Struct({ attributeId, kind: Schema.Literal('attribute') }),
]);
/** The key of a facet group Search counts: every group but the Price facet's range. */
export type StorefrontSearchFacetKey = typeof facetKey.Type;
export const StorefrontSearchFacetValueSchema = Schema.Union([
  Schema.Struct({ categoryId, kind: Schema.Literal('category') }),
  Schema.Struct({ brandId, kind: Schema.Literal('brand') }),
  ...attributeValueVariants,
]);
export type StorefrontSearchFacetValue = typeof StorefrontSearchFacetValueSchema.Type;

const priceFacetDescription =
  'Signed-in B2C listings with `retail.pricing: "one_unit"` and `facets: true` only, where the storefront offers the Price facet. `min` and `max` are the lowest and highest Product price of the answer under every other filter, `filters.stock` included and `filters.price` not, over the Products that have a price for this customer; Products without one are left out. A Product\'s price here is the one `filters.price` and both price sorts compare: the lowest comparable one-unit pre-tax price of its relevant Variants and packages, in one currency and Unit. Under broad Variant compatibility an exact code hit shows only its exact price in `items[].prices` while its relevant Variants are every matched one, so `min` can be a price no item shows. Choosing `min` to `max` as `filters.price` keeps every Product of the answer that has a price. Absent when no Product of the answer has a price or their prices share no currency and Unit.';

/**
 * One facet group: the values with the number of Products the answer would have with each added, the range of one
 * measured attribute in one unit, or the Product price range of a priced answer. An unknown value is never zero.
 */
export const StorefrontSearchFacetSchema = Schema.Union([
  Schema.Struct({
    key: facetKey,
    kind: Schema.Literal('values'),
    values: Schema.Array(Schema.Struct({ count, value: StorefrontSearchFacetValueSchema })),
  }),
  Schema.Struct({ key: facetKey, kind: Schema.Literal('range'), max: decimal, min: decimal, unitId }),
  Schema.Struct({
    count,
    key: Schema.Struct({ kind: Schema.Literal('stock') }),
    kind: Schema.Literal('in_stock'),
  }).annotate({
    description:
      'The number of Products a complete answer would have with `filters.stock.inStock` added, evaluated like the answer under its other filters and its `metricScope`, never recounted from the returned page; under `filters.stock`, every Product of the answer.',
  }),
  Schema.Struct({
    currencyCode: StorefrontCurrencyCodeSchema,
    key: Schema.Struct({ kind: Schema.Literal('price') }),
    kind: Schema.Literal('range'),
    max: priceBound,
    min: priceBound,
    unitId,
  })
    .annotate({ description: priceFacetDescription })
    .check(Schema.makeFilter(({ max, min }) => compareDecimals(min, max) <= 0)),
]);
export type StorefrontSearchFacet = typeof StorefrontSearchFacetSchema.Type;

const uncountedFacet = Schema.Struct({
  key: facetKey,
  values: Schema.Struct({ value: StorefrontSearchFacetValueSchema }).pipe(Schema.Array, Schema.optionalKey),
}).annotate({
  description:
    'A facet group of an answer under `filters.price` or `filters.stock` whose counts cannot be stated exactly from that complete answer alone: choosing one of its values could bring in Products the answer does not hold, would need the stock of a Variant the answer did not read or another exact code target than an item shows, or counting the group would take more than 24 evaluations of the answer. A measured range group is always listed here under those filters, without values. Its values can still be chosen as filters; how many Products each would give is unknown, never zero.',
});

/**
 * The facet groups a Product search asked for. `unavailable` when Search cannot count them yet: the Products are still
 * answered, and an unknown count is never stated as zero. Under `filters.price` or `filters.stock` each counted group
 * states, per value, the number of Products the answer would have with that value added under the same filters;
 * `uncounted` lists, in the order the groups are counted, those that cannot be counted exactly.
 */
export const StorefrontSearchFacetsSchema = Schema.Union([
  Schema.Struct({
    items: Schema.Array(StorefrontSearchFacetSchema),
    state: Schema.Literal('ready'),
    uncounted: uncountedFacet.pipe(Schema.Array, Schema.optionalKey),
  }),
  Schema.Struct({ state: Schema.Literal('unavailable') }),
]);
export type StorefrontSearchFacets = typeof StorefrontSearchFacetsSchema.Type;

/** A question without searchable text answers no result; it is not a refusal. */
export const StorefrontSearchEmptyQuerySchema = Schema.Struct({ state: Schema.Literal('empty_query') });
/** Only an explicit Tenant or Storefront setting turns a group off; readiness never does. */
export const StorefrontSearchDisabledSchema = Schema.Struct({ state: Schema.Literal('disabled') });

/**
 * A priced question whose prices Pricing could not release now, whether it refused, failed or did not answer in time:
 * the verified Products are still answered, each without `prices`. Unknown, never zero, and no availability.
 */
export const StorefrontSearchPricingSchema = Schema.Struct({ state: Schema.Literal('unavailable') }).annotate({
  description:
    'Present only on a signed-in `retail.pricing: "one_unit"` answer whose prices could not be released now, whatever kept Pricing from answering: the Products are the complete verified page, none has `prices`, and a missing price is unknown, never zero. Retry later for prices.',
});
export type StorefrontSearchPricing = typeof StorefrontSearchPricingSchema.Type;

const stockOutage = Schema.Struct({ state: Schema.Literal('unavailable') }).annotate({
  description:
    'Present only when stock was asked but Availability could not answer now: no item states stock, and a missing stock is unknown, never zero.',
});

const metricScope = Schema.Literals(['MATCHING_SELECTIONS', 'PRODUCT_LEVEL']).annotate({
  description:
    'Present exactly when the question asked `retail.pricing` or `stock`: the storefront policy that the prices and stock of each item, a price order, `filters.price` and `filters.stock` follow. `MATCHING_SELECTIONS`: only the Variants and packages that match every other condition of the question. `PRODUCT_LEVEL`: the whole Product, so the lowest price or an in-stock Variant may be another Variant than the one a filter names; every price and every stock line names its own Variant or package. An item with an `exactTarget` shows the price of that choice alone under either policy.',
});

const offeredSorts = Schema.Array(StorefrontSearchSortSchema).check(Schema.isUnique()).annotate({
  description:
    'The orders this storefront offers for this question, in its configured order: ask one as `sort`. `PRICE_ASC` and `PRICE_DESC` only on a signed-in `retail.pricing: "one_unit"` answer whose prices were released. Both orders and `filters.price` require all visible matches before the range to fit one page (at most 24 Products); otherwise the priced request answers REQUEST_TOO_LARGE.',
});

export const StorefrontProductSearchResultsSchema = Schema.Struct({
  items: Schema.Array(listingProduct).check(Schema.isMaxLength(STOREFRONT_SEARCH_PAGE_MAXIMUM)),
  ...productPageFields,
  facets: Schema.optionalKey(StorefrontSearchFacetsSchema),
  metricScope: Schema.optionalKey(metricScope),
  pricing: Schema.optionalKey(StorefrontSearchPricingSchema),
  sort: StorefrontSearchSortSchema,
  sorts: Schema.optionalKey(offeredSorts),
  state: Schema.Literal('results'),
  stock: Schema.optionalKey(stockOutage),
}).check(
  // `pricing` states the degraded answer of a priced question, which is always a complete, nonempty page.
  Schema.makeFilter(
    ({ items, nextCursor, pricing, total }) =>
      pricing === undefined ||
      (nextCursor === undefined &&
        items.length > 0 &&
        total === items.length &&
        items.every(({ prices }) => prices === undefined)),
  ),
  Schema.makeFilter(
    ({ items, nextCursor, pricing, total }) =>
      items.every(({ prices }) => prices === undefined) ||
      (pricing === undefined &&
        nextCursor === undefined &&
        total === items.length &&
        new Set(items.map((item) => item.productId)).size === items.length &&
        items.every(pricedSelectionMatches) &&
        items.reduce((sum, { prices }) => sum + (prices?.length ?? 0), 0) <= listingPriceMaximum),
  ),
  // Only a complete priced answer states a price range, once at most.
  Schema.makeFilter(({ facets, items }) => {
    const groups = facets?.state === 'ready' ? facets.items.filter(({ key }) => key.kind === 'price').length : 0;
    return groups === 0 || (groups === 1 && items.length > 0 && items.every(({ prices }) => prices !== undefined));
  }),
  Schema.makeFilter(({ items, stock }) => stock === undefined || items.every((item) => item.stock === undefined)),
  // An answer without released prices offers no order by them.
  Schema.makeFilter(
    ({ pricing, sorts = [] }) =>
      pricing === undefined || sorts.every((offered) => offered !== 'PRICE_ASC' && offered !== 'PRICE_DESC'),
  ),
);
export type StorefrontProductSearchResults = typeof StorefrontProductSearchResultsSchema.Type;

/**
 * The answer of a Product search. A cursor that no longer belongs to the serving result is the declared refusal
 * SEARCH_RESTART_REQUIRED: start again from the first page.
 */
export const StorefrontProductSearchResponseSchema = Schema.Union([
  StorefrontSearchEmptyQuerySchema,
  StorefrontProductSearchResultsSchema,
]);
export type StorefrontProductSearchResponse = typeof StorefrontProductSearchResponseSchema.Type;

const readyGroup = <Item extends Schema.Top>(item: Item) =>
  Schema.Union([
    Schema.Struct({
      items: Schema.Array(item).check(Schema.isMaxLength(STOREFRONT_SEARCH_PAGE_MAXIMUM)),
      state: Schema.Literal('ready'),
    }),
    StorefrontSearchDisabledSchema,
  ]);
export const StorefrontSearchCategoryGroupSchema = readyGroup(StorefrontSearchCategorySchema);
export type StorefrontSearchCategoryGroup = typeof StorefrontSearchCategoryGroupSchema.Type;
export const StorefrontSearchContentGroupSchema = readyGroup(StorefrontSearchContentSchema);
export type StorefrontSearchContentGroup = typeof StorefrontSearchContentGroupSchema.Type;

const StorefrontSearchGroupSchema = Schema.Literals(['PRODUCTS', 'CATEGORIES', 'CONTENT']);
/**
 * The order to present the groups in, as the Tenant or storefront configured it (Products, Categories, Content by
 * default): every group exactly once, a disabled or empty one included. It never depends on what a group holds.
 */
export const StorefrontSearchGroupOrderSchema = Schema.Array(StorefrontSearchGroupSchema).check(
  Schema.isBetweenLength(StorefrontSearchGroupSchema.literals.length, StorefrontSearchGroupSchema.literals.length),
  Schema.isUnique(),
);

export const StorefrontSearchResultsSchema = Schema.Struct({
  categories: StorefrontSearchCategoryGroupSchema,
  content: StorefrontSearchContentGroupSchema,
  groupOrder: StorefrontSearchGroupOrderSchema,
  products: Schema.Struct({
    items: Schema.Array(stockedProduct).check(Schema.isMaxLength(STOREFRONT_SEARCH_PAGE_MAXIMUM)),
    ...productPageFields,
  }),
  state: Schema.Literal('results'),
  stock: Schema.optionalKey(stockOutage),
}).check(
  Schema.makeFilter(
    ({ products: page, stock }) => stock === undefined || page.items.every((item) => item.stock === undefined),
  ),
);
export type StorefrontSearchResults = typeof StorefrontSearchResultsSchema.Type;

/** The answer of a Full Search; a stale cursor is SEARCH_RESTART_REQUIRED, as for a Product search. */
export const StorefrontSearchResponseSchema = Schema.Union([
  StorefrontSearchEmptyQuerySchema,
  StorefrontSearchResultsSchema,
]);
export type StorefrontSearchResponse = typeof StorefrontSearchResponseSchema.Type;

/** Each group appears at most once. */
export const StorefrontSearchSuggestionsSchema = Schema.Struct({
  groups: Schema.Array(
    Schema.Union([
      Schema.Struct({ group: Schema.Literal('PRODUCTS'), items: products }),
      Schema.Struct({
        group: Schema.Literal('CATEGORIES'),
        items: Schema.Array(StorefrontSearchCategorySchema).check(Schema.isMaxLength(STOREFRONT_SEARCH_PAGE_MAXIMUM)),
      }),
      Schema.Struct({
        group: Schema.Literal('CONTENT'),
        items: Schema.Array(StorefrontSearchContentSchema).check(Schema.isMaxLength(STOREFRONT_SEARCH_PAGE_MAXIMUM)),
      }),
    ]),
  ).check(Schema.makeFilter((groups) => new Set(groups.map(({ group }) => group)).size === groups.length)),
  state: Schema.Literal('suggestions'),
});
export type StorefrontSearchSuggestions = typeof StorefrontSearchSuggestionsSchema.Type;

export const StorefrontSearchSuggestionsResponseSchema = Schema.Union([
  StorefrontSearchEmptyQuerySchema,
  StorefrontSearchDisabledSchema,
  StorefrontSearchSuggestionsSchema,
]);
export type StorefrontSearchSuggestionsResponse = typeof StorefrontSearchSuggestionsResponseSchema.Type;

/*
 * The preview (#1772 I9): a staff member's draft of the search configuration compared with the live one for one
 * query, as a Guest or with the authorized `retail` or `b2b` selection and its own Ontos-Customer-Session. The staff member authorizes the exact request in
 * Commerce Search and receives a single-use receipt; the storefront backend sends it here with that same request.
 */
export const StorefrontSearchPreviewRequestSchema = Schema.Struct({
  b2b: Schema.optionalKey(StorefrontSearchCompanySchema),
  executionNonce: selector,
  explain: Schema.optionalKey(Schema.Struct({ productId })),
  limit: Schema.optionalKey(pageLimit),
  locale,
  query,
  receipt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  retail: Schema.optionalKey(StorefrontSearchRetailSchema),
  revisionId,
})
  // Annotated before the check: an annotation after it describes the check, and the document loses it.
  .annotate({
    description:
      'The exact request a staff member authorized in Commerce Search (staff-preview-authorize) and the receipt it answered. `executionNonce`, `revisionId`, `query`, `locale`, `limit`, `explain` and the `retail` or `b2b` selection must be those the receipt was issued for; the storefront is the one of the token.',
  })
  .check(oneAudience);
export type StorefrontSearchPreviewRequest = typeof StorefrontSearchPreviewRequestSchema.Type;

const previewSide = Schema.Struct({
  groupOrder: StorefrontSearchGroupOrderSchema,
  productIds: Schema.Array(productId).check(Schema.isMaxLength(STOREFRONT_SEARCH_PAGE_MAXIMUM)),
  total: count,
});
const merchandisingRuleId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const previewExplained = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('not_in_answer') }),
  Schema.Struct({
    kind: Schema.Literal('in_answer'),
    matches: Schema.Array(
      Schema.Struct({
        match: StorefrontSearchMatchSchema,
        queryTerms: Schema.Array(Schema.String.check(Schema.isMinLength(1))),
      }),
    ),
    merchandising: Schema.optionalKey(
      Schema.Struct({
        boosts: Schema.Array(merchandisingRuleId),
        buries: Schema.Array(merchandisingRuleId),
        clamped: Schema.Boolean,
      }),
    ),
    pinned: Schema.Boolean,
    position: Schema.Int.check(Schema.isBetween({ maximum: STOREFRONT_SEARCH_PAGE_MAXIMUM, minimum: 1 })),
  }),
]);
export type StorefrontSearchPreviewExplained = typeof previewExplained.Type;

/** Live and draft first pages side by side, one Product explained on both, or the blank question. */
export const StorefrontSearchPreviewResponseSchema = Schema.Union([
  StorefrontSearchEmptyQuerySchema,
  Schema.Struct({ live: previewSide, proposed: previewSide, state: Schema.Literal('comparison') }),
  Schema.Struct({ live: previewExplained, proposed: previewExplained, state: Schema.Literal('explanation') }),
]);
export type StorefrontSearchPreviewResponse = typeof StorefrontSearchPreviewResponseSchema.Type;

/** A restarted continuation is the one refusal a paged question adds. */
const pagedSearchCodes = [...anonymousSearchCodes, 'SEARCH_RESTART_REQUIRED'] as const;

/**
 * The anonymous visitor or a signed-in Retail shopper of a B2C storefront, or the signed-in representative of one
 * company on a B2B storefront.
 */
const everyAudience = { actors: ['guest', 'retail', 'b2b'], channels: ['B2C', 'B2B'] } as const;
const discoveryProof = `${CUSTOMER_CONTEXT}.api.issue-storefront-discovery-proof`;
const retailPermission =
  'With retail, Customer Context requires commerce.customer-context.issue-storefront-discovery-proof.read and retail.profile.read on the selected profile.';
const retailPurpose =
  'On the B2C Channel, `retail` with Ontos-Customer-Session on every page selects a Retail profile of the signed-in customer: Customer Context proves the selection, Commerce Search answers only the Products Assortment discloses for that profile, a refused or revoked selection answers PROFILE_ACCESS_DENIED and never falls back to Guest, and no prices are answered. `retail` never combines with `b2b`.';
const companyPermission =
  'With b2b, Customer Context requires commerce.customer-context.issue-storefront-discovery-proof.read and an ACTIVE counterparty.profile.read grant of the selected company for this storefront.';
const companyPurpose =
  'On the B2B Channel, `b2b` with Ontos-Customer-Session on every page selects the one company the signed-in representative acts for: Customer Context proves the selection, Commerce Search answers only what that company may see, a refused or revoked selection answers PROFILE_ACCESS_DENIED and never falls back to Guest, and no prices are answered.';

const stockPermission =
  'With `stock`, Customer Context (storefront purchasing context) and Availability (commerce.availability.current-availability-set.read) admit the commerce.storefront-client workload.';
/** What a B2C question that asks `stock` answers, on the listing and on Full Search alike. */
const stockPurpose =
  'B2C `stock: { marketId }` asks the stock of each listed Product now: a Product state and, per relevant Variant, its state and, only when proven, its amount in the own Unit of that Variant, never summed across Variants. Availability reads it once per page in the display purchasing context of the Market; it reserves and promises nothing. `filters.stock` (`inStock`, `minimum`) keeps only matching Products of a complete answer, and `total` counts them; an answer that does not fit one page, or a page that names more Variants than one Availability read holds (30), answers REQUEST_TOO_LARGE. When Availability cannot answer, the answer states `stock: { state: unavailable }` without item stock, or PRODUCT_DATA_UNAVAILABLE under a stock filter. UNKNOWN is never out of stock. Never with `b2b`. Beside `retail.pricing: "one_unit"` the same complete answer is filtered first by stock, then by price, under the answer\'s `metricScope`: with `MATCHING_SELECTIONS` a Product keeps only the Variants it shows that pass `filters.stock` (a package never passes: Availability states no stock for one), fails when none is left, and shows, orders and ranges by the prices of what is left; with `PRODUCT_LEVEL` a Product passes when any Variant it lists passes and keeps every price it shows.';
const listingStockPurpose = `${stockPurpose} A complete answer that asked facets adds one in_stock count. Under \`filters.stock\` every counted group states, per value, the number of Products the answer would have with that value added under the same filters, or is listed in \`facets.uncounted\` when no exact count can be stated from the answer.`;

/** The edge's own test drives each question through the boundary, with Storefront Registry and Search scripted. */
const searchTests = [edgeTest('search-routes', 'RD-01')];

const searchEndpoints = [
  HttpApiEndpoint.post('list', '/storefront/v1/product-searches', {
    error: storefrontProblemSchemas,
    payload: StorefrontProductSearchRequestSchema,
    success: StorefrontProductSearchResponseSchema,
  }),
  HttpApiEndpoint.post('full', '/storefront/v1/searches', {
    error: storefrontProblemSchemas,
    payload: StorefrontSearchRequestSchema,
    success: StorefrontSearchResponseSchema,
  }),
  HttpApiEndpoint.post('suggestions', '/storefront/v1/search-suggestions', {
    error: storefrontProblemSchemas,
    payload: StorefrontSearchSuggestionsRequestSchema,
    success: StorefrontSearchSuggestionsResponseSchema,
  }),
  HttpApiEndpoint.post('preview', '/storefront/v1/search-previews', {
    error: storefrontProblemSchemas,
    payload: StorefrontSearchPreviewRequestSchema,
    success: StorefrontSearchPreviewResponseSchema,
  }),
] as const;

export const SearchChannelApi = HttpApi.make('SearchChannelApi').add(
  HttpApiGroup.make('search')
    .add(...searchEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(searchEndpoints, {
        full: publicRead({
          audience: everyAudience,
          errorCodes: [...pagedSearchCodes, ...customerReadCodes, 'PRODUCT_DATA_UNAVAILABLE'],
          ownerOperations: [discoveryProof, STOREFRONT_SEARCH, STOREFRONT_PURCHASING_CONTEXT, CURRENT_AVAILABILITY_SET],
          permission: `${STOREFRONT_WORKLOAD_PERMISSION}. ${retailPermission} ${companyPermission} ${stockPermission}`,
          positive: searchTests,
          purpose: `A question (ADR-0037, decision 8, proposed): Products, Categories and Content the anonymous visitor or the selected signed-in customer may see for one query, sent as the JSON body of a POST that answers 200 and creates nothing. \`cursor\` and \`limit\` page the Products; a cursor of a result that is no longer served answers SEARCH_RESTART_REQUIRED. A group the Tenant or storefront turned off answers its \`disabled\` state; \`groupOrder\` names the three groups in the configured order. ${retailPurpose} ${companyPurpose} Categories and Content stay the public ones. ${stockPurpose}`,
        }),
        list: publicRead({
          audience: everyAudience,
          errorCodes: [...pagedSearchCodes, ...customerReadCodes, 'PRODUCT_DATA_UNAVAILABLE'],
          ownerOperations: [
            discoveryProof,
            STOREFRONT_PRODUCT_SEARCH,
            STOREFRONT_PURCHASING_CONTEXT,
            CUSTOMER_PURCHASING_CONTEXT,
            PRICING_ALTERNATIVES,
            CURRENT_AVAILABILITY_SET,
          ],
          permission: `Registry and Search admit the commerce.storefront-client workload. ${retailPermission} Pricing also requires commerce.customer-context.customer-purchasing-context.read and commerce.pricing.alternatives.read. ${companyPermission} ${stockPermission}`,
          positive: searchTests,
          purpose:
            'A question (ADR-0037, decision 8, proposed): the ranked, faceted public B2C Product listing for a query, filters or both, sent as the JSON body of a POST that answers 200 and creates nothing. Omit `retail` for Guest discovery. Supply `retail` and Ontos-Customer-Session on every page for signed-in discovery; a failed check never falls back to Guest. No private visibility. Only signed-in B2C `retail.pricing: "one_unit"` requests authorized pre-tax display prices for a complete page of 1–24 hits whose Variants and packages the customer may see number at most 30; no match answers empty results, and more matches, or more of those Variants and packages, than one priced page holds answers REQUEST_TOO_LARGE before any price is read (narrow the question; a retry cannot help). Each Product shows the prices of its relevant Variants and packages, and of an exact choice that choice alone; `prices: []` means this customer has no price for any of them (Pricing proved none, or Catalog hands over none of them to price), never zero. When Pricing alone refuses, fails or does not answer in time, the same verified Products are answered without `prices` and with `pricing: { state: "unavailable" }`, the same answer whatever the cause; a refused or failed customer, profile or discovery check, or a request Pricing rejects, is never degraded this way. `filters.price` and `sort: PRICE_ASC | PRICE_DESC` require that priced request and compare each Product by the lowest of exactly the prices it shows, across the complete answer; a Product that shows none never matches a price range and comes last in a price order, ties and those by Product id, so an answer where no Product shows a price is ordered by Product id and matches no range (empty results). Under a price range each counted facet group states, per value, the number of Products the answer would have with that value added, by the same minimum and range, or is listed in `facets.uncounted` when no exact count can be stated from the answer; such counts are never taken from the returned page. With `facets: true`, where the storefront offers the Price facet, the counted facets add one `{ key: { kind: "price" }, kind: "range" }` group: the lowest and highest of those Product minima before any price range, over exactly the prices each item shows; a Product that shows none is left out. Without released prices (`pricing: unavailable`) a price order, a price range or the Price facet range answers CUSTOMER_DATA_UNAVAILABLE, never an unpriced order, range or bounds. A missing price is unknown, not zero. A cursor of a result that is no longer served answers SEARCH_RESTART_REQUIRED: start again from the first page. ' +
            `${companyPurpose} \`b2b\` never combines with \`retail\`. ${listingStockPurpose}`,
        }),
        preview: publicRead({
          audience: everyAudience,
          errorCodes: [...anonymousSearchCodes, ...customerReadCodes],
          ownerOperations: [discoveryProof, GUEST_PREVIEW],
          permission: `${STOREFRONT_WORKLOAD_PERMISSION}. ${retailPermission} ${companyPermission} Commerce Search admits the receipt once, within 30 seconds, for this Tenant, selling company, storefront and release, and only for the exact request a staff member with commerce.search.preview.authorize authorized.`,
          positive: searchTests,
          purpose:
            "A question (ADR-0037, decision 8, proposed): a staff member's draft of the search configuration compared with the live one for one query, as a Guest or with the authorized `retail` or `b2b` selection and its own Ontos-Customer-Session, sent as the JSON body of a POST that answers 200 and creates nothing. The staff member authorizes the exact request in Commerce Search and receives a single-use receipt that lives 30 seconds; the storefront backend sends it with the same `executionNonce`, `revisionId`, `query`, `locale`, `limit` and `explain`. Without `explain` both first pages are compared: each side's group order, Product ids and total. With `explain` naming one Product, each side states whether that page holds it, its position, whether a pin placed it, its matches with the query words that matched, and the merchandising rules that applied only when the receipt allows them. A receipt used again, expired, of another storefront or release, or for another request answers STOREFRONT_NOT_PERMITTED. Nothing is kept, no shopper sees a preview and the live configuration does not change.",
        }),
        suggestions: publicRead({
          audience: everyAudience,
          errorCodes: [...anonymousSearchCodes, ...customerReadCodes],
          ownerOperations: [discoveryProof, STOREFRONT_SEARCH_SUGGESTIONS],
          permission: `${STOREFRONT_WORKLOAD_PERMISSION}. ${retailPermission} ${companyPermission}`,
          positive: searchTests,
          purpose: `A question (ADR-0037, decision 8, proposed): suggestions of Products, Categories and Content for the text typed so far, sent as the JSON body of a POST that answers 200 and creates nothing. ${retailPurpose} ${companyPurpose} Categories and Content stay the public ones.`,
        }),
      }),
    ),
);
