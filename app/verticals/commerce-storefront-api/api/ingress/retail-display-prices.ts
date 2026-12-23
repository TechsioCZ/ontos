import { orderRetailListingByPrice, retailPriceBounds } from '@app/commerce-search-contracts/domain/retail-price-order';
import type { RetailPriceCohort, RetailPriceOrder } from '@app/commerce-search-contracts/domain/retail-price-order';
import type { RetailListingPricing } from '@app/commerce-search-contracts/storefront-product-search';
import { STOREFRONT_DISPLAY_PRICE_REQUEST } from '@app/commerce-storefront-api-contracts/price';
import type {
  StorefrontProductSearchRequest,
  StorefrontProductSearchResults,
  StorefrontSearchDisplayPrice,
} from '@app/commerce-storefront-api-contracts/search';
import { Order } from 'effect';
import type { Effect } from 'effect';

import type { readRetailPricingAlternatives } from './retail-pricing-alternatives.ts';

type Released = Effect.Success<ReturnType<typeof readRetailPricingAlternatives>>;
type Pairs = Released['pairs'];

interface PricedRef {
  readonly resourceId: string;
}
interface PricedSelection {
  readonly packageOption?: { readonly optionRef: PricedRef };
  readonly productRef: PricedRef;
  readonly variantRef: PricedRef;
}
/** A purchase as the priced listing asked it: one line for one Catalog selection in one Unit. */
interface AskedPurchase {
  readonly decision: {
    readonly lines: readonly {
      readonly catalog: { readonly selection: PricedSelection; readonly unitRef: PricedRef };
    }[];
  };
}

/** Catalog identifiers are UUIDs, so `/` cannot occur inside one part. */
const selectionKey = ({ packageOption, productRef, variantRef }: PricedSelection) =>
  `${productRef.resourceId}/${variantRef.resourceId}/${packageOption?.optionRef.resourceId ?? ''}`;

/** The selection of each purchase Pricing proved has no applicable price; `null` for a line that is not one. */
const unpricedSelections = (withoutPrice: readonly AskedPurchase[]) => {
  const keys = [];
  for (const { decision } of withoutPrice) {
    const [line] = decision.lines;
    if (line === undefined || decision.lines.length !== 1) {
      return null;
    }
    keys.push(selectionKey(line.catalog.selection));
  }
  return new Set(keys);
};

type Item = StorefrontProductSearchResults['items'][number];

/** Whether a Catalog selection is exactly the item's required choice: that Variant, or that package of it. */
const isExactChoice = ({ packageOption, variantRef }: PricedSelection, exactTarget: NonNullable<Item['exactTarget']>) =>
  variantRef.resourceId === exactTarget.variantId &&
  packageOption?.optionRef.resourceId === (exactTarget.kind === 'package' ? exactTarget.packageId : undefined);

/**
 * The one price domain of each item, in the answer's order: the selections Search named relevant for its Product, and
 * of an item with an exact choice that choice alone. An item shows the prices of exactly this domain, and a price order,
 * a price range (and the bounds of a price facet) compare the lowest of exactly those prices. A Product's domain may
 * be empty: it then has no relevant choice to price. `undefined` when Search did not name one cohort per item, or did
 * not name an item's exact choice among its relevant selections.
 */
export const retailPriceDomains = (
  items: readonly Item[],
  cohorts?: readonly RetailPriceCohort[],
): readonly RetailPriceCohort[] | undefined => {
  const byProduct = new Map<string, RetailPriceCohort>();
  for (const cohort of cohorts ?? []) {
    if (byProduct.has(cohort.productRef.resourceId)) {
      return undefined;
    }
    byProduct.set(cohort.productRef.resourceId, cohort);
  }
  if (cohorts === undefined || byProduct.size !== items.length) {
    return undefined;
  }
  const domains = [];
  for (const item of items) {
    const cohort = byProduct.get(item.productId);
    if (cohort === undefined) {
      return undefined;
    }
    const { exactTarget } = item;
    if (exactTarget === undefined) {
      domains.push(cohort);
      continue;
    }
    // A required choice Search did not name among its Product's relevant selections is reported, never priced from a
    // sibling and never stated as having no price.
    const exact = cohort.selections.filter((selection) => isExactChoice(selection, exactTarget));
    if (exact.length !== 1) {
      return undefined;
    }
    domains.push({ ...cohort, selections: exact });
  }
  return domains;
};

/**
 * Each released price as it is displayed, by its selection: only for a Product of the answer, never for a selection
 * Pricing also proved has no price, and once. `null` for a price that cannot be paired with its purchase.
 */
