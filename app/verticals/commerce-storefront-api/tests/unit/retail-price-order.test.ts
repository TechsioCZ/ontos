import { RetailPriceCohortSchema } from '@app/commerce-search-contracts/domain/retail-price-order';
import type { RetailPriceCohort } from '@app/commerce-search-contracts/domain/retail-price-order';
import type { StorefrontProductSearchResults } from '@app/commerce-storefront-api-contracts/search';
import { Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { orderRetailPrices, retailPriceDomains } from '../../api/ingress/retail-display-prices.ts';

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
// Drill: 100 and 900, Saw: 150, Lamp: no price at all (Pricing proved its relevant Variant has none).
const pairs = [pair(drillBare, '100'), pair(drillLong, '900'), pair(sawOnly, '150')];
/** Pricing proved these selections have no applicable price for the customer. */
const absent = (...chosen: (typeof drillBare)[]) =>
  chosen.map((choice) => ({ decision: { lines: [{ catalog: { selection: choice, unitRef: piece } }] } }));
const lampAbsent = absent(lampOnly);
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
// What the edge compares: each item's price domain, and whether Search says the storefront offers the Price facet.
const named = (domains: readonly RetailPriceCohort[]) => ({ domains });
const faceted = (domains: readonly RetailPriceCohort[]) => ({ domains, priceFacet: true }) as const;

it('orders all 24 Products and ranges over the same complete set (#1696)', () => {
  const choices = Array.from({ length: 24 }, (_, index) => {
    const suffix = String(index).padStart(12, '0');
    const productRef = { ...drill, resourceId: `${id('1').slice(0, 24)}${suffix}` };
    return { productRef, variantRef: { ...drillBare.variantRef, resourceId: `${id('a').slice(0, 24)}${suffix}` } };
  });
  const domains = named(choices.map((choice) => cohort(choice.productRef, choice)));
  const prices = choices.map((choice, index) => pair(choice, String(24 - index)));
  const productIds = choices.map((choice) => choice.productRef.resourceId);
  const [item] = results('RELEVANCE').items;
  assert.isDefined(item);
  const items = productIds.map((productId) => ({ ...item, productId }));
  const sorts = ['PRICE_ASC', 'PRICE_DESC'] as const;
  for (const sort of sorts) {
    const answer = orderRetailPrices({ items, sort, sorts, state: 'results', total: 24 }, domains, prices, [], {
      sort,
    });
    expect(ids(answer)).toEqual(sort === 'PRICE_ASC' ? productIds.toReversed() : productIds);
    expect(answer?.sorts).toEqual(sorts);
  }
  const ranged = orderRetailPrices({ ...results('RELEVANCE'), items, total: 24 }, domains, prices, [], {
    filters: { price: { max: '1' } },
  });
  expect(ids(ranged)).toEqual(productIds.slice(-1));
  expect(ranged?.total).toBe(1);
});

it('orders a complete priced answer by the same Product minimum both ways, unpriced Products last', () => {
  const ascending = orderRetailPrices({ ...results('PRICE_ASC'), facets }, named(cohorts), pairs, lampAbsent, {
    sort: 'PRICE_ASC',
  });
  expect(ids(ascending)).toEqual(idsOf(drill, saw, lamp));
  // A price order keeps the counted facet groups: it removes no Product.
  expect(ascending?.facets).toEqual(facets);
  expect(ascending?.total).toBe(3);
  const descending = orderRetailPrices(results('PRICE_DESC'), named(cohorts), pairs, lampAbsent, {
    sort: 'PRICE_DESC',
  });
  expect(ids(descending)).toEqual(idsOf(saw, drill, lamp));
});

it('states the Price facet beside a price order only where Search says the storefront offers it', () => {
  const asked = { ...results('PRICE_ASC'), facets };
  // A price order alone never needs the Price facet.
  expect(orderRetailPrices(asked, named(cohorts), pairs, lampAbsent, { sort: 'PRICE_ASC' })?.facets).toEqual(facets);
  const offered = orderRetailPrices(asked, faceted(cohorts), pairs, lampAbsent, { sort: 'PRICE_ASC' });
  expect(offered?.facets).toEqual({ items: [priceRange('100', '150')], state: 'ready' });
  expect(ids(offered)).toEqual(idsOf(drill, saw, lamp));
  // Facets left out: there is nowhere to state it.
  expect(
    orderRetailPrices(results('PRICE_ASC'), faceted(cohorts), pairs, lampAbsent, { sort: 'PRICE_ASC' }),
  ).not.toHaveProperty('facets');
});

it('narrows by the minimum, counts what remains and bounds the Price facet by the minima before the range', () => {
  const range = { filters: { price: { max: '500', min: '150' } } } as const;
  const ranged = orderRetailPrices({ ...results('RELEVANCE'), facets }, named(cohorts), pairs, lampAbsent, range);
  expect(ids(ranged)).toEqual(idsOf(saw));
  expect(ranged?.total).toBe(1);
  // The groups it is given are those the edge counted under the same range: it states them as given.
  expect(ranged?.facets).toEqual(facets);
  // A range control keeps its bounds beside the range: the minima of the answer before it, 100 to 150.
  const offered = orderRetailPrices({ ...results('RELEVANCE'), facets }, faceted(cohorts), pairs, lampAbsent, range);
  expect(offered?.facets).toEqual({ items: [priceRange('100', '150')], state: 'ready' });
  const none = orderRetailPrices(results('PRICE_ASC'), named(cohorts), pairs, lampAbsent, {
    filters: { price: { max: '99' } },
    sort: 'PRICE_ASC',
  });
  expect(none).toMatchObject({ items: [], total: 0 });
  expect(none).not.toHaveProperty('facets');
});

it('leaves an answer without a price question or the Price facet untouched', () => {
  const answer = { ...results('RELEVANCE'), facets };
  expect(orderRetailPrices(answer, named(cohorts), pairs, lampAbsent, {})).toBe(answer);
});

it('refuses rather than guesses without cohorts, past a cursor, on another order, unanswered or across Units', () => {
  const asked = { sort: 'PRICE_ASC' } as const;
  expect(retailPriceDomains(results('PRICE_ASC').items)).toBeUndefined();
  expect(retailPriceDomains(results('PRICE_ASC').items, cohorts.slice(1))).toBeUndefined();
  expect(orderRetailPrices(results('RELEVANCE'), named(cohorts), pairs, lampAbsent, asked)).toBeUndefined();
  expect(
    orderRetailPrices({ ...results('PRICE_ASC'), nextCursor: 'more' }, named(cohorts), pairs, lampAbsent, asked),
  ).toBeUndefined();
  expect(orderRetailPrices(results('PRICE_ASC'), named(cohorts.slice(1)), pairs, lampAbsent, asked)).toBeUndefined();
  // A relevant selection Pricing answered neither way is never ordered as if it had no price.
  expect(orderRetailPrices(results('PRICE_ASC'), named(cohorts), pairs, [], asked)).toBeUndefined();
  const mixed = [...pairs, pair(lampOnly, '120', ref('product-unit', '8'))];
  expect(orderRetailPrices(results('PRICE_ASC'), named(cohorts), mixed, [], asked)).toBeUndefined();
});

it('states the Price facet range of the whole answer before any range, and only where Search offers it', () => {
  const asked = { ...results('RELEVANCE'), facets };
  // Drill's 900 is not its minimum and the Lamp without a price adds nothing: the range is 100 to 150, in Search's order.
  const bounded = orderRetailPrices(asked, faceted(cohorts), pairs, lampAbsent, {});
  expect(bounded?.facets).toEqual({ items: [priceRange('100', '150')], state: 'ready' });
  expect(ids(bounded)).toEqual(idsOf(lamp, drill, saw));
  // Domains alone do not offer the Price facet; without counted groups there is nowhere to state it.
  expect(orderRetailPrices(asked, named(cohorts), pairs, lampAbsent, {})).toBe(asked);
  const uncounted = { ...results('RELEVANCE'), facets: { state: 'unavailable' } } as const;
  expect(orderRetailPrices(uncounted, faceted(cohorts), pairs, lampAbsent, {})).toEqual(uncounted);
  // No Product with a price, or minima in two Units: no single range, so no Price facet, and the Products still answer.
  const unpriced = [cohort(lamp, lampOnly), cohort(drill), cohort(saw)];
  expect(orderRetailPrices(asked, faceted(unpriced), pairs, lampAbsent, {})).toEqual(asked);
  const mixed = [...pairs, pair(lampOnly, '120', ref('product-unit', '8'))];
  expect(orderRetailPrices(asked, faceted(cohorts), mixed, [], {})).toEqual(asked);
});

it('bounds exactly the prices each item shows: choosing min to max keeps every priced Product', () => {
  // An exact code hit on the Drill's dearer Variant shows only that price, so its minimum is 900, not its sibling's 100:
  // the range, both price orders and the bounds all compare it.
  const answer = {
    ...results('RELEVANCE'),
    facets,
    items: results('RELEVANCE').items.map((item) =>
      item.productId === drill.resourceId
        ? { ...item, exactTarget: { kind: 'variant', variantId: drillLong.variantRef.resourceId } as const }
        : item,
    ),
  };
  const domains = retailPriceDomains(answer.items, cohorts);
  assert(domains !== undefined);
  const bounded = orderRetailPrices(answer, faceted(domains), pairs, lampAbsent, {});
  const [group] = bounded?.facets?.state === 'ready' ? bounded.facets.items : [];
  expect(group).toEqual(priceRange('150', '900'));
  if (group?.kind !== 'range' || group.key.kind !== 'price') {
    throw new Error('Expected the Price facet range');
  }
  const chosen = orderRetailPrices(answer, faceted(domains), pairs, lampAbsent, {
    filters: { price: { max: group.max, min: group.min } },
  });
  // Every Product with a price for this customer answers; only the Lamp without one is outside any range.
  expect(ids(chosen)).toEqual(idsOf(drill, saw));
  expect(chosen?.total).toBe(2);
  for (const sort of ['PRICE_ASC', 'PRICE_DESC'] as const) {
    const ordered = orderRetailPrices({ ...answer, sort }, faceted(domains), pairs, lampAbsent, {
      filters: { price: { max: group.max, min: group.min } },
      sort,
    });
    expect(ids(ordered)?.toSorted()).toEqual(idsOf(drill, saw).toSorted());
  }
});

it('bounds the Price facet without the choices and Products Pricing proved have no price', () => {
  const asked = { ...results('RELEVANCE'), facets };
  // The Drill's bare Variant at 100 has no price for this customer: its minimum is 900, and the Lamp shows none.
  const drillPairs = [pair(drillLong, '900'), pair(sawOnly, '150')];
  const bounded = orderRetailPrices(asked, faceted(cohorts), drillPairs, absent(drillBare, lampOnly), {});
  expect(bounded?.facets).toEqual({ items: [priceRange('150', '900')], state: 'ready' });
  expect(ids(bounded)).toEqual(idsOf(lamp, drill, saw));
  // Every choice proven without a price: no range can be stated, and the Products still answer.
  const everything = absent(lampOnly, drillBare, drillLong, sawOnly);
  expect(orderRetailPrices(asked, faceted(cohorts), [], everything, {})).toEqual(asked);
});

it('refuses bounds over domains that are not exactly the answer, unanswered, or prices stated twice', () => {
  const asked = { ...results('RELEVANCE'), facets };
  expect(orderRetailPrices(asked, faceted(cohorts.slice(1)), pairs, lampAbsent, {})).toBeUndefined();
  expect(orderRetailPrices({ ...asked, nextCursor: 'more' }, faceted(cohorts), pairs, lampAbsent, {})).toBeUndefined();
  expect(orderRetailPrices({ ...asked, total: 4 }, faceted(cohorts), pairs, lampAbsent, {})).toBeUndefined();
  const foreign = [cohort(ref('product', '5'), lampOnly), ...cohorts.slice(1)];
  expect(orderRetailPrices(asked, faceted(foreign), pairs, lampAbsent, {})).toBeUndefined();
  // A relevant selection Pricing answered neither way never bounds the facet from the prices that remain.
  expect(orderRetailPrices(asked, faceted(cohorts), pairs, [], {})).toBeUndefined();
  expect(orderRetailPrices(asked, faceted(cohorts), [...pairs, pair(sawOnly, '1')], lampAbsent, {})).toBeUndefined();
});

it('keeps a Product Pricing proved has no price last in both orders and outside every range', () => {
  const ascending = orderRetailPrices(results('PRICE_ASC'), named(cohorts), pairs, lampAbsent, { sort: 'PRICE_ASC' });
  expect(ids(ascending)).toEqual(idsOf(drill, saw, lamp));
  const descending = orderRetailPrices(results('PRICE_DESC'), named(cohorts), pairs, lampAbsent, {
    sort: 'PRICE_DESC',
  });
  expect(ids(descending)).toEqual(idsOf(saw, drill, lamp));
  const ranged = orderRetailPrices(results('RELEVANCE'), named(cohorts), pairs, lampAbsent, {
    filters: { price: { min: '0' } },
  });
  // A range from zero still never matches a Product without a price: it is not a zero price.
  expect(ids(ranged)).toEqual(idsOf(drill, saw));
});

it('ranks a Product by its choices that have a price when Pricing proved another has none', () => {
  // The Drill's bare Variant has no price for this customer, so its minimum is its other Variant's 900, never 100.
  const drillPairs = [pair(drillLong, '900'), pair(sawOnly, '150')];
  const withoutBare = absent(drillBare, lampOnly);
  const ascending = orderRetailPrices(results('PRICE_ASC'), named(cohorts), drillPairs, withoutBare, {
    sort: 'PRICE_ASC',
  });
  expect(ids(ascending)).toEqual(idsOf(saw, drill, lamp));
  const descending = orderRetailPrices(results('PRICE_DESC'), named(cohorts), drillPairs, withoutBare, {
    sort: 'PRICE_DESC',
  });
  expect(ids(descending)).toEqual(idsOf(drill, saw, lamp));
  for (const [price, expected] of [
    [{ min: '800' }, idsOf(drill)],
    [{ max: '500' }, idsOf(saw)],
  ] as const) {
    const ranged = orderRetailPrices(results('RELEVANCE'), named(cohorts), drillPairs, withoutBare, {
      filters: { price },
    });
    expect(ids(ranged)).toEqual(expected);
  }
});

it('orders an answer without any price by identity only when Pricing answered every relevant selection', () => {
  const everything = absent(lampOnly, drillBare, drillLong, sawOnly);
  for (const sort of ['PRICE_ASC', 'PRICE_DESC'] as const) {
    const ordered = orderRetailPrices(results(sort), named(cohorts), [], everything, { sort });
    expect(ids(ordered)).toEqual(idsOf(drill, saw, lamp));
    expect(ordered?.total).toBe(3);
  }
  const ranged = orderRetailPrices({ ...results('RELEVANCE'), facets }, named(cohorts), [], everything, {
    filters: { price: { max: '1000' } },
  });
  expect(ranged).toMatchObject({ facets, items: [], total: 0 });
  // Not backed: a relevant selection Pricing did not answer.
  const asked = { sort: 'PRICE_ASC' } as const;
  expect(
    orderRetailPrices(results('PRICE_ASC'), named(cohorts), [], absent(lampOnly, drillBare, sawOnly), asked),
  ).toBeUndefined();
});

it('treats a Product with no relevant selection as one without a price in every answer', () => {
  // Search named no relevant selection of the Lamp: it has nothing to price, so it shows no price.
  const unnamed = [cohort(lamp), cohort(drill, drillBare, drillLong), cohort(saw, sawOnly)];
  const asked = { sort: 'PRICE_ASC' } as const;
  // Beside priced Products it comes last and matches no range ...
  expect(ids(orderRetailPrices(results('PRICE_ASC'), named(unnamed), pairs, [], asked))).toEqual(
    idsOf(drill, saw, lamp),
  );
  expect(
    ids(orderRetailPrices(results('RELEVANCE'), named(unnamed), pairs, [], { filters: { price: { min: '0' } } })),
  ).toEqual(idsOf(drill, saw));
  // ... and so it does where no Product has a price: the same rule, never a refusal.
  const noneShown = absent(drillBare, drillLong, sawOnly);
  expect(ids(orderRetailPrices(results('PRICE_ASC'), named(unnamed), [], noneShown, asked))).toEqual(
    idsOf(drill, saw, lamp),
  );
  expect(
    orderRetailPrices(results('RELEVANCE'), named(unnamed), [], noneShown, { filters: { price: { min: '0' } } }),
  ).toMatchObject({ items: [], total: 0 });
});

it('narrows an exact choice to that choice, so it is ordered by the price it shows', () => {
  const exactBare = results('PRICE_DESC');
  const items = exactBare.items.map((item) =>
    item.productId === drill.resourceId
      ? { ...item, exactTarget: { kind: 'variant' as const, variantId: drillBare.variantRef.resourceId } }
      : item,
  );
  const domains = retailPriceDomains(items, cohorts);
  expect(domains?.map(({ selections }) => selections)).toEqual([[lampOnly], [drillBare], [sawOnly]]);
  // Under broad compatibility the Drill's cohort also holds its 900 sibling; its exact choice has none for this
  // customer, so it shows none and goes last, never ranked or ranged by the sibling.
  const exactAbsent = absent(drillBare, lampOnly);
  const siblingOnly = [pair(drillLong, '900'), pair(sawOnly, '150')];
  assert(domains !== undefined);
  const answer = { ...exactBare, items };
  expect(ids(orderRetailPrices(answer, named(domains), siblingOnly, exactAbsent, { sort: 'PRICE_DESC' }))).toEqual(
    idsOf(saw, drill, lamp),
  );
  expect(
    ids(
      orderRetailPrices(answer, named(domains), siblingOnly, exactAbsent, {
        filters: { price: { max: '1000', min: '800' } },
      }),
    ),
  ).toEqual([]);
});
