import { test, expect } from './storefront.ts';

// Group-only links cannot identify which of the parent's SKUs matched. Do not count this as full HLE-04.
for (const [reference, ...spellings] of [
  ['M8x30', 'M8 x 30', 'M8×30', 'M8 × 30'],
  ['DIN7997', 'DIN 7997'],
] as const) {
  test(`AC-04-05 / HLE-04: ${reference} spellings show the same product and variant links across result pages`, async ({
    store,
  }) => {
    const expected = await store.results(reference);
    const comparisons = new Map<string, string[]>();
    for (const query of spellings) comparisons.set(query, await store.results(query));
    expect(expected.length, `No results for ${reference}`).toBeGreaterThan(0);
    for (const [query, actual] of comparisons) {
      expect(actual.length, `No results for ${query}`).toBeGreaterThan(0);
      expect(actual, `${query} compared with ${reference}`).toEqual(expected);
    }
  });
}
