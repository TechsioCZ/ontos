import { CATALOG_SEARCH_PRICING_TARGET_LIMIT } from '@app/catalog-selection-contracts/catalog-search-pricing';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { GuestStorefrontDiscoveryContextRequestSchema } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { Schema } from 'effect';

import { DiscoveryProductHitsSchema } from './discovery-result.ts';
import {
  FacetAttributeDefinitionRefSchema,
  FacetBrandRefSchema,
  FacetDecimalSchema,
  FacetGroupsSchema,
  FacetKeySchema,
  FacetUnitRefSchema,
  FacetValueSchema,
  compareFacetDecimals,
  facetValueKey,
} from './facets.ts';
import { CommerceSearchCategoryHitSchema, CommerceSearchContentHitSchema } from './identity.ts';
import { canonicalCatalogRefCheck } from './target-hint.ts';

/**
 * The public storefront discovery contract of Commerce Search: what a storefront may ask for a Product listing, a Full
 * Search or suggestions, and every answer it can receive. The request is the whole body of one JSON POST; the query
 * text is never part of a URL, a header, a correlation id or a log.
 */

/**
 * Strict decoding is an obligation of every boundary that decodes these schemas: an undeclared member is refused, never
 * dropped. A schema annotation does not enforce it, so a decoder passes these options explicitly.
 */
export const STOREFRONT_SEARCH_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;

const notNul = '\u0000';
/** Text a request may carry: well-formed UTF-16 (no unpaired surrogate) and no U+0000. */
const representable = Schema.makeFilter((value: string) => value.isWellFormed() && !value.includes(notNul));

/** The customer's query, kept byte for byte (exact code spelling included). */
export const StorefrontSearchQueryTextSchema = Schema.String.check(Schema.isMaxLength(200), representable);
/** Opaque, client-held, re-authorized on every continuation. */
export const StorefrontSearchCursorSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(1024),
  representable,
);
export const StorefrontSearchLanguageTagSchema =
  GuestStorefrontDiscoveryContextRequestSchema.fields.languageTag.check(representable);

const RangeSchema = Schema.Struct({
  max: Schema.optionalKey(FacetDecimalSchema),
  min: Schema.optionalKey(FacetDecimalSchema),
  unitRef: FacetUnitRefSchema,
}).check(
  Schema.makeFilter(({ max, min }) =>
    max === undefined ? min !== undefined : min === undefined || compareFacetDecimals(min, max) <= 0,
  ),
);
const AttributeValueSchema = FacetValueSchema.check(
  Schema.makeFilter((value) => value.kind !== 'category' && value.kind !== 'brand'),
  Schema.makeFilter((value) =>
    value.kind === 'text' ? value.text.isWellFormed() && !value.text.includes(notNul) : true,
  ),
);
const AttributeFilterSchema = Schema.Struct({
  definitionRef: FacetAttributeDefinitionRefSchema,
  range: Schema.optionalKey(RangeSchema),
  values: Schema.optionalKey(
    Schema.Array(AttributeValueSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(50),
      Schema.makeFilter((values) => new Set(values.map(facetValueKey)).size === values.length),
    ),
  ),
}).check(Schema.makeFilter(({ range, values }) => (range === undefined) !== (values === undefined)));

/** A price never below zero, compared exactly in the basis Pricing states; Search never converts it. */
const PriceBoundSchema = FacetDecimalSchema.check(Schema.makeFilter((value) => !value.startsWith('-')));

/**
 * A range of the Product price metric (E-PRICE-BASIS/A): the lowest comparable Current price of the Product's relevant
 * selections, inclusive at both bounds. It states at least one bound, never a lower bound above the upper one, and
 * carries no currency or Unit: only a priced signed-in listing states the one basis it compares in.
 */
export const StorefrontPriceRangeSchema = Schema.Struct({
  max: Schema.optionalKey(PriceBoundSchema),
  min: Schema.optionalKey(PriceBoundSchema),
}).check(
  Schema.makeFilter(({ max, min }) =>
    max === undefined ? min !== undefined : min === undefined || compareFacetDecimals(min, max) <= 0,
  ),
);
export type StorefrontPriceRange = typeof StorefrontPriceRangeSchema.Type;

