import { expect, it } from 'effect-rstest';

import { matchesExactCode } from './exact-codes.mts';
import type { StorefrontRoute } from './storefront.mts';

const productId = '10000000-0000-4000-8000-000000000001';
const variantId = '10000000-0000-4000-8000-000000000002';
const other = '10000000-0000-4000-8000-000000000003';
// Every hit carries the address its storefront confirmed; none is confirmed here.
const link = { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' } as const;
const response = (route: StorefrontRoute, items: readonly unknown[]) => {
  if (route === 'listing') {
    return { items, sort: 'RELEVANCE', state: 'results' };
  }
  if (route === 'full') {
    return {
      categories: { state: 'disabled' },
      content: { state: 'disabled' },
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items },
      state: 'results',
    };
  }
  return {
    groups: [
      { group: 'CATEGORIES', items: [] },
      { group: 'PRODUCTS', items },
    ],
    state: 'suggestions',
  };
};

for (const route of ['listing', 'full', 'suggestions'] as const) {
  for (const code of ['SKU', 'GTIN'] as const) {
    it(`${route} requires the first Product to disclose the assigned Variant and current ${code}`, () => {
      const match = { code, historical: false, kind: 'code' };
      const target = { kind: 'variant', variantId };
      const item = { link, matches: [match], name: 'Product', productId };
      const hit = { ...item, exactTarget: target };
      const passes = (items: readonly unknown[], status = 200) =>
        matchesExactCode(
          route,
          { body: JSON.stringify(response(route, items)), elapsedMs: 1, status },
          { productId, variantId },
          code,
        );
      expect(passes([hit])).toBe(true);
      expect(passes([hit, hit])).toBe(false);
      expect(passes([hit, { ...hit, productId: other }, { ...hit, productId: other }])).toBe(false);
      expect(passes([{ ...hit, matches: [match, { ...match, code: code === 'SKU' ? 'GTIN' : 'SKU' }] }])).toBe(false);
      expect(passes([{ ...hit, productId: other }, hit])).toBe(false);
      expect(passes([{ ...hit, matches: [{ ...match, historical: true }] }])).toBe(false);
      expect(passes([{ ...hit, matches: [] }])).toBe(false);
      expect(passes([{ ...hit, matches: [{ ...match, code: code === 'SKU' ? 'GTIN' : 'SKU' }] }])).toBe(false);
      expect(passes([{ ...hit, exactTarget: { ...target, variantId: other } }])).toBe(false);
      expect(passes([item])).toBe(false);
      expect(passes([{ ...hit, privateField: true }])).toBe(false);
      expect(passes([hit], 201)).toBe(false);
    });
  }
}