const displayPrices = (products: ReadonlySet<string>, pairs: Pairs, unpriced: ReadonlySet<string>) => {
  const released = new Map<string, StorefrontSearchDisplayPrice>();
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
      return null;
    }
    const { quantity, selection, unitRef } = line.catalog;
    const key = selectionKey(selection);
    if (
      quantity.changed ||
      quantity.requested !== pricingBasisQuantity ||
      quantity.resulting !== pricingBasisQuantity ||
      !products.has(selection.productRef.resourceId) ||
      released.has(key) ||
      unpriced.has(key)
    ) {
      return null;
    }
    const packageId = selection.packageOption?.optionRef.resourceId;
    released.set(key, {
      amount: price.amount,
      authority,
      currencyCode: price.currencyCode,
      evaluatedAt: price.observedAt,
      outcome: 'PRICED',
      ...(packageId === undefined ? undefined : { packageId }),
      quantity: pricingBasisQuantity,
      taxBasis: monetaryBoundary,
      unitId: unitRef.resourceId,
      variantId: selection.variantRef.resourceId,
    });
  }
  return released;
};

/** The prices one domain shows, in its order; `null` when Pricing answered one of its selections neither way. */
const shownPrices = (
  { selections }: RetailPriceCohort,
  released: ReadonlyMap<string, StorefrontSearchDisplayPrice>,
  unpriced: ReadonlySet<string>,
) => {
  const prices = [];
  for (const selection of selections) {
    const key = selectionKey(selection);
    const price = released.get(key);
    if (price !== undefined) {
      prices.push(price);
    } else if (!unpriced.has(key)) {
      return null;
    }
  }
  return prices;
};

/**
 * Each Product with the released prices of its price domain (`retailPriceDomains`), in the domain's order. A selection
 * Pricing proved has no applicable price shows none, so a Product whose domain has no price answers `prices: []`: no
 * price for this customer, never zero. `undefined` for a released price or proven absence that cannot be paired, or a
 * selection of a domain Pricing did not answer.
 */
export const attachRetailPrices = (
  results: StorefrontProductSearchResults,
  domains: readonly RetailPriceCohort[],
  pairs: Pairs,
  withoutPrice: Released['withoutPrice'],
): StorefrontProductSearchResults | undefined => {
  const unpriced = unpricedSelections(withoutPrice);
  const products = new Set(results.items.map(({ productId }) => productId));
  const released = unpriced === null ? null : displayPrices(products, pairs, unpriced);
  if (unpriced === null || released === null || domains.length !== results.items.length) {
    return undefined;
  }
  const items = [];
  for (const [index, item] of results.items.entries()) {
    const domain = domains[index];
    const prices = domain?.productRef.resourceId === item.productId ? shownPrices(domain, released, unpriced) : null;
    if (prices === null) {
      return undefined;
    }
    items.push({ ...item, prices });
  }
  return { ...results, items };
};