export const StorefrontListingFiltersSchema = Schema.Struct({
  /** A definition is ranged at most once, in one Unit: a converted Unit does not change the meaning. */
  attributes: Schema.optionalKey(
    Schema.Array(AttributeFilterSchema).check(
      Schema.isMaxLength(20),
      Schema.makeFilter((attributes) => {
        const ranged = attributes.flatMap(({ definitionRef, range }) =>
          range === undefined ? [] : [definitionRef.resourceId],
        );
        return new Set(ranged).size === ranged.length || 'A definition is ranged at most once';
      }),
    ),
  ),
  brands: Schema.optionalKey(Schema.Array(FacetBrandRefSchema).check(Schema.isMaxLength(20))),
  categories: Schema.optionalKey(
    Schema.Array(ProductCategoryRefSchema.check(canonicalCatalogRefCheck)).check(Schema.isMaxLength(20)),
  ),
  /** Narrows a query or another filter; on its own it is no browse. */
  price: Schema.optionalKey(StorefrontPriceRangeSchema),
});
export type StorefrontListingFilters = typeof StorefrontListingFiltersSchema.Type;

/** The page members shared by the listing and Full Search requests. */
export const storefrontSearchPageFields = {
  cursor: Schema.optionalKey(StorefrontSearchCursorSchema),
  languageTag: StorefrontSearchLanguageTagSchema,
  pageSize: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 24, minimum: 1 }))),
  /**
   * Search names each listed Product's Variants and their Units so that the storefront edge can ask Availability;
   * Search reads and keeps no stock.
   */
  stock: Schema.optionalKey(Schema.Literal('current')),
};

/**
 * The orders a storefront may ask for; an order whose metric has no installed owner is not offered. Both price orders
 * use the same Product price metric as the price range, ascending or descending, with unknown prices last.
 */
export const StorefrontPriceSortSchema = Schema.Literals(['PRICE_ASC', 'PRICE_DESC']);
export type StorefrontPriceSort = typeof StorefrontPriceSortSchema.Type;
export const isStorefrontPriceSort = Schema.is(StorefrontPriceSortSchema);
export const StorefrontSortKeySchema = Schema.Literals([
  'RELEVANCE',
  'TITLE_ASC',
  'TITLE_DESC',
  ...StorefrontPriceSortSchema.literals,
]);
export type StorefrontSortKey = typeof StorefrontSortKeySchema.Type;
export const isStorefrontSortKey = Schema.is(StorefrontSortKeySchema);

/**
 * The effective price and availability policy of a listing (#1767 I4-PRICE): the relevant selections of each Product
 * that its prices, its stock and their filters follow. MATCHING_SELECTIONS takes only the selections that match every
 * other condition; PRODUCT_LEVEL takes the whole Product.
 */
export const StorefrontMetricScopeSchema = Schema.Literals(['MATCHING_SELECTIONS', 'PRODUCT_LEVEL']);
export type StorefrontMetricScope = typeof StorefrontMetricScopeSchema.Type;

/** Whether a listing asks for the price metric, which only a priced signed-in listing can answer. */
export const asksForPrice = ({
  filters,
  sort,
}: {
  readonly filters?: StorefrontListingFilters | undefined;
  readonly sort?: StorefrontSortKey | undefined;
}): boolean => filters?.price !== undefined || isStorefrontPriceSort(sort);

const hasFilter = (filters: StorefrontListingFilters | undefined) =>
  (filters?.attributes?.length ?? 0) + (filters?.brands?.length ?? 0) + (filters?.categories?.length ?? 0) > 0;

export const StorefrontFullSearchRequestSchema = Schema.Struct({
  ...storefrontSearchPageFields,
  query: StorefrontSearchQueryTextSchema,
});
export type StorefrontFullSearchRequest = typeof StorefrontFullSearchRequestSchema.Type;

