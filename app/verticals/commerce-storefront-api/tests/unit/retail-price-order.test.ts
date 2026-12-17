import { RetailPriceCohortSchema } from '@app/commerce-search-contracts/domain/retail-price-order';
import type { StorefrontProductSearchResults } from '@app/commerce-storefront-api-contracts/search';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { orderRetailPrices } from '../../api/ingress/retail-display-prices.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const id = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const ref = (type: string, digit: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: id(digit),
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const piece = ref('product-unit', '9');
const drill = ref('product', '1');
const saw = ref('product', '2');
const lamp = ref('product', '3');
const selection = (productRef: typeof drill, digit: string) => ({ productRef, variantRef: ref('variant', digit) });
const drillBare = selection(drill, 'a');
const drillLong = selection(drill, 'b');
const sawOnly = selection(saw, 'c');
const lampOnly = selection(lamp, 'd');

const pair = (chosen: typeof drillBare, amount: string, unitRef = piece) => ({
  price: { amount, currencyCode: 'CZK' },
  purchase: { decision: { lines: [{ catalog: { selection: chosen, unitRef } }] } },
});
// Drill: 100 and 900, Saw: 150, Lamp: no price at all (its Variant is relevant but unpriced).
const pairs = [pair(drillBare, '100'), pair(drillLong, '900'), pair(sawOnly, '150')];
const decodeCohort = Schema.decodeUnknownSync(RetailPriceCohortSchema);
const cohort = (productRef: typeof drill, ...selections: (typeof drillBare)[]) =>
  decodeCohort({ productRef, selections });
const cohorts = [cohort(lamp, lampOnly), cohort(drill, drillBare, drillLong), cohort(saw, sawOnly)];
const results = (sort: StorefrontProductSearchResults['sort']): StorefrontProductSearchResults => ({
  items: [lamp, drill, saw].map(({ resourceId }) => ({
    link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const,
    matches: [],
    name: resourceId,
    prices: [],
    productId: resourceId,
  })),
  sort,
  state: 'results',
  total: 3,
});
const facets = { items: [], state: 'ready' } as const;
const priceRange = (min: string, max: string) =>
  ({ currencyCode: 'CZK', key: { kind: 'price' }, kind: 'range', max, min, unitId: piece.resourceId }) as const;
const ids = (answer: StorefrontProductSearchResults | undefined) => answer?.items.map(({ productId }) => productId);
const idsOf = (...products: (typeof drill)[]) => products.map(({ resourceId }) => resourceId);

it('orders a complete priced answer by the same Product minimum both ways, unpriced Products last', () => {
  const ascending = orderRetailPrices({ ...results('PRICE_ASC'), facets }, cohorts, pairs, { sort: 'PRICE_ASC' });
  expect(ids(ascending)).toEqual(idsOf(drill, saw, lamp));
  // A price order keeps the counted facet groups, as it removes no Product, and adds the Price facet's range.
  expect(ascending?.facets).toEqual({ items: [priceRange('100', '150')], state: 'ready' });
  expect(ascending?.total).toBe(3);
  const descending = orderRetailPrices(results('PRICE_DESC'), cohorts, pairs, { sort: 'PRICE_DESC' });
  expect(ids(descending)).toEqual(idsOf(saw, drill, lamp));
});

it('narrows by the minimum, counts only what remains and withholds facet counts it can no longer state', () => {
  const ranged = orderRetailPrices({ ...results('RELEVANCE'), facets }, cohorts, pairs, {
    filters: { price: { max: '500', min: '150' } },
  });
  expect(ids(ranged)).toEqual(idsOf(saw));
  expect(ranged?.total).toBe(1);
  expect(ranged?.facets).toEqual({ state: 'unavailable' });
  const none = orderRetailPrices(results('PRICE_ASC'), cohorts, pairs, {
    filters: { price: { max: '99' } },
    sort: 'PRICE_ASC',
  });
  expect(none).toMatchObject({ items: [], total: 0 });
  expect(none).not.toHaveProperty('facets');
});

it('leaves an answer without a price question untouched', () => {
  const answer = { ...results('RELEVANCE'), facets };
  expect(orderRetailPrices(answer, undefined, pairs, {})).toBe(answer);
});

it('refuses rather than guesses without cohorts, past a cursor, on another order or across Units', () => {
  const asked = { sort: 'PRICE_ASC' } as const;
  expect(orderRetailPrices(results('PRICE_ASC'), undefined, pairs, asked)).toBeUndefined();
  expect(orderRetailPrices(results('RELEVANCE'), cohorts, pairs, asked)).toBeUndefined();
  expect(orderRetailPrices({ ...results('PRICE_ASC'), nextCursor: 'more' }, cohorts, pairs, asked)).toBeUndefined();
  expect(orderRetailPrices(results('PRICE_ASC'), cohorts.slice(1), pairs, asked)).toBeUndefined();
  const mixed = [...pairs, pair(lampOnly, '120', ref('product-unit', '8'))];
  expect(orderRetailPrices(results('PRICE_ASC'), cohorts, mixed, asked)).toBeUndefined();
});

it('states the Price facet range of the whole answer before any range, and only where Search named the cohorts', () => {
  const asked = { ...results('RELEVANCE'), facets };
  // Drill's 900 is not its minimum and the unpriced Lamp adds nothing: the range is 100 to 150, in Search's order.
  const bounded = orderRetailPrices(asked, cohorts, pairs, {});
  expect(bounded?.facets).toEqual({ items: [priceRange('100', '150')], state: 'ready' });
  expect(ids(bounded)).toEqual(idsOf(lamp, drill, saw));
  // Without cohorts the storefront offers no Price facet; without counted groups there is nowhere to state it.
  expect(orderRetailPrices(asked, undefined, pairs, {})).toBe(asked);
  const uncounted = { ...results('RELEVANCE'), facets: { state: 'unavailable' } } as const;
  expect(orderRetailPrices(uncounted, cohorts, pairs, {})).toEqual(uncounted);
  // No provable minimum, or minima in two Units: no single range, so no Price facet, and the Products still answer.
  const unpriced = [cohort(lamp, lampOnly), cohort(drill), cohort(saw)];
  expect(orderRetailPrices(asked, unpriced, pairs, {})).toEqual(asked);
  const mixed = [...pairs, pair(lampOnly, '120', ref('product-unit', '8'))];
  expect(orderRetailPrices(asked, cohorts, mixed, {})).toEqual(asked);
});

it('refuses bounds over cohorts that are not exactly the answer or prices stated twice', () => {
  const asked = { ...results('RELEVANCE'), facets };
  expect(orderRetailPrices(asked, cohorts.slice(1), pairs, {})).toBeUndefined();
  expect(orderRetailPrices({ ...asked, nextCursor: 'more' }, cohorts, pairs, {})).toBeUndefined();
  expect(orderRetailPrices({ ...asked, total: 4 }, cohorts, pairs, {})).toBeUndefined();
  const foreign = [cohort(ref('product', '5'), lampOnly), ...cohorts.slice(1)];
  expect(orderRetailPrices(asked, foreign, pairs, {})).toBeUndefined();
  expect(orderRetailPrices(asked, cohorts, [...pairs, pair(sawOnly, '1')], {})).toBeUndefined();
});
