import { randomUUID } from 'node:crypto';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { StorefrontProductSearchResultsSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  metricExpectation,
  metricMismatches,
} from '../integration/support/commerce-search-discovery-metric-expectations.mts';

const ids = {
  cheap: 'red',
  dear: 'blue',
  p: 'P',
  q: 'Q',
  qVariant: 'yellow',
  u: 'U',
  unitId: 'piece',
  uVariant: 'white',
};
it('a zero-stock minimum changes membership and price bounds only when the whole Product qualifies', () => {
  const matching = metricExpectation(ids, 'matching', false, true);
  const product = metricExpectation(ids, 'product', false, true);
  expect(matching.order).toEqual(['Q']);
  expect(matching.range).toEqual(['150', '500']);
  expect(product.order).toEqual(['P', 'Q']);
  expect(product.range).toEqual(['100', '150']);
  expect(matching.prices.get('P')).toEqual([['blue', '500']]);
  expect(product.prices.get('P')).toEqual([
    ['red', '100'],
    ['blue', '500'],
  ]);
});
it('a recount changes the named stock and a revision reverses both orders without pricing U', () => {
  expect(metricExpectation(ids, 'recounted', false, false).stock.get('P')).toEqual([
    ['red', '5'],
    ['blue', '5'],
  ]);
  expect(metricExpectation(ids, 'recounted', false, false).order).toEqual(['P', 'Q', 'U']);
  expect(metricExpectation(ids, 'revised', false, false).order).toEqual(['Q', 'P', 'U']);
  expect(metricExpectation(ids, 'revised', true, false).order).toEqual(['P', 'Q', 'U']);
  expect(metricExpectation(ids, 'revised', false, true).order).toEqual(['Q']);
});

it('checks a decoded capped page and reports every mismatch without exposing customer data', () => {
  const q = randomUUID();
  const variantId = randomUUID();
  const unitId = randomUUID();
  const fixture = { ...ids, q, qVariant: variantId, unitId };
  const price = {
    amount: '150.00',
    authority: 'DISPLAY_ONLY',
    currencyCode: 'CZK',
    evaluatedAt: '2026-12-20T12:00:00.000Z',
    outcome: 'PRICED',
    quantity: '1',
    taxBasis: 'PRE_TAX',
    unitId,
    variantId,
  };
  const stock = { state: 'IN_STOCK', variants: [{ available: { amount: '5', unitId }, state: 'IN_STOCK', variantId }] };
  const item = { link: { reason: 'NO_ROUTE', state: 'unavailable' }, matches: [], name: 'Mug', productId: q, stock };
  const page = Schema.decodeUnknownSync(StorefrontProductSearchResultsSchema)({
    facets: {
      items: [
        { count: 1, key: { kind: 'stock' }, kind: 'in_stock' },
        { currencyCode: 'CZK', key: { kind: 'price' }, kind: 'range', max: '500.00', min: '150.00', unitId },
      ],
      state: 'ready',
    },
    items: [{ ...item, prices: [price] }],
    metricScope: 'MATCHING_SELECTIONS',
    sort: 'PRICE_ASC',
    state: 'results',
    total: 1,
  });
  const check = (answer: typeof page) => metricMismatches(answer, fixture, 'matching', 'PRICE_ASC', true);
  expect(check(page)).toEqual([]);
  const items = page.items.map((row) => ({
    ...row,
    prices: row.prices?.map((line) => ({ ...line, amount: '11.73' })) ?? [],
  }));
  expect(check({ ...page, facets: { state: 'unavailable' }, items })).toEqual([
    'Q prices (lines=1)',
    'facets not ready',
  ]);
  expect(check({ ...page, items: page.items.map((row) => ({ ...row, productId: randomUUID() })) })).toContain(
    'order=other',
  );
});