/** A listing without a query is a browse of at least one filter. */
export const StorefrontListingRequestSchema = Schema.Struct({
  ...storefrontSearchPageFields,
  facets: Schema.optionalKey(Schema.Literals(['include', 'omit'])),
  filters: Schema.optionalKey(StorefrontListingFiltersSchema),
  /**
   * The storefront edge narrows the complete first page by a filter Search cannot evaluate (a customer's price range
   * or stock filter) and asks Search to name, for each counted facet value, the Products and their relevant
   * selections the answer would have with that value added (`metricFacets`), so the edge counts each value exactly.
   */
  metricFacets: Schema.optionalKey(Schema.Literal('evaluate')),
  query: Schema.optionalKey(StorefrontSearchQueryTextSchema),
  sort: Schema.optionalKey(StorefrontSortKeySchema),
}).check(
  Schema.makeFilter(({ filters, query }) => query !== undefined || hasFilter(filters)),
  Schema.makeFilter(
    ({ cursor, facets, metricFacets }) =>
      metricFacets === undefined ||
      (facets === 'include' && cursor === undefined) ||
      'Facet hypotheses are asked of a faceted first page only',
  ),
);
export type StorefrontListingRequest = typeof StorefrontListingRequestSchema.Type;

export const StorefrontSuggestionsRequestSchema = Schema.Struct({
  languageTag: StorefrontSearchLanguageTagSchema,
  query: StorefrontSearchQueryTextSchema.check(Schema.isMinLength(1)),
});
export type StorefrontSuggestionsRequest = typeof StorefrontSuggestionsRequestSchema.Type;

const readyState = 'ready';
const disabledState = 'disabled';

export const StorefrontSearchEmptySchema = Schema.Struct({ state: Schema.Literal('empty_query') });
/** The continuation no longer belongs to the serving result: the storefront starts again from the first page. */
export const StorefrontSearchRestartSchema = Schema.Struct({ state: Schema.Literal('restart_required') });
/** Only an explicit effective Tenant or Storefront setting turns a group off; readiness never does. */
export const StorefrontSearchDisabledSchema = Schema.Struct({ state: Schema.Literal(disabledState) });

const StockedVariantSchema = Schema.Struct({ unitRef: ProductUnitRefSchema, variantRef: VariantRefSchema });

/**
 * Catalog's catalog-retail-search-pricing roster for the listed Products: each Product's Variants and their Units,
 * which the storefront edge hands to Availability. Control states state why there is no roster, never an empty one.
 */
export const StorefrontStockRosterSchema = Schema.Union([
  Schema.Struct({
    products: Schema.Array(
      Schema.Struct({
        productRef: ProductRefSchema,
        variants: Schema.Array(StockedVariantSchema),
      }),
    ).check(Schema.isMaxLength(24)),
    state: Schema.Literal('named'),
  }),
  Schema.Struct({ state: Schema.Literal('too_many') }),
  Schema.Struct({ state: Schema.Literal('unavailable') }),
]);
export type StorefrontStockRoster = typeof StorefrontStockRosterSchema.Type;

type StockRosterHits = readonly {
  readonly identity: {
    readonly productRef: { readonly resourceId: string; readonly tenantId: string };
  };
}[];

/**
 * A named roster covers every hit, in hit order, with the Product's own Variants and Units; no Product repeats a
 * Variant, and all of them fit one Availability set read. Other roster states carry no Product names to check.
 */
export const stockRosterMatchesHits = Schema.makeFilter(
  ({ hits, stock }: { readonly hits: StockRosterHits; readonly stock?: StorefrontStockRoster | undefined }) => {
    if (stock === undefined || stock.state !== 'named') {
      return true;
    }
    const { products } = stock;
    if (
      products.length !== hits.length ||
      !products.every(({ productRef }, index) => {
        const hit = hits[index]?.identity.productRef;
        return hit !== undefined && hit.tenantId === productRef.tenantId && hit.resourceId === productRef.resourceId;
      })
    ) {
      return 'Expected one roster entry per hit, in hit order, naming the hit Product';
    }
    let variants = 0;
    for (const { productRef, variants: productVariants } of products) {
      const keys = new Set<string>();
      for (const { unitRef, variantRef } of productVariants) {
        if (variantRef.tenantId !== productRef.tenantId || unitRef.tenantId !== productRef.tenantId) {
          return 'Every Variant and Unit of a roster Product must belong to the Tenant of that Product';
        }
        const key = `${variantRef.tenantId}:${variantRef.resourceId}`;
        if (keys.has(key)) {
          return 'A Product names each Variant at most once in its roster';
        }
        keys.add(key);
      }
      variants += productVariants.length;
    }
    return (
      variants <= CATALOG_SEARCH_PRICING_TARGET_LIMIT ||
      'A named stock roster holds at most one Availability set of Variants'
    );
  },
);

