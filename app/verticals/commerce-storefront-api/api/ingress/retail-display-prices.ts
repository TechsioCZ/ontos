import { orderRetailListingByPrice, retailPriceBounds } from '@app/commerce-search-contracts/domain/retail-price-order';
import type { RetailPriceCohort } from '@app/commerce-search-contracts/domain/retail-price-order';
import type { RetailListingPricing } from '@app/commerce-search-contracts/storefront-product-search';
import { STOREFRONT_DISPLAY_PRICE_REQUEST } from '@app/commerce-storefront-api-contracts/price';
import type {
  StorefrontProductSearchRequest,
  StorefrontProductSearchResults,
  StorefrontSearchDisplayPrice,
} from '@app/commerce-storefront-api-contracts/search';
import type { Effect } from 'effect';

import type { readRetailPricingAlternatives } from './retail-pricing-alternatives.ts';

type Pairs = Effect.Success<ReturnType<typeof readRetailPricingAlternatives>>['pairs'];

export const attachRetailPrices = (
  results: StorefrontProductSearchResults,
  pairs: Pairs,
): StorefrontProductSearchResults | undefined => {
  const groups = new Map<string, StorefrontSearchDisplayPrice[]>();
  for (const { productId } of results.items) {
    if (groups.has(productId)) {
      return undefined;
    }
    groups.set(productId, []);
  }
  const { authority, monetaryBoundary, pricingBasisQuantity } = STOREFRONT_DISPLAY_PRICE_REQUEST;
  for (const { price, purchase } of pairs) {
    const { lines } = purchase.decision;
    const [line] = lines;
    if (
      lines.length !== 1 ||
      line === undefined ||
      line.occurrenceId !== price.occurrenceId ||
      line.pricingBasis.quantity !== pricingBasisQuantity
    ) {
      return undefined;
    }
    const { quantity, selection, unitRef } = line.catalog;
    if (
      quantity.changed ||
      quantity.requested !== pricingBasisQuantity ||
      quantity.resulting !== pricingBasisQuantity
    ) {
      return undefined;
    }
    const prices = groups.get(selection.productRef.resourceId);
    const variantId = selection.variantRef.resourceId;
    const packageId = selection.packageOption?.optionRef.resourceId;
    if (
      prices === undefined ||
      prices.some((target) => target.variantId === variantId && target.packageId === packageId)
    ) {
      return undefined;
    }
    prices.push({
      amount: price.amount,
      authority,
      currencyCode: price.currencyCode,
      evaluatedAt: price.observedAt,
      outcome: 'PRICED',
      ...(packageId === undefined ? undefined : { packageId }),
      quantity: pricingBasisQuantity,
      taxBasis: monetaryBoundary,
      unitId: unitRef.resourceId,
      variantId,
    });
  }
  const items = [];
  for (const item of results.items) {
    const prices = groups.get(item.productId);
    if (prices === undefined) {
      return undefined;
    }
    const { exactTarget } = item;
    if (exactTarget === undefined) {
      items.push({ ...item, prices });
      continue;
    }
    const packageId = exactTarget.kind === 'package' ? exactTarget.packageId : undefined;
    const exact = prices.find((price) => price.variantId === exactTarget.variantId && price.packageId === packageId);
    if (exact === undefined) {
      return undefined;
    }
    items.push({ ...item, prices: [exact] });
  }
  return { ...results, items };
};

interface PricedRef {
  readonly resourceId: string;
}
/** What the order reads of one released price and the Catalog selection it was asked for. */
interface ReleasedPrice {
  readonly price: { readonly amount: string; readonly currencyCode: string };
  readonly purchase: {
    readonly decision: {
      readonly lines: readonly {
        readonly catalog: {
          readonly selection: {
            readonly packageOption?: { readonly optionRef: PricedRef };
            readonly productRef: PricedRef;
            readonly variantRef: PricedRef;
          };
          readonly unitRef: PricedRef;
        };
      }[];
    };
  };
}

/** Each released price with the Catalog selection it was asked for; `null` for a line that is not one. */
const releasedPrices = (pairs: readonly ReleasedPrice[]) => {
  const prices = [];
  for (const { price, purchase } of pairs) {
    const [line] = purchase.decision.lines;
    if (line === undefined || purchase.decision.lines.length !== 1) {
      return null;
    }
    const { selection, unitRef } = line.catalog;
    prices.push({
      amount: price.amount,
      currencyCode: price.currencyCode,
      packageId: selection.packageOption?.optionRef.resourceId,
      productId: selection.productRef.resourceId,
      unitId: unitRef.resourceId,
      variantId: selection.variantRef.resourceId,
    });
  }
  return prices;
};