/** What the order reads of one released price and the Catalog selection it was asked for. */
interface ReleasedPrice {
  readonly price: { readonly amount: string; readonly currencyCode: string };
  readonly purchase: AskedPurchase;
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
 * offers it: the range of the Product minima over exactly the prices each item shows, in the one basis they share. No
 * group when no single range can be stated; `undefined` for a malformed price input.
 */
const withPriceBounds = (
  answer: StorefrontProductSearchResults,
  shown: readonly RetailPriceCohort[],
  prices: NonNullable<ReturnType<typeof releasedPrices>>,
  priceFacet: RetailListingPricing['priceFacet'],
): StorefrontProductSearchResults | undefined => {
  const { facets } = answer;
  // The published answer states a price range only beside Products that show prices.
  if (priceFacet === undefined || facets?.state !== 'ready' || answer.items.length === 0) {
    return answer;
  }
  const bounds = retailPriceBounds({ cohorts: shown, prices });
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

/** One price domain per Product of the complete answer, and none of another. */
const coversAnswer = (
  domains: readonly RetailPriceCohort[],
  byProduct: ReadonlyMap<string, unknown>,
  total: number | undefined,
) =>
  domains.length === byProduct.size &&
  total === byProduct.size &&
  domains.every(({ productRef }) => byProduct.has(productRef.resourceId));

/**
 * The Products in the order the answer may claim, or `null` when it may claim none. When no Product has a price, each
 * is known to have none, as every selection of every domain was answered: none matches a range, and a price order is
 * their identity ascending, as it is for every Product without a price in any answer.
 */
const claimedOrder = (
  order: RetailPriceOrder,
  domains: readonly RetailPriceCohort[],
  range: NonNullable<StorefrontProductSearchRequest['filters']>['price'],
) => {
  if (order.kind === 'ordered') {
    return order.productIds;
  }
  if (order.kind === 'incomparable') {
    return null;
  }
  return range === undefined ? domains.map(({ productRef }) => productRef.resourceId).toSorted(Order.String) : [];
};

/**
 * Each domain without its selections Pricing proved have no price: a selection without a price for this customer
 * cannot be the lower one, so a Product's minimum is over exactly the prices it shows. `null` when Pricing answered a
 * selection of a domain neither way.
 */
const shownDomains = (
  domains: readonly RetailPriceCohort[],
  pairs: readonly ReleasedPrice[],
  unpriced: ReadonlySet<string>,
) => {
  const answered = new Set([
    ...unpriced,
    ...pairs.flatMap(({ purchase }) => purchase.decision.lines.map(({ catalog }) => selectionKey(catalog.selection))),
  ]);
  const shown = [];
  for (const domain of domains) {
    if (!domain.selections.every((selection) => answered.has(selectionKey(selection)))) {
      return null;
    }
    shown.push({
      ...domain,
      selections: domain.selections.filter((selection) => !unpriced.has(selectionKey(selection))),
    });
  }
  return shown;
};

/** What a priced answer compares: each item's price domain, and whether Search says the Price facet is offered. */
interface PriceQuestion {
  readonly domains: readonly RetailPriceCohort[];
  readonly priceFacet?: RetailListingPricing['priceFacet'];
}

/**
 * The Products of the given domains that a price range keeps, in the price order asked (or the domains' order without
 * one), by the lowest of exactly the prices each shows: the one comparison of a priced answer and of every count of it.
 * `undefined` for a price that cannot be paired or a selection Pricing answered neither way; `productIds: null` when
 * the minima share no basis, so no single range or order can be claimed.
 */
export const rangedProducts = (
  domains: readonly RetailPriceCohort[],
  pairs: readonly ReleasedPrice[],
  withoutPrice: readonly AskedPurchase[],
  range: NonNullable<StorefrontProductSearchRequest['filters']>['price'],
  sort?: 'PRICE_ASC' | 'PRICE_DESC',
):
  | {
      readonly prices: NonNullable<ReturnType<typeof releasedPrices>>;
      readonly productIds: readonly string[] | null;
      readonly shown: readonly RetailPriceCohort[];
    }
  | undefined => {
  const prices = releasedPrices(pairs);
  const unpriced = unpricedSelections(withoutPrice);
  const shown = unpriced === null ? null : shownDomains(domains, pairs, unpriced);
  if (prices === null || shown === null) {
    return undefined;
  }
  const order = orderRetailListingByPrice({ cohorts: shown, prices, range, sort });
  return { prices, productIds: claimedOrder(order, domains, range), shown };
};

/**
 * A price range, price order or Price facet of a priced Retail answer, applied once Pricing answered every selection
 * of the complete answer (E-PRICE-BASIS/A): with its price, or as having no applicable price for this customer. Each
 * Product is compared by the lowest of the prices it shows, those of its price domain (`retailPriceDomains`); the order
 * states none of its own. A Product that shows no price, because Pricing proved none or its domain is empty, comes last
 * and matches no range, in every answer. The facet groups it is given are those of the narrowed answer, counted under
 * its live filters or `unavailable`. Only where Search says the storefront offers the Price facet (`priceFacet`) does a
 * counted answer state its range: that of the same Product minima before any range narrows them. `undefined` when the
 * answer cannot be ordered or bounded in one price basis: never a partial or guessed order.
 */
export const orderRetailPrices = (
  results: StorefrontProductSearchResults,
  { domains, priceFacet }: PriceQuestion,
  pairs: readonly ReleasedPrice[],
  withoutPrice: readonly AskedPurchase[],
  { filters, sort }: Pick<StorefrontProductSearchRequest, 'filters' | 'sort'>,
): StorefrontProductSearchResults | undefined => {
  const range = filters?.price;
  const priceSort = sort === 'PRICE_ASC' || sort === 'PRICE_DESC' ? sort : undefined;
  const asked = range !== undefined || priceSort !== undefined;
  // A verified answer without Products has nothing to price; its order, range and bounds are trivially its own.
  if ((!asked && priceFacet === undefined) || (results.items.length === 0 && results.total === 0)) {
    return results;
  }
  if (results.nextCursor !== undefined || results.sort !== (priceSort ?? results.sort)) {
    return undefined;
  }
  const ranged = rangedProducts(domains, pairs, withoutPrice, range, priceSort);
  const byProduct = new Map(results.items.map((item) => [item.productId, item]));
  if (ranged === undefined || !coversAnswer(domains, byProduct, results.total)) {
    return undefined;
  }
  const { prices, productIds, shown } = ranged;
  if (!asked) {
    return withPriceBounds(results, shown, prices, priceFacet);
  }
  if (productIds === null) {
    return undefined;
  }
  const items = productIds.flatMap((productId) => byProduct.get(productId) ?? []);
  if (items.length !== productIds.length) {
    return undefined;
  }
  // The bounds are those of the Product minima before any range narrows them.
  return withPriceBounds({ ...results, items, total: items.length }, shown, prices, priceFacet);
};