export const StorefrontSearchProductPageSchema = Schema.Struct({
  hits: DiscoveryProductHitsSchema,
  next: storefrontSearchPageFields.cursor,
  stock: Schema.optionalKey(StorefrontStockRosterSchema),
  total: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literal('exact'),
      value: Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 })),
    }),
  ),
}).check(stockRosterMatchesHits);

const readyGroup = <Hits extends Schema.Top>(hits: Hits) => Schema.Struct({ hits, state: Schema.Literal(readyState) });
export const StorefrontSearchCategoriesReadySchema = CommerceSearchCategoryHitSchema.pipe(Schema.Array, readyGroup);
export const StorefrontSearchContentReadySchema = CommerceSearchContentHitSchema.pipe(Schema.Array, readyGroup);

export const StorefrontSearchGroupSchema = Schema.Literals(['PRODUCTS', 'CATEGORIES', 'CONTENT']);
/**
 * The order the effective configuration of the answer gives its groups: each group exactly once, a disabled or
 * empty one included. It states configuration only, never what a group holds.
 */
export const StorefrontSearchGroupOrderSchema = Schema.Array(StorefrontSearchGroupSchema).check(
  Schema.isBetweenLength(StorefrontSearchGroupSchema.literals.length, StorefrontSearchGroupSchema.literals.length),
  Schema.isUnique(),
);

export const StorefrontFullSearchResultsSchema = Schema.Struct({
  categories: Schema.Union([StorefrontSearchCategoriesReadySchema, StorefrontSearchDisabledSchema]),
  content: Schema.Union([StorefrontSearchContentReadySchema, StorefrontSearchDisabledSchema]),
  groupOrder: StorefrontSearchGroupOrderSchema,
  products: Schema.Struct({ ...StorefrontSearchProductPageSchema.fields, state: Schema.Literal(readyState) }).check(
    stockRosterMatchesHits,
  ),
  state: Schema.Literal('results'),
});

/**
 * The facet groups a listing asked for. `unavailable` when Search has no source for their counts: the Products are
 * still answered, and an unknown count is never stated as zero.
 */
export const StorefrontListingFacetsSchema = Schema.Union([
  Schema.Struct({ groups: FacetGroupsSchema, state: Schema.Literal(readyState) }),
  Schema.Struct({ state: Schema.Literal('unavailable') }),
]);
export type StorefrontListingFacets = typeof StorefrontListingFacetsSchema.Type;

/** The most hypothetical Core reads one listing answer makes to name its facet hypotheses (#1599 B5). */
export const METRIC_FACET_READS_MAXIMUM = 24;

/** One Product of a hypothetical answer: its relevant priced selections, its relevant stocked Variants, or both. */
const MetricFacetProductSchema = Schema.Struct({
  productRef: ProductRefSchema,
  /** Present on a priced answer: the selections of its price cohort under the hypothetical filters. */
  selections: CatalogSelectionSchema.pipe(Schema.Array, Schema.optionalKey),
  /** Present on a stocked answer: the Variants of its stock roster under the hypothetical filters. */
  variants: StockedVariantSchema.pipe(Schema.Array, Schema.optionalKey),
});
export type StorefrontMetricFacetProduct = typeof MetricFacetProductSchema.Type;

