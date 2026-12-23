import { randomUUID } from 'node:crypto';
import { Schema } from 'effect';
import { describe, it, expect } from 'effect-rstest';
import { StorefrontProductSearchResultsSchema } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import {
  checkPrivatePrice,
  checkWithheld,
  hasPrice,
} from '../integration/support/commerce-search-discovery-private-price-check.mts';

const variant = { amount: '120', productId: randomUUID(), unitId: randomUUID(), variantId: randomUUID() };
const other = randomUUID();
const currency = 'CZK';
const special = '11.73';
const listing = (amount: string, evaluatedAt = '2026-12-20T12:00:00.000Z') => {
  const common = { link: { reason: 'NO_ROUTE', state: 'unavailable' }, matches: [] };
  const price = {
    amount,
    authority: 'DISPLAY_ONLY',
    currencyCode: currency,
    evaluatedAt,
    outcome: 'PRICED',
    quantity: '1',
    taxBasis: 'PRE_TAX',
    unitId: variant.unitId,
    variantId: variant.variantId,
  };
  return Schema.decodeUnknownSync(StorefrontProductSearchResultsSchema)({
    items: [
      { ...common, name: 'Red mug', prices: [price], productId: variant.productId },
      { ...common, name: 'Blue mug', prices: [], productId: other },
    ],
    metricScope: 'PRODUCT_LEVEL',
    sort: 'PRICE_ASC',
    state: 'results',
    total: 2,
  });
};
const before = listing(variant.amount);
const second = listing(special);
const after = listing(variant.amount, '2026-12-20T12:01:00.000Z');
const check = (page: typeof before) => checkPrivatePrice(before, page, variant, currency, special);
describe('Retail private pricing', () => {
  it('allows only the evaluation clock to advance', () => expect(check(after)).toBe(true));
  it('requires the exact shared price before assignment, including variant and currency', () => {
    expect(hasPrice(listing('120.00'), variant, currency)).toBe(true);
    expect(hasPrice(second, variant, currency)).toBe(false);
    expect(hasPrice(before, variant, 'EUR')).toBe(false);
    expect(hasPrice(before, { ...variant, variantId: randomUUID() }, currency)).toBe(false);
  });
  it('rejects a private amount even on another product and at another scale', () => {
    const page = {
      ...before,
      items: before.items.map((row, i) =>
        i === 0 ? row : { ...row, prices: listing('11.7300').items[0]?.prices ?? [] },
      ),
    };
    expect(checkPrivatePrice(page, page, variant, currency, special)).toBe(false);
  });
  it('requires an explicitly unpriced page in title order without losing or changing any public product', () => {
    const order = [other, variant.productId];
    const bare = before.items.toReversed().map(({ prices: _prices, ...item }) => item);
    const page = { ...before, items: bare, pricing: { state: 'unavailable' }, sort: 'TITLE_ASC' } as const;
    expect(checkWithheld(before, page, order)).toBe(true);
    expect(checkWithheld(before, { ...before, items: bare, sort: 'TITLE_ASC' }, order)).toBe(false);
    expect(checkWithheld(before, { ...page, items: before.items.toReversed() }, order)).toBe(false);
    expect(checkWithheld(before, { ...page, items: bare.slice(1) }, order)).toBe(false);
    expect(checkWithheld(before, { ...page, items: bare.toReversed() }, order)).toBe(false);
    expect(checkWithheld(before, { ...page, items: bare.map((item) => ({ ...item, name: 'other' })) }, order)).toBe(
      false,
    );
  });
  it('rejects a scoped amount shown to the original shopper', () => expect(check(second)).toBe(false));
  it('rejects reordered or missing products, changed text and count drift', () => {
    expect(check({ ...after, items: after.items.toReversed() })).toBe(false);
    expect(check({ ...after, items: after.items.slice(1), total: 1 })).toBe(false);
    expect(check({ ...after, items: after.items.map((item) => ({ ...item, name: 'Other' })) })).toBe(false);
    expect(check({ ...after, total: 3 })).toBe(false);
  });
});
