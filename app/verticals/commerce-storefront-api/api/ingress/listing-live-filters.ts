import type { RetailPriceCohort } from '@app/commerce-search-contracts/domain/retail-price-order';
import type { StorefrontMetricScope } from '@app/commerce-search-contracts/domain/storefront-search';
import type {
  StorefrontProductSearchResults,
  StorefrontSearchStock,
  StorefrontSearchStockFilter,
} from '@app/commerce-storefront-api-contracts/search';

import { attachPageStock, matchesStockFilter, variantMatchesStockFilter } from './listing-stock-answer.ts';
import type { ListingStockInput, StockRefusal } from './listing-stock-answer.ts';

/*
 * The live filters of a priced listing: the customer's stock and price, which Search never holds, applied by the edge
 * once the owners answered, in one order of evaluation for the answer and for every count (#1767 §D.3, §D.4, #1687).
 * First the stock filter decides which of a Product's selections stay, then its lowest price is taken over what stays,
 * and only then does a price range or a price order compare it.
 */

/**
 * The price domain one Product keeps under a stock filter; none when it fails the filter.
 * - `MATCHING_SELECTIONS`: only the Variant selections of its domain whose own Variant passes. A package never passes,
 *   as Availability states stock for a Variant in its own Unit and none for a package. A Product with none left fails.
 * - `PRODUCT_LEVEL`: the Product passes when a Variant it lists passes, and keeps its whole domain: its minimum may be
 *   that of another Variant, which every price names.
 */
export const stockedDomain = (
  domain: RetailPriceCohort,
  stock: StorefrontSearchStock,
  filter: StorefrontSearchStockFilter,
  scope: StorefrontMetricScope,
): RetailPriceCohort | undefined => {
  if (scope === 'PRODUCT_LEVEL') {
    return matchesStockFilter(stock, filter) ? domain : undefined;
  }
  const passing = new Set(
    stock.variants.flatMap((variant) => (variantMatchesStockFilter(variant, filter) ? [variant.variantId] : [])),
  );
  const selections = domain.selections.filter(
    ({ packageOption, variantRef }) => packageOption === undefined && passing.has(variantRef.resourceId),
  );
  return selections.length === 0 ? undefined : { ...domain, selections };
};

/**
 * A priced answer with each item's stock and its price domain, in item order. Under a stock filter, `passing` names the
 * Products that pass it, whose domain is what stays of it; every other item keeps its domain until it is dropped.
 */
export interface StockedRetailListing {
  readonly domains: readonly RetailPriceCohort[];
  readonly kind: 'answer';
  readonly passing?: ReadonlySet<string>;
  readonly results: StorefrontProductSearchResults;
}

type StockedItem = StorefrontProductSearchResults['items'][number] & { readonly stock: StorefrontSearchStock };

/**
 * Whether each item passes a stock filter, with the domain it keeps: what stays of it when it passes, otherwise its own
 * until it is dropped. `undefined` for a domain of another Product.
 */
const liveDomains = (
  items: readonly StockedItem[],
  domains: readonly RetailPriceCohort[],
  filter: StorefrontSearchStockFilter,
  scope: StorefrontMetricScope,
): readonly { readonly domain: RetailPriceCohort; readonly passes: boolean }[] | undefined => {
  const live = [];
  for (const [index, item] of items.entries()) {
    const domain = domains[index];
    if (domain?.productRef.resourceId !== item.productId) {
      return undefined;
    }
    const stays = stockedDomain(domain, item.stock, filter, scope);
    live.push({ domain: stays ?? domain, passes: stays !== undefined });
  }
  return live;
};

/**
 * The stock of a priced answer, before any price is compared: each item states its stock and, under a stock filter, the
 * Products that pass it (`stockedDomain`) keep the domain whose prices they show and are ordered and ranged by. When
 * Availability did not answer, the answer states `stock: unavailable` without a stock filter and is refused under one.
 * `undefined` when the domains do not name the items in order.
 */
export const stockedRetailListing = (
  results: StorefrontProductSearchResults,
  domains: readonly RetailPriceCohort[],
  input: ListingStockInput,
  scope: StorefrontMetricScope,
): StockRefusal | StockedRetailListing | undefined => {
  const page = attachPageStock(results, input);
  if (page.kind === 'refuse') {
    return page;
  }
  if (page.kind === 'unavailable') {
    return { domains, kind: 'answer', results: { ...results, stock: { state: 'unavailable' } } };
  }
  const stocked = { ...results, items: page.items };
  const { filter } = input;
  if (filter === undefined) {
    return { domains, kind: 'answer', results: stocked };
  }
  const live = liveDomains(page.items, domains, filter, scope);
  if (live === undefined) {
    return undefined;
  }
  const passing = new Set(
    page.items.flatMap(({ productId }, index) => (live[index]?.passes === true ? [productId] : [])),
  );
  return { domains: live.map(({ domain }) => domain), kind: 'answer', passing, results: stocked };
};

/**
 * The complete answer of the Products that passed its stock filter, each with its domain: `total` counts them, and
 * facet groups the filter changed answer `unavailable`. Without a stock filter the answer is unchanged.
 */
export const passingListing = ({
  domains,
  passing,
  results,
}: Pick<StockedRetailListing, 'domains' | 'passing' | 'results'>): Pick<
  StockedRetailListing,
  'domains' | 'results'
> => {
  if (passing === undefined) {
    return { domains, results };
  }
  const kept = results.items.flatMap((item, index) => {
    const domain = domains[index];
    return passing.has(item.productId) && domain !== undefined ? [{ domain, item }] : [];
  });
  const filtered = { ...results, items: kept.map(({ item }) => item), total: kept.length };
  return {
    domains: kept.map(({ domain }) => domain),
    results: results.facets === undefined ? filtered : { ...filtered, facets: { state: 'unavailable' } },
  };
};
