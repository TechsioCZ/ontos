import type { FacetGroup, FacetKey, FacetValue } from '@app/commerce-search-contracts/domain/facets';
import type { RetailPriceCohort } from '@app/commerce-search-contracts/domain/retail-price-order';
import type {
  StorefrontMetricFacet,
  StorefrontMetricFacetProduct,
  StorefrontMetricScope,
} from '@app/commerce-search-contracts/domain/storefront-search';
import { storefrontProductStockState } from '@app/commerce-storefront-api-contracts/search';
import type {
  StorefrontProductSearchResults,
  StorefrontSearchPriceRange,
  StorefrontSearchStock,
  StorefrontSearchStockFilter,
} from '@app/commerce-storefront-api-contracts/search';

import { stockedDomain } from './listing-live-filters.ts';
import { matchesStockFilter } from './listing-stock-answer.ts';
import { rangedProducts, retailPriceDomains } from './retail-display-prices.ts';

/*
 * The facet counts of an answer narrowed by its live filters (#1685 E3-F15, #1767 I4-F07, #1768 I5-F06, #1687 E5-F07):
 * the customer's price range and stock filter, which only the edge can evaluate, from the owners' answers. The count of a
 * value is the number of Products the answer would have with that value added: Search names them and their relevant
 * selections under the hypothetical filters (`metricFacets`), and the edge evaluates each with the same live filters,
 * in the same order, as the answer itself. A count is never taken from the returned page, and a group Search could not
 * evaluate from the answer alone stays uncounted: its values are listed without a number, never with a guessed one.
 */

type Item = StorefrontProductSearchResults['items'][number];
type RangedProducts = typeof rangedProducts;

/** What one count is evaluated with: the answer's own Products before its live filters, its prices and its filters. */
export interface LiveCounting {
  /** Every Product of the complete answer before its live filters, with its exact target and, when asked, its stock. */
  readonly items: readonly Item[];
  /** The released prices and the proven absences of a priced answer; none for an answer without prices. */
  readonly prices?: {
    readonly pairs: Parameters<RangedProducts>[1];
    readonly withoutPrice: Parameters<RangedProducts>[2];
  };
  readonly range?: StorefrontSearchPriceRange;
  readonly scope: StorefrontMetricScope;
  readonly stock?: StorefrontSearchStockFilter;
  /** The number of Products of the narrowed answer: the count of every value it already selects. */
  readonly total: number;
}

/** A counted group of the narrowed answer, or one listed without counts. */
export interface LiveFacets {
  readonly groups: readonly Extract<FacetGroup, { readonly kind: 'values' }>[];
  readonly uncounted: readonly {
    readonly key: FacetKey;
    readonly values?: readonly { readonly value: FacetValue }[];
  }[];
}

/**
 * A Product's stock under hypothetical filters: of the Variants the answer read, those the hypothesis names. None when it
 * names one whose stock was not read, or the answer states no stock for the Product.
 */
const hypotheticalStock = (
  stock: StorefrontSearchStock | undefined,
  variants: StorefrontMetricFacetProduct['variants'],
): StorefrontSearchStock | undefined => {
  if (stock === undefined || variants === undefined) {
    return undefined;
  }
  const named = new Set(variants.map(({ variantRef }) => variantRef.resourceId));
  const kept = stock.variants.filter(({ variantId }) => named.has(variantId));
  return kept.length === named.size ? { state: storefrontProductStockState(kept), variants: kept } : undefined;
};

/** One hypothetical Product after the stock filter: its price domain, or `passes` alone without prices. */
type Evaluated = { readonly domain: RetailPriceCohort } | { readonly passes: true };

/**
 * One hypothetical Product under the stock filter: its price domain narrowed as the item's own (an exact choice alone),
 * and what of it passes the stock filter (`stockedDomain`). `null` when it fails the filter; `undefined` when it cannot
 * be evaluated from the answer.
 */
