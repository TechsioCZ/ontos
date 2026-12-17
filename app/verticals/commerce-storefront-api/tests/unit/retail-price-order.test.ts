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
type Cohorts = typeof cohorts;
// What Search sends: the cohorts a price question needs, and whether the storefront offers the Price facet.
const named = (priceCohorts: Cohorts) => ({ priceCohorts });
const faceted = (priceCohorts: Cohorts) => ({ priceCohorts, priceFacet: true }) as const;

it('orders a complete priced answer by the same Product minimum both ways, unpriced Products last', () => {
  const ascending = orderRetailPrices({ ...results('PRICE_ASC'), facets }, named(cohorts), pairs, {
    sort: 'PRICE_ASC',
  });
  expect(ids(ascending)).toEqual(idsOf(drill, saw, lamp));
  // A price order keeps the counted facet groups: it removes no Product.
  expect(ascending?.facets).toEqual(facets);
  expect(ascending?.total).toBe(3);
  const descending = orderRetailPrices(results('PRICE_DESC'), named(cohorts), pairs, { sort: 'PRICE_DESC' });
  expect(ids(descending)).toEqual(idsOf(saw, drill, lamp));
});

it('states the Price facet beside a price order only where Search says the storefront offers it', () => {
  const asked = { ...results('PRICE_ASC'), facets };
  // Search names the cohorts for any price order, but a price order alone never needs the Price facet.
  expect(orderRetailPrices(asked, named(cohorts), pairs, { sort: 'PRICE_ASC' })?.facets).toEqual(facets);
  const offered = orderRetailPrices(asked, faceted(cohorts), pairs, { sort: 'PRICE_ASC' });
  expect(offered?.facets).toEqual({ items: [priceRange('100', '150')], state: 'ready' });
  expect(ids(offered)).toEqual(idsOf(drill, saw, lamp));
  // Facets left out: there is nowhere to state it.
  expect(orderRetailPrices(results('PRICE_ASC'), faceted(cohorts), pairs, { sort: 'PRICE_ASC' })).not.toHaveProperty(
    'facets',
  );
});

it('narrows by the minimum, counts only what remains and withholds facet counts it can no longer state', () => {
  for (const pricing of [named(cohorts), faceted(cohorts)]) {
    const ranged = orderRetailPrices({ ...results('RELEVANCE'), facets }, pricing, pairs, {
      filters: { price: { max: '500', min: '150' } },
    });
    expect(ids(ranged)).toEqual(idsOf(saw));
    expect(ranged?.total).toBe(1);
    expect(ranged?.facets).toEqual({ state: 'unavailable' });
  }
  const none = orderRetailPrices(results('PRICE_ASC'), named(cohorts), pairs, {
    filters: { price: { max: '99' } },
    sort: 'PRICE_ASC',
  });
  expect(none).toMatchObject({ items: [], total: 0 });
  expect(none).not.toHaveProperty('facets');
});

it('leaves an answer without a price question or the Price facet untouched', () => {
  const answer = { ...results('RELEVANCE'), facets };
  expect(orderRetailPrices(answer, {}, pairs, {})).toBe(answer);
});

it('refuses rather than guesses without cohorts, past a cursor, on another order or across Units', () => {
  const asked = { sort: 'PRICE_ASC' } as const;
  expect(orderRetailPrices(results('PRICE_ASC'), {}, pairs, asked)).toBeUndefined();
  expect(orderRetailPrices(results('RELEVANCE'), named(cohorts), pairs, asked)).toBeUndefined();
  expect(
    orderRetailPrices({ ...results('PRICE_ASC'), nextCursor: 'more' }, named(cohorts), pairs, asked),
  ).toBeUndefined();
  expect(orderRetailPrices(results('PRICE_ASC'), named(cohorts.slice(1)), pairs, asked)).toBeUndefined();
  const mixed = [...pairs, pair(lampOnly, '120', ref('product-unit', '8'))];
  expect(orderRetailPrices(results('PRICE_ASC'), named(cohorts), mixed, asked)).toBeUndefined();
});