/**
 * One counted facet group of a complete first page narrowed by a filter Search cannot evaluate, in the order of the
 * answer's counted groups. `evaluated`: per value, either `selected` (the answer itself) or the Products of the
 * answer the hypothetical filters with that value added would have, read from the same snapshot under the same
 * access, with their relevant selections under the effective policies. `uncounted`: no exact count can be stated
 * from this answer alone, because a value could bring in Products outside it, its selections differ beyond what the
 * answer read, or the answer's hypothetical reads would exceed `METRIC_FACET_READS_MAXIMUM`; a range group lists no
 * values.
 */
export const StorefrontMetricFacetSchema = Schema.Union([
  Schema.Struct({
    key: FacetKeySchema,
    state: Schema.Literal('evaluated'),
    values: Schema.Array(
      Schema.Struct({
        products: Schema.optionalKey(Schema.Array(MetricFacetProductSchema).check(Schema.isMaxLength(24))),
        selected: Schema.optionalKey(Schema.Literal(true)),
        value: FacetValueSchema,
      }).check(
        Schema.makeFilter(
          ({ products, selected }) =>
            (selected === undefined) !== (products === undefined) || 'A value is selected or names its Products',
        ),
      ),
    ),
  }),
  Schema.Struct({
    key: FacetKeySchema,
    state: Schema.Literal('uncounted'),
    values: Schema.Struct({ value: FacetValueSchema }).pipe(Schema.Array, Schema.optionalKey),
  }),
]);
export type StorefrontMetricFacet = typeof StorefrontMetricFacetSchema.Type;

export const StorefrontListingResultsSchema = Schema.Struct({
  appliedSort: StorefrontSortKeySchema,
  facets: Schema.optionalKey(StorefrontListingFacetsSchema),
  /** The policy each Product's prices, stock and their filters follow in this answer. */
  metricScope: StorefrontMetricScopeSchema,
  products: StorefrontSearchProductPageSchema,
  /**
   * The orders the storefront offers this question: its allowed orders a storefront may ask, the price orders only on a
   * priced Retail question.
   */
  sorts: Schema.Array(StorefrontSortKeySchema).check(Schema.isUnique()),
  state: StorefrontFullSearchResultsSchema.fields.state,
});

const suggestionGroup = <const Group extends string, Hits extends Schema.Top>(group: Group, hits: Hits) =>
  Schema.Struct({ group: Schema.Literal(group), hits });
export const StorefrontProductSuggestionsSchema = suggestionGroup('PRODUCTS', DiscoveryProductHitsSchema);
export const StorefrontCategorySuggestionsSchema = suggestionGroup(
  'CATEGORIES',
  StorefrontSearchCategoriesReadySchema.fields.hits,
);
export const StorefrontContentSuggestionsSchema = suggestionGroup(
  'CONTENT',
  StorefrontSearchContentReadySchema.fields.hits,
);

/** Each group appears at most once. */
export const StorefrontSuggestionsResultsSchema = Schema.Struct({
  groups: Schema.Array(
    Schema.Union([
      StorefrontProductSuggestionsSchema,
      StorefrontCategorySuggestionsSchema,
      StorefrontContentSuggestionsSchema,
    ]),
  ),
  state: Schema.Literal('suggestions'),
}).check(Schema.makeFilter(({ groups }) => new Set(groups.map(({ group }) => group)).size === groups.length));

export const StorefrontFullSearchResponseSchema = Schema.Union([
  StorefrontSearchEmptySchema,
  StorefrontSearchRestartSchema,
  StorefrontFullSearchResultsSchema,
]);
export type StorefrontFullSearchResponse = typeof StorefrontFullSearchResponseSchema.Type;

export const StorefrontListingResponseSchema = Schema.Union([
  StorefrontSearchEmptySchema,
  StorefrontSearchRestartSchema,
  StorefrontListingResultsSchema,
]);
export type StorefrontListingResponse = typeof StorefrontListingResponseSchema.Type;

export const StorefrontSuggestionsResponseSchema = Schema.Union([
  StorefrontSearchEmptySchema,
  StorefrontSearchDisabledSchema,
  StorefrontSuggestionsResultsSchema,
]);
export type StorefrontSuggestionsResponse = typeof StorefrontSuggestionsResponseSchema.Type;