const evaluateProduct = (
  product: StorefrontMetricFacetProduct,
  item: Item,
  { scope, stock }: LiveCounting,
): Evaluated | null | undefined => {
  const { productRef, selections, variants } = product;
  const domain = selections === undefined ? undefined : retailPriceDomains([item], [{ productRef, selections }])?.[0];
  if (selections !== undefined && domain === undefined) {
    return undefined;
  }
  if (stock === undefined) {
    return domain === undefined ? { passes: true } : { domain };
  }
  const own = hypotheticalStock(item.stock, variants);
  if (own === undefined) {
    return undefined;
  }
  if (domain === undefined) {
    return matchesStockFilter(own, stock) ? { passes: true } : null;
  }
  const stays = stockedDomain(domain, own, stock, scope);
  return stays === undefined ? null : { domain: stays };
};

/** The number of Products a value's hypothetical answer keeps under the live filters; `undefined` when unknown. */
const valueCount = (products: readonly StorefrontMetricFacetProduct[], live: LiveCounting): number | undefined => {
  const byId = new Map(live.items.map((item) => [item.productId, item]));
  const passing: Evaluated[] = [];
  for (const product of products) {
    const item = byId.get(product.productRef.resourceId);
    const evaluated = item === undefined ? undefined : evaluateProduct(product, item, live);
    if (evaluated === undefined) {
      return undefined;
    }
    if (evaluated !== null) {
      passing.push(evaluated);
    }
  }
  const { prices, range } = live;
  if (range === undefined) {
    return passing.length;
  }
  const domains = passing.flatMap((evaluated) => ('domain' in evaluated ? [evaluated.domain] : []));
  if (prices === undefined || domains.length !== passing.length) {
    return undefined;
  }
  return rangedProducts(domains, prices.pairs, prices.withoutPrice, range)?.productIds?.length;
};

/**
 * The in_stock count of a priced answer: how many Products it would have with `inStock` added to its stock filter,
 * evaluated like every other count, from every Product before its live filters (`domains`, in item order): stock first,
 * then the minimum over what stays and the price range. Never the returned page's stock states: under
 * MATCHING_SELECTIONS a Product in stock can rest on a Variant whose price is outside the range, or show only a package,
 * which never passes a stock filter. `undefined` when it cannot be stated from the answer.
 */
export const inStockCount = (
  domains: readonly RetailPriceCohort[],
  live: Omit<LiveCounting, 'total'>,
): number | undefined => {
  const filter: StorefrontSearchStockFilter = { ...live.stock, inStock: true };
  const kept: RetailPriceCohort[] = [];
  for (const [index, { productId, stock }] of live.items.entries()) {
    const domain = domains[index];
    if (stock === undefined || domain?.productRef.resourceId !== productId) {
      return undefined;
    }
    const stays = stockedDomain(domain, stock, filter, live.scope);
    if (stays !== undefined) {
      kept.push(stays);
    }
  }
  const { prices, range } = live;
  if (range === undefined) {
    return kept.length;
  }
  return prices === undefined
    ? undefined
    : rangedProducts(kept, prices.pairs, prices.withoutPrice, range)?.productIds?.length;
};

/** One evaluated group's counts, zero counts left out; `undefined` when one of them is unknown. */
const groupCounts = (
  values: Extract<StorefrontMetricFacet, { readonly state: 'evaluated' }>['values'],
  live: LiveCounting,
): readonly { readonly count: number; readonly value: FacetValue }[] | undefined => {
  const counted: { readonly count: number; readonly value: FacetValue }[] = [];
  for (const { products, value } of values) {
    const count = products === undefined ? live.total : valueCount(products, live);
    if (count === undefined) {
      return undefined;
    }
    if (count > 0) {
      counted.push({ count, value });
    }
  }
  return counted;
};

/**
 * The counted groups of an answer narrowed by its live filters, in the order Search counted them, and the groups it
 * lists without counts. A group whose count of one value is unknown is listed without counts, whole.
 */
export const liveFacets = (metricFacets: readonly StorefrontMetricFacet[], live: LiveCounting): LiveFacets => {
  const groups: LiveFacets['groups'][number][] = [];
  const uncounted: LiveFacets['uncounted'][number][] = [];
  for (const facet of metricFacets) {
    const counted = facet.state === 'evaluated' ? groupCounts(facet.values, live) : undefined;
    if (counted === undefined) {
      const listed = facet.values?.map(({ value }) => ({ value }));
      uncounted.push(listed === undefined ? { key: facet.key } : { key: facet.key, values: listed });
    } else if (counted.length > 0) {
      groups.push({ key: facet.key, kind: 'values', values: counted });
    }
  }
  return { groups, uncounted };
};