/**
 * The Price facet of a complete priced answer whose facet groups Search counted, where Search says the storefront
 * offers it: the range of the Product minima, in the one basis they share. No group when no single range can be
 * stated; `undefined` for a malformed price input.
 */
const withPriceBounds = (
  answer: StorefrontProductSearchResults,
  cohorts: readonly RetailPriceCohort[],
  prices: NonNullable<ReturnType<typeof releasedPrices>>,
  priceFacet: RetailListingPricing['priceFacet'],
): StorefrontProductSearchResults | undefined => {
  const { facets } = answer;
  if (priceFacet === undefined || facets?.state !== 'ready') {
    return answer;
  }
  const bounds = retailPriceBounds({ cohorts, prices });
  if (bounds.kind === 'malformed') {
    return undefined;
  }
  if (bounds.kind === 'none') {
    return answer;
  }
  const { currencyCode, max, min, unitId } = bounds;
  const group = { currencyCode, key: { kind: 'price' }, kind: 'range', max, min, unitId } as const;
  return { ...answer, facets: { ...facets, items: [...facets.items, group] } };
};

/** Search named one cohort per Product of the complete answer, and none of another. */
const coversAnswer = (
  cohorts: readonly RetailPriceCohort[],
  byProduct: ReadonlyMap<string, unknown>,
  total: number | undefined,
) =>
  cohorts.length === byProduct.size &&
  total === byProduct.size &&
  cohorts.every(({ productRef }) => byProduct.has(productRef.resourceId));

/**
 * A price range, price order or Price facet of a priced Retail answer, applied once Pricing released every price of
 * the complete answer (E-PRICE-BASIS/A). Search named each Product's relevant selections, and names them only when the
 * question needs a price; the order compares only those released prices and states none of its own. A range keeps the
 * facet groups from counting Products it removed, so they answer `unavailable`. Only where Search says the storefront
 * offers the Price facet (`priceFacet`) does a counted answer state its range: that of the Product minima before any
 * range narrows them. `undefined` when the answer cannot be ordered or bounded in one price basis: never a partial or
 * guessed order.
 */
export const orderRetailPrices = (
  results: StorefrontProductSearchResults,
  { priceCohorts: cohorts, priceFacet }: Pick<RetailListingPricing, 'priceCohorts' | 'priceFacet'>,
  pairs: readonly ReleasedPrice[],
  { filters, sort }: Pick<StorefrontProductSearchRequest, 'filters' | 'sort'>,
): StorefrontProductSearchResults | undefined => {
  const range = filters?.price;
  const priceSort = sort === 'PRICE_ASC' || sort === 'PRICE_DESC' ? sort : undefined;
  const asked = range !== undefined || priceSort !== undefined;
  // A verified answer without Products has nothing to price; its order, range and bounds are trivially its own.
  if ((!asked && priceFacet === undefined) || (results.items.length === 0 && results.total === 0)) {
    return results;
  }
  if (cohorts === undefined || results.nextCursor !== undefined || results.sort !== (priceSort ?? results.sort)) {
    return undefined;
  }
  const prices = releasedPrices(pairs);
  if (prices === null) {
    return undefined;
  }
  const byProduct = new Map(results.items.map((item) => [item.productId, item]));
  if (!coversAnswer(cohorts, byProduct, results.total)) {
    return undefined;
  }
  if (!asked) {
    return withPriceBounds(results, cohorts, prices, priceFacet);
  }
  const order = orderRetailListingByPrice({ cohorts, prices, range, sort: priceSort });
  if (order.kind !== 'ordered') {
    return undefined;
  }
  const items = order.productIds.flatMap((productId) => byProduct.get(productId) ?? []);
  if (items.length !== order.productIds.length) {
    return undefined;
  }
  const answer = { ...results, items, total: items.length };
  if (answer.facets === undefined) {
    return answer;
  }
  if (range !== undefined) {
    return { ...answer, facets: { state: 'unavailable' } };
  }
  return withPriceBounds(answer, cohorts, prices, priceFacet);
};
