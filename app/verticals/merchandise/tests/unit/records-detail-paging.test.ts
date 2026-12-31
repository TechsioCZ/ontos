// A staff detail page of products (with their variants) holds up to `limit` products while their variants fit the
// budget. A product with more variants than the budget still goes on its own page, so paging always advances, and
// following `productsNextOffset` to the end yields every product exactly once.
import { loadModule, parseSync } from 'libpg-query';
import { Effect, Schema } from 'effect';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { expect, it } from 'effect-rstest';
import { StorefrontCatalogQuerySchema } from '@app/merchandise-storefront-contracts/storefront-records';
import { RecordsViewSchema } from '../../shared/apis/records.ts';

import {
  categoryTree,
  countWithinBytes,
  DETAIL_VARIANT_BUDGET,
  rowsWithinVariantBudget,
  staffProducts,
  storefrontProducts,
  WALK_PAGE_BYTES,
  WALK_VARIANT_BUDGET,
} from '../../src/services/merchandise-queries.ts';

interface Row {
  readonly id: string;
  readonly variantCount: number;
}

const rowsOf = (counts: readonly number[]): Row[] =>
  counts.map((variantCount, index) => ({ id: `p${index}`, variantCount }));

/** The staff read's paging over one sorted list: each page is cut by the budget, the next offset follows it. */
const pageThrough = (rows: readonly Row[], limit: number, budget?: number) => {
  const pages: string[][] = [];
  let offset = 0;
  while (offset < rows.length) {
    const window = rows.slice(offset, offset + limit);
    const count = rowsWithinVariantBudget(window, limit, budget);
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

it('walks a catalogue of the AKROS size in about ten pages', () => {
  // 1,108 products with 18,974 offers, in groups of up to 386.
  const counts = Array.from({ length: 1108 }, (_, index) => {
    if (index % 100 === 0) {
      return 386;
    }
    return index % 10 === 1 ? 100 : 4;
  });
  const total = counts.reduce((sum, count) => sum + count, 0);
  expect(total).toBeGreaterThan(18_974);
  const rows = rowsOf(counts);
  const pages = pageThrough(rows, 250, WALK_VARIANT_BUDGET);
  expect(pages.flat()).toEqual(rows.map((row) => row.id));
  expect(pages.length).toBeLessThanOrEqual(12);
  expect(pageThrough(rows, 250).length).toBeGreaterThan(80);
});

it('ends a walk page of long texts below the 4 MiB the edge reads', () => {
  expect(WALK_PAGE_BYTES).toBeLessThan(4 * 1024 * 1024);
  // 300 kB is one product of 50 variants with the longest Czech description and attributes a variant may have.
  const sizes = Array.from({ length: 40 }, () => 300_000);
  const pages: number[] = [];
  for (let listed = 0; listed < sizes.length; listed += pages.at(-1) ?? 0) {
    pages.push(countWithinBytes(sizes.slice(listed), WALK_PAGE_BYTES));
  }
  expect(pages).toEqual([10, 10, 10, 10]);
  // A product larger than the whole page still goes alone.
  expect(countWithinBytes([WALK_PAGE_BYTES + 1, 1], WALK_PAGE_BYTES)).toBe(1);
  expect(countWithinBytes([], WALK_PAGE_BYTES)).toBe(0);
});

const scope = {
  legalEntityId: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
};
/** The statements a read sends to a company without any rows. */
const statementsOf = <A, E>(read: (db: Effect.Success<ReturnType<typeof makeTestDatabase>>) => Effect.Effect<A, E>) =>
  Effect.gen(function* readStatements() {
    const statements: string[] = [];
    const db = yield* makeTestDatabase((text) =>
      Effect.sync(() => {
        statements.push(text);
        return [];
      }),
    );
    yield* read(db).pipe(Effect.exit);
    return statements;
  });
const occurrences = (text: string | undefined, part: string) => (text ?? '').split(part).length - 1;

it.live('hydrates variants in the first statement for a single full product', () =>
  Effect.gen(function* singleProduct() {
    const one = yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)({ productIds: ['p1'] });
    for (const catalog of [{ pageSize: 1 }, one]) {
      const statements = yield* statementsOf((db) => storefrontProducts(db, scope, { query: catalog }));
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain("'document', v.document");
      expect(statements[0]).toContain('null::int as "variant_count"');
    }
    const view = yield* Schema.decodeEffect(RecordsViewSchema)({ productId: 'p1' });
    const staff = yield* statementsOf((db) => staffProducts(db, scope, view, false));
    expect(staff).toHaveLength(1);
    expect(staff[0]).toContain("'document', v.document");
  }),
);

it.live('filters a listing once for its count and page, and opens only the documents of the page', () =>
  Effect.gen(function* listingStatement() {
    const query = yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)({
      categorySlug: 'srouby',
      fields: 'card',
      page: 3,
      q: 'sroub',
      storefrontAppId: 'akros-storefront',
    });
    const statements = yield* statementsOf((db) => storefrontProducts(db, scope, { query }));
    expect(statements).toHaveLength(1);
    const [text = ''] = statements;
    expect(occurrences(text, 'mainSourceProductsOnly')).toBe(1);
    expect(occurrences(text, '"category_path_ids" @>')).toBe(1);
    // The rows an offset skips are matched and ordered, never hydrated: every aggregate stands before the page's FROM.
    yield* Effect.promise(() => loadModule());
    expect(parseSync(text).stmts).toHaveLength(1);
    const matching = text.slice(text.indexOf('with "matching"'));
    expect(matching).toContain('offset');
    expect(matching).not.toContain('json_agg');
    // Histories no shopper sees stay in PostgreSQL.
    expect(text).toContain("'{contentHistory,photoLibrary}'");
  }),
);

it.live('resolves the active category of a content read once per relation, by its indexed Czech slug first', () =>
  Effect.gen(function* contentStatement() {
    const [text = '', ...rest] = yield* statementsOf((db) =>
      categoryTree(db, scope, { activeSlug: 'srouby', contentOnly: true, storefront: true }),
    );
    expect(rest).toEqual([]);
    yield* Effect.promise(() => loadModule());
    expect(parseSync(text).stmts).toHaveLength(1);
    // Once for the category's branch and once for the shown content, not once per shown column.
    expect(occurrences(text, '"former_slugs") = \'object\'')).toBe(2);
    expect(text.indexOf('"slug" =')).toBeLessThan(text.indexOf('jsonb_each'));
  }),
);
