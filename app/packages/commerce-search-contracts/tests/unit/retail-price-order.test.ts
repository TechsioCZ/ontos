import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  RetailPriceCohortSchema,
  orderRetailListingByPrice,
  retailPriceBounds,
} from '../../src/domain/retail-price-order.ts';
import type { RetailPriceCohort, RetailSelectionPrice } from '../../src/domain/retail-price-order.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const id = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const ref = (type: string, digit: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: id(digit),
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const piece = id('9');
const kilogram = id('8');

// Product P has two Variants (100 and 900), Q one (150), R one Variant and one package Option, S one unpriced Variant.
const p = ref('product', '1');
const q = ref('product', '2');
const r = ref('product', '3');
const s = ref('product', '4');
const variant = (productRef: typeof p, digit: string) => ({ productRef, variantRef: ref('variant', digit) });
const pCheap = variant(p, 'a');
const pDear = variant(p, 'b');
const qOnly = variant(q, 'c');
const rLoose = variant(r, 'd');
const sOnly = variant(s, 'e');
const rBox = {
  ...rLoose,
  packageOption: {
    contentRevision: { resourceRef: ref('package-definition', 'f'), revision: 1 },
    optionRef: ref('package-definition', 'f'),
  },
};
type Selection = typeof pCheap | typeof rBox;

const price = (selection: Selection, amount: string, unitId = piece, currencyCode = 'CZK'): RetailSelectionPrice => ({
  amount,
  currencyCode,
  packageId: 'packageOption' in selection ? selection.packageOption.optionRef.resourceId : undefined,
  productId: selection.productRef.resourceId,
  unitId,
  variantId: selection.variantRef.resourceId,
});
const decodeCohort = Schema.decodeUnknownSync(RetailPriceCohortSchema);
const cohort = (productRef: typeof p, ...selections: Selection[]): RetailPriceCohort =>
  decodeCohort({ productRef: { ...productRef, resourceType: 'commerce.catalog.product' }, selections });
const prices = [price(pCheap, '100'), price(pDear, '900'), price(qOnly, '150')];
const cohorts = [cohort(p, pCheap, pDear), cohort(q, qOnly)];
const order = (input: Partial<Parameters<typeof orderRetailListingByPrice>[0]>) =>
  orderRetailListingByPrice({ cohorts, prices, ...input });
const ordered = (...products: (typeof p)[]) => ({
  kind: 'ordered',
  productIds: products.map(({ resourceId }) => resourceId),
});
const incomparable = { kind: 'incomparable' };
const bounded = (min: string, max: string) => ({ currencyCode: 'CZK', kind: 'bounds', max, min, unitId: piece });

it('orders both ways by the same Product minimum, never by the dearest Variant', () => {
  expect(order({ sort: 'PRICE_ASC' })).toEqual(ordered(p, q));
  expect(order({ sort: 'PRICE_DESC' })).toEqual(ordered(q, p));
});

it('ranges over the same minimum, inclusive at both bounds, and keeps Search order without a price order', () => {
  expect(order({ range: { max: '500', min: '150' } })).toEqual(ordered(q));
  expect(order({ range: { max: '100' } })).toEqual(ordered(p));
  expect(order({ range: { min: '100.000' } })).toEqual(ordered(p, q));
  expect(order({ cohorts: [cohort(q, qOnly), cohort(p, pCheap, pDear)], range: { min: '0' } })).toEqual(ordered(q, p));
  expect(order({ range: { max: '99.99' } })).toEqual(ordered());
});

it('keeps a Product without a provable minimum last both ways and out of every range', () => {
  const unpriced = [...cohorts, cohort(s, sOnly)];
  expect(order({ cohorts: unpriced, sort: 'PRICE_ASC' })).toEqual(ordered(p, q, s));
  expect(order({ cohorts: unpriced, sort: 'PRICE_DESC' })).toEqual(ordered(q, p, s));
  expect(order({ cohorts: unpriced, range: { min: '0' } })).toEqual(ordered(p, q));
  // An empty cohort, or a relevant selection without a price, never yields a partial minimum.
  const missing = { ...pDear, variantRef: ref('variant', '7') };
  for (const unknown of [cohort(p), cohort(p, pCheap, pDear, missing)]) {
    expect(order({ cohorts: [unknown, cohort(q, qOnly)], sort: 'PRICE_ASC' })).toEqual(ordered(q, p));
    expect(order({ cohorts: [unknown, cohort(q, qOnly)], range: { max: '1000' } })).toEqual(ordered(q));
  }
  // Only the relevant selections count: the cheap Variant outside the cohort does not lower P.
  expect(order({ cohorts: [cohort(p, pDear), cohort(q, qOnly)], sort: 'PRICE_ASC' })).toEqual(ordered(q, p));
  // A selection of another Product never makes this Product's minimum.
  expect(order({ cohorts: [cohort(p, qOnly), cohort(q, qOnly)], sort: 'PRICE_ASC' })).toEqual(ordered(q, p));
});