it('states the Price facet range of the whole answer before any range, and only where Search offers it', () => {
  const asked = { ...results('RELEVANCE'), facets };
  // Drill's 900 is not its minimum and the unpriced Lamp adds nothing: the range is 100 to 150, in Search's order.
  const bounded = orderRetailPrices(asked, faceted(cohorts), pairs, {});
  expect(bounded?.facets).toEqual({ items: [priceRange('100', '150')], state: 'ready' });
  expect(ids(bounded)).toEqual(idsOf(lamp, drill, saw));
  // Cohorts alone do not offer the Price facet; without counted groups there is nowhere to state it.
  expect(orderRetailPrices(asked, named(cohorts), pairs, {})).toBe(asked);
  const uncounted = { ...results('RELEVANCE'), facets: { state: 'unavailable' } } as const;
  expect(orderRetailPrices(uncounted, faceted(cohorts), pairs, {})).toEqual(uncounted);
  // No provable minimum, or minima in two Units: no single range, so no Price facet, and the Products still answer.
  const unpriced = [cohort(lamp, lampOnly), cohort(drill), cohort(saw)];
  expect(orderRetailPrices(asked, faceted(unpriced), pairs, {})).toEqual(asked);
  const mixed = [...pairs, pair(lampOnly, '120', ref('product-unit', '8'))];
  expect(orderRetailPrices(asked, faceted(cohorts), mixed, {})).toEqual(asked);
});

it('bounds exactly the domain a price range filters: choosing min to max keeps every priced Product', () => {
  // Broad Variant compatibility: an exact code hit on the Drill's dearer Variant shows only that price, yet its cohort
  // holds every matched Variant, so the range, both price orders and the bounds all compare its minimum of 100.
  const shown = {
    amount: '900',
    authority: 'DISPLAY_ONLY',
    currencyCode: 'CZK',
    evaluatedAt: '2026-12-18T09:00:00.000Z',
    outcome: 'PRICED',
    quantity: '1',
    taxBasis: 'PRE_TAX',
    unitId: piece.resourceId,
    variantId: drillLong.variantRef.resourceId,
  } as const;
  const answer = {
    ...results('RELEVANCE'),
    facets,
    items: results('RELEVANCE').items.map((item) =>
      item.productId === drill.resourceId
        ? {
            ...item,
            exactTarget: { kind: 'variant', variantId: drillLong.variantRef.resourceId } as const,
            prices: [shown],
          }
        : item,
    ),
  };
  const bounded = orderRetailPrices(answer, faceted(cohorts), pairs, {});
  const [group] = bounded?.facets?.state === 'ready' ? bounded.facets.items : [];
  expect(group).toEqual(priceRange('100', '150'));
  if (group?.kind !== 'range' || group.key.kind !== 'price') {
    throw new Error('Expected the Price facet range');
  }
  const chosen = orderRetailPrices(answer, faceted(cohorts), pairs, {
    filters: { price: { max: group.max, min: group.min } },
  });
  // Every Product with a price for this customer answers; only the unpriced Lamp is outside any range.
  expect(ids(chosen)).toEqual(idsOf(drill, saw));
  expect(chosen?.total).toBe(2);
  for (const sort of ['PRICE_ASC', 'PRICE_DESC'] as const) {
    const ordered = orderRetailPrices({ ...answer, sort }, faceted(cohorts), pairs, {
      filters: { price: { max: group.max, min: group.min } },
      sort,
    });
    expect(ids(ordered)?.toSorted()).toEqual(idsOf(drill, saw).toSorted());
  }
});

it('refuses bounds over cohorts that are not exactly the answer or prices stated twice', () => {
  const asked = { ...results('RELEVANCE'), facets };
  expect(orderRetailPrices(asked, faceted(cohorts.slice(1)), pairs, {})).toBeUndefined();
  expect(orderRetailPrices({ ...asked, nextCursor: 'more' }, faceted(cohorts), pairs, {})).toBeUndefined();
  expect(orderRetailPrices({ ...asked, total: 4 }, faceted(cohorts), pairs, {})).toBeUndefined();
  const foreign = [cohort(ref('product', '5'), lampOnly), ...cohorts.slice(1)];
  expect(orderRetailPrices(asked, faceted(foreign), pairs, {})).toBeUndefined();
  expect(orderRetailPrices(asked, faceted(cohorts), [...pairs, pair(sawOnly, '1')], {})).toBeUndefined();
  // The Price facet without the cohorts it is computed from is refused, never answered unbounded.
  expect(orderRetailPrices(asked, { priceFacet: true }, pairs, {})).toBeUndefined();
});
