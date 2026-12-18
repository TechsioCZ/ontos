import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { Order, Schema } from 'effect';

import { compareFacetDecimals } from './facets.ts';
import { CommerceSearchProductIdentitySchema } from './identity.ts';
import type { StorefrontPriceRange, StorefrontPriceSort } from './storefront-search.ts';

/**
 * The Product price metric of a priced signed-in listing (PO E-PRICE-BASIS/A, #1687/#1696). Search decides, per
 * Product, which of its Catalog selections are relevant under the effective price/availability and variant policies;
 * Pricing alone states each selection's price for the customer. This order only compares what both stated: it prices
 * nothing, converts no currency, Unit or Tax, and never turns a missing price into zero.
 */

/**
 * The Catalog selections of one Product whose prices make its metric, as Catalog's priced roster states them. An empty
 * list means Search cannot name a relevant selection, so the Product has no metric.
 */
export const RetailPriceCohortSchema = Schema.Struct({
  productRef: CommerceSearchProductIdentitySchema.fields.productRef,
  selections: Schema.Array(CatalogSelectionSchema),
});
export type RetailPriceCohort = typeof RetailPriceCohortSchema.Type;

/** One price Pricing released for exactly one selection, as the priced listing received it. */
export interface RetailSelectionPrice {
  /** Exact decimal amount of one Unit, before Tax. */
  readonly amount: string;
  readonly currencyCode: string;
  readonly packageId?: string | undefined;
  readonly productId: string;
  readonly unitId: string;
  readonly variantId: string;
}

export interface RetailPriceOrderInput {
  readonly cohorts: readonly RetailPriceCohort[];
  readonly prices: readonly RetailSelectionPrice[];
  readonly range?: StorefrontPriceRange | undefined;
  readonly sort?: StorefrontPriceSort | undefined;
}

/**
 * `ordered`: the Products that satisfy the range, in the requested price order (or Search's order without one).
 * `incomparable`: the known minima do not share one Unit and currency, so no single order or range can be claimed.
 * `unpriced`: no Product of a nonempty answer has a provable minimum, so a price order or range would only restate
 * identity order or an empty result that Pricing never backed.
 */
export type RetailPriceOrder =
  | { readonly kind: 'ordered'; readonly productIds: readonly string[] }
  | { readonly kind: 'incomparable' }
  | { readonly kind: 'unpriced' };

/** Catalog identifiers are UUIDs, so `/` cannot occur inside one part. */
const selectionKey = (productId: string, variantId: string, packageId?: string) =>
  `${productId}/${variantId}/${packageId ?? ''}`;

type Selection = RetailPriceCohort['selections'][number];
const cohortKey = ({ packageOption, productRef, variantRef }: Selection) =>
  selectionKey(productRef.resourceId, variantRef.resourceId, packageOption?.optionRef.resourceId);

interface Known {
  readonly basis: string;
  readonly kind: 'known';
  readonly value: string;
}
type Metric = Known | { readonly kind: 'unknown' };
const unknown: Metric = { kind: 'unknown' };

/**
 * The minimum of the relevant selections' prices. It is known only when every relevant selection is priced in one
 * Unit and currency: a missing or differently based price could be the lower one, and is never left out.
 */
const productMinimum = (
  { productRef, selections }: RetailPriceCohort,
  prices: ReadonlyMap<string, RetailSelectionPrice>,
): Metric => {
  let best: Known | undefined;
  for (const selection of selections) {
    if (
      selection.productRef.tenantId !== productRef.tenantId ||
      selection.productRef.resourceId !== productRef.resourceId
    ) {
      return unknown;
    }
    const price = prices.get(cohortKey(selection));
    if (price === undefined) {
      return unknown;
    }
    const basis = `${price.currencyCode}/${price.unitId}`;
    if (best !== undefined && best.basis !== basis) {
      return unknown;
    }
    if (best === undefined || compareFacetDecimals(price.amount, best.value) < 0) {
      best = { basis, kind: 'known', value: price.amount };
    }
  }
  return best ?? unknown;
};

const inRange = (metric: Metric, range: StorefrontPriceRange | undefined) =>
  range === undefined ||
  (metric.kind === 'known' &&
    (range.min === undefined || compareFacetDecimals(metric.value, range.min) >= 0) &&
    (range.max === undefined || compareFacetDecimals(metric.value, range.max) <= 0));

/**
 * Range and both price orders over one complete priced answer, before any page is cut. The same minimum serves
 * ascending, descending and the range; equal and unknown prices fall back to the Product identity ascending in either
 * direction, and unknown prices come last. A malformed input (a Product twice, a selection priced twice) is
 * incomparable rather than resolved by position.
 */
export const orderRetailListingByPrice = ({
  cohorts,
  prices,
  range,
  sort,
}: RetailPriceOrderInput): RetailPriceOrder => {
  const incomparable = { kind: 'incomparable' } as const;
  const indexed = new Map<string, RetailSelectionPrice>();
  for (const price of prices) {
    const key = selectionKey(price.productId, price.variantId, price.packageId);
    if (indexed.has(key)) {
      return incomparable;
    }
    indexed.set(key, price);
  }
  const metrics = new Map<string, Metric>();
  for (const cohort of cohorts) {
    const { resourceId } = cohort.productRef;
    if (metrics.has(resourceId)) {
      return incomparable;
    }
    metrics.set(resourceId, productMinimum(cohort, indexed));
  }
  const bases = new Set([...metrics.values()].flatMap((metric) => (metric.kind === 'known' ? [metric.basis] : [])));
  if (bases.size > 1) {
    return incomparable;
  }
  if (metrics.size > 0 && bases.size === 0) {
    return { kind: 'unpriced' };
  }
  const kept = [...metrics].filter(([, metric]) => inRange(metric, range));
  if (sort === undefined) {
    return { kind: 'ordered', productIds: kept.map(([productId]) => productId) };
  }
  const ordered = kept.toSorted(([leftId, left], [rightId, right]) => {
    if (left.kind !== right.kind) {
      return left.kind === 'known' ? -1 : 1;
    }
    if (left.kind === 'known' && right.kind === 'known') {
      const order = compareFacetDecimals(left.value, right.value);
      if (order !== 0) {
        return sort === 'PRICE_ASC' ? order : -order;
      }
    }
    return Order.String(leftId, rightId);
  });
  return { kind: 'ordered', productIds: ordered.map(([productId]) => productId) };
};