it('never merges a loose Unit with a package of another Unit without owner conversion', () => {
  const mixed = [...prices, price(rLoose, '10'), price(rBox, '90', kilogram)];
  expect(order({ cohorts: [...cohorts, cohort(r, rLoose, rBox)], prices: mixed, sort: 'PRICE_ASC' })).toEqual(
    ordered(p, q, r),
  );
  expect(order({ cohorts: [...cohorts, cohort(r, rLoose)], prices: mixed, sort: 'PRICE_ASC' })).toEqual(
    ordered(r, p, q),
  );
});

it('refuses one order across Products whose minima have different Units or currencies', () => {
  for (const other of [price(sOnly, '120', kilogram), price(sOnly, '120', piece, 'EUR')]) {
    const withOther = {
      cohorts: [...cohorts, cohort(s, sOnly)],
      prices: [...prices, other],
      sort: 'PRICE_ASC',
    } as const;
    expect(order(withOther)).toEqual(incomparable);
  }
});

it('breaks equal prices by Product identity ascending in either direction', () => {
  const tied = [price(pCheap, '150'), price(qOnly, '150.0')];
  const both = [cohort(q, qOnly), cohort(p, pCheap)];
  expect(order({ cohorts: both, prices: tied, sort: 'PRICE_ASC' })).toEqual(ordered(p, q));
  expect(order({ cohorts: both, prices: tied, sort: 'PRICE_DESC' })).toEqual(ordered(p, q));
});

it('refuses a Product or a selection price stated twice instead of choosing one by position', () => {
  expect(order({ cohorts: [...cohorts, cohort(p, pCheap)], sort: 'PRICE_ASC' })).toEqual(incomparable);
  expect(order({ prices: [...prices, price(pCheap, '50')], sort: 'PRICE_ASC' })).toEqual(incomparable);
});

it('refuses to call a nonempty answer price-ordered when no Product has a provable minimum', () => {
  for (const ask of [{ sort: 'PRICE_ASC' }, { range: { min: '0' } }] as const) {
    expect(order({ ...ask, cohorts: [cohort(p), cohort(s, sOnly)] })).toEqual({ kind: 'unpriced' });
  }
  expect(order({ cohorts: [], sort: 'PRICE_DESC' })).toEqual(ordered());
});

it('bounds the answer by the lowest and highest Product minimum, never by a dearer Variant or an unpriced Product', () => {
  const bounds = (input: Partial<Parameters<typeof retailPriceBounds>[0]>) =>
    retailPriceBounds({ cohorts, prices, ...input });
  // P's dearer Variant at 900 is not its minimum, so the range stops at Q's 150; S without a price adds nothing.
  expect(bounds({})).toEqual(bounded('100', '150'));
  expect(bounds({ cohorts: [...cohorts, cohort(s, sOnly)] })).toEqual(bounded('100', '150'));
  expect(bounds({ cohorts: [cohort(p, pDear), cohort(q, qOnly)] })).toEqual(bounded('150', '900'));
  expect(bounds({ cohorts: [cohort(q, qOnly)] })).toEqual(bounded('150', '150'));
});

it('states no range without a provable minimum or across Units and currencies, and refuses a malformed input', () => {
  for (const none of [[], [cohort(p), cohort(s, sOnly)]]) {
    expect(retailPriceBounds({ cohorts: none, prices })).toEqual({ kind: 'none' });
  }
  for (const other of [price(sOnly, '120', kilogram), price(sOnly, '120', piece, 'EUR')]) {
    expect(retailPriceBounds({ cohorts: [...cohorts, cohort(s, sOnly)], prices: [...prices, other] })).toEqual({
      kind: 'none',
    });
  }
  expect(retailPriceBounds({ cohorts: [...cohorts, cohort(p, pCheap)], prices })).toEqual({ kind: 'malformed' });
  expect(retailPriceBounds({ cohorts, prices: [...prices, price(pCheap, '50')] })).toEqual({ kind: 'malformed' });
});

it('bounds exactly the domain a range filters: the returned min to max keeps every Product with a price', () => {
  // P's cohort holds both Variants, as under broad compatibility, so its minimum is 100 even where only 900 is shown.
  const all = [...cohorts, cohort(r, rLoose, rBox), cohort(s, sOnly)];
  const priced = [...prices, price(rLoose, '120'), price(rBox, '130')];
  const bounds = retailPriceBounds({ cohorts: all, prices: priced });
  expect(bounds).toEqual(bounded('100', '150'));
  if (bounds.kind !== 'bounds') {
    throw new Error('Expected bounds');
  }
  const range = { max: bounds.max, min: bounds.min };
  // S has no price for this customer: no range holds it. Every other Product answers, in either order.
  expect(order({ cohorts: all, prices: priced, range })).toEqual(ordered(p, q, r));
  expect(order({ cohorts: all, prices: priced, range, sort: 'PRICE_ASC' })).toEqual(ordered(p, r, q));
  expect(order({ cohorts: all, prices: priced, range, sort: 'PRICE_DESC' })).toEqual(ordered(q, r, p));
});
