// A staff detail page of products (with their variants) holds up to `limit` products while their variants fit the
// budget. A product with more variants than the budget still goes on its own page, so paging always advances, and
// following `productsNextOffset` to the end yields every product exactly once.
import { Effect } from 'effect';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { expect, it } from 'effect-rstest';

import {
  DETAIL_VARIANT_BUDGET,
  rowsWithinVariantBudget,
  storefrontProducts,
} from '../../src/services/merchandise-queries.ts';

interface Row {
  readonly id: string;
  readonly variantCount: number;
}

const rowsOf = (counts: readonly number[]): Row[] =>
  counts.map((variantCount, index) => ({ id: `p${index}`, variantCount }));

/** The staff read's paging over one sorted list: each page is cut by the budget, the next offset follows it. */
const pageThrough = (rows: readonly Row[], limit: number) => {
  const pages: string[][] = [];
  let offset = 0;
  while (offset < rows.length) {
    const window = rows.slice(offset, offset + limit);
    const count = rowsWithinVariantBudget(window, limit);
    expect(count).toBeGreaterThan(0);
    pages.push(window.slice(0, count).map((row) => row.id));
    offset += count;
  }
  return pages;
};

it('takes a full page of small products', () => {
  const rows = rowsOf([1, 1, 5, 1, 5]);
  expect(rowsWithinVariantBudget(rows, 5)).toBe(5);
});

it('stops before a product that would push the page over the variant budget', () => {
  expect(DETAIL_VARIANT_BUDGET).toBe(200);
  // 1 + 5 fit; the 200-variant product would make 206 > 200, so the page is cut there.
  expect(rowsWithinVariantBudget(rowsOf([1, 5, 200, 1]), 50)).toBe(2);
});

it('takes a single product that fills the budget exactly, and nothing after it', () => {
  expect(rowsWithinVariantBudget(rowsOf([200, 1]), 50)).toBe(1);
});

it('always takes the first product, even one larger than the budget', () => {
  expect(rowsWithinVariantBudget(rowsOf([400, 1, 1]), 50)).toBe(1);
});

it('reports a page as cut short only when rows remain beyond it', () => {
  // The page holds 50 products at most, so a 50-row window with no budget cut takes all of them.
  const rows = rowsOf(Array.from({ length: 50 }, () => 1));
  expect(rowsWithinVariantBudget(rows, 50)).toBe(50);
  expect(rowsWithinVariantBudget(rowsOf([1, 200]), 2)).toBe(1);
});

it('takes nothing for a zero limit', () => {
  expect(rowsWithinVariantBudget(rowsOf([1, 1]), 0)).toBe(0);
});

it('following the next offset to the end lists every product once, in order', () => {
  const counts = [1, 5, 200, 1, 1, 150, 400, 1, 5, 5, 1, 200, 1, 1, 1, 60, 1];
  const rows = rowsOf(counts);
  for (const limit of [1, 2, 5, 50, 250]) {
    const pages = pageThrough(rows, limit);
    const listed = pages.flat();
    expect(listed).toEqual(rows.map((row) => row.id));
    expect(new Set(listed).size).toBe(rows.length);
    for (const page of pages) {
      expect(page.length).toBeLessThanOrEqual(limit);
    }
  }
});

it('pages a catalog of one-variant products by the variant budget, not the limit alone', () => {
  // 1306 products with one variant each: a page carries 200 variants, so 200 products, until the last one.
  const rows = rowsOf(Array.from({ length: 1306 }, () => 1));
  const pages = pageThrough(rows, 250);
  expect(pages.map((page) => page.length)).toEqual([200, 200, 200, 200, 200, 200, 106]);
});

it.live('hydrates variants in the first statement for a single full product', () =>
  Effect.gen(function* singleProduct() {
    const statements: string[] = [];
    const db = yield* makeTestDatabase((text) =>
      Effect.sync(() => {
        statements.push(text);
        return [];
      }),
    );
    const scope = {
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      tenantId: '00000000-0000-4000-8000-000000000002',
    };
    yield* storefrontProducts(db, scope, { query: { pageSize: 1 } }).pipe(Effect.flip);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("'document', v.document");
    expect(statements[0]).toContain('null::int as "variant_count"');
  }),
);
