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
  const keys = new Set<string>();
  for (const { decision } of withoutPrice) {
    const [line] = decision.lines;
    if (line === undefined || decision.lines.length !== 1) {
      return null;
    }
    keys.add(selectionKey(line.catalog.selection));
  }
  return keys;
};

/**
 * One item's prices: every released price of its Product, or only its exact choice's. An exact choice Pricing proved
 * has no applicable price answers none; `null` when its price is missing for any other reason.
 */
const itemPrices = (
  { exactTarget, productId }: StorefrontProductSearchResults['items'][number],
  prices: readonly StorefrontSearchDisplayPrice[],
  unpriced: ReadonlySet<string>,
) => {
  if (exactTarget === undefined) {
    return prices;
  }
  const packageId = exactTarget.kind === 'package' ? exactTarget.packageId : undefined;
  const exact = prices.find((price) => price.variantId === exactTarget.variantId && price.packageId === packageId);
  if (exact !== undefined) {
    return [exact];
  }
  return unpriced.has(`${productId}/${exactTarget.variantId}/${packageId ?? ''}`) ? [] : null;
};

/**
 * Each Product with its released prices. A Product or exact choice Pricing proved has no applicable price for this
 * customer answers `prices: []`: no price, never zero. `undefined` for anything else that cannot be paired.
 */
export const attachRetailPrices = (
  results: StorefrontProductSearchResults,
  pairs: Pairs,
  withoutPrice: Released['withoutPrice'],
): StorefrontProductSearchResults | undefined => {
  const unpriced = unpricedSelections(withoutPrice);
  if (unpriced === null) {
    return undefined;
  }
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
    const released = groups.get(item.productId);
    const prices = released === undefined ? null : itemPrices(item, released, unpriced);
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

/** A narrowed answer whose facet groups, if asked, can no longer be counted. */
const withoutCounts = (answer: StorefrontProductSearchResults): StorefrontProductSearchResults =>
  answer.facets === undefined ? answer : { ...answer, facets: { state: 'unavailable' } };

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
 * The order of an answer in which no Product has a price, when Pricing answered every relevant selection of every
 * Product: each Product is then known to lack a price, so none matches a range and a price order is their identity
 * ascending, as it is for any Product without a price. `null` when Search could not name a Product's relevant
 * selections or Pricing did not answer one: such an order or empty range would not be backed by Pricing.
 */
const withoutAnyPrice = (
  cohorts: readonly RetailPriceCohort[],
  pairs: readonly ReleasedPrice[],
  unpriced: ReadonlySet<string>,
  range: NonNullable<StorefrontProductSearchRequest['filters']>['price'],
) => {
  const answered = new Set(unpriced);
  for (const { purchase } of pairs) {
    for (const { catalog } of purchase.decision.lines) {
      answered.add(selectionKey(catalog.selection));
    }
  }
  const proven = cohorts.every(
    ({ selections }) => selections.length > 0 && selections.every((selection) => answered.has(selectionKey(selection))),
  );
  if (!proven) {
    return null;
  }
  return range === undefined ? cohorts.map(({ productRef }) => productRef.resourceId).toSorted(Order.String) : [];
};

/** The Products in the order the answer may claim, or `null` when it may claim none. */
const claimedOrder = (order: RetailPriceOrder, withoutPrices: () => readonly string[] | null) => {
  if (order.kind === 'ordered') {
    return order.productIds;
  }
  return order.kind === 'unpriced' ? withoutPrices() : null;
};

/**
 * A price range, price order or Price facet of a priced Retail answer, applied once Pricing answered every selection
 * of the complete answer (E-PRICE-BASIS/A): with its price, or as having no applicable price for this customer. Search
 * named each Product's relevant selections, and names them only when the question needs a price; the order compares
 * only those released prices and states none of its own. A Product's minimum leaves out its selections proven without
 * a price; a Product without a provable minimum comes last and matches no range. A range keeps the facet groups from
 * counting Products it removed, so they answer `unavailable`. Only where Search says the storefront offers the Price
 * facet (`priceFacet`) does a counted answer state its range: that of the same Product minima before any range narrows
 * them. `undefined` when the answer cannot be ordered or bounded in one price basis: never a partial or guessed order.
 */
export const orderRetailPrices = (
  results: StorefrontProductSearchResults,
  { priceCohorts: cohorts, priceFacet }: Pick<RetailListingPricing, 'priceCohorts' | 'priceFacet'>,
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
  if (cohorts === undefined || results.nextCursor !== undefined || results.sort !== (priceSort ?? results.sort)) {
    return undefined;
  }
  const prices = releasedPrices(pairs);
  const unpriced = unpricedSelections(withoutPrice);
  if (prices === null || unpriced === null) {
    return undefined;
  }
  const byProduct = new Map(results.items.map((item) => [item.productId, item]));
  if (!coversAnswer(cohorts, byProduct, results.total)) {
    return undefined;
  }
  // A selection Pricing proved has no price for this customer cannot be the lower one: the Product's minimum is over
  // the selections that have a price, and a Product left with none has no minimum. The order, the range and the Price
  // facet bounds all compare this same minimum.
  const priced = cohorts.map((cohort) => ({
    ...cohort,
    selections: cohort.selections.filter((selection) => !unpriced.has(selectionKey(selection))),
  }));
  if (!asked) {
    return withPriceBounds(results, priced, prices, priceFacet);
  }
  const order = orderRetailListingByPrice({ cohorts: priced, prices, range, sort: priceSort });
  const productIds = claimedOrder(order, () => withoutAnyPrice(cohorts, pairs, unpriced, range));
  if (productIds === null) {
    return undefined;
  }
  const items = productIds.flatMap((productId) => byProduct.get(productId) ?? []);
  if (items.length !== productIds.length) {
    return undefined;
  }
  const answer = { ...results, items, total: items.length };
  // A range keeps the facet groups from counting Products it removed; without one they may gain the Price facet.
  return range === undefined ? withPriceBounds(answer, priced, prices, priceFacet) : withoutCounts(answer);
};
