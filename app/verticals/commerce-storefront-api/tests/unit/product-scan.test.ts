import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import { Duration, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { PRODUCT_SCAN_PAGE_BUDGET } from '../../api/ingress/channel-routes.ts';
import { PRODUCT_SCAN_PAGE_SIZE, ProductScanMarketChanged, scanProducts } from '../../api/ingress/product-scan.ts';

/** One candidate of a catalogue, in id order: `true` is disclosable. */
type Catalogue = readonly boolean[];

const productId = (index: number) =>
  CustomerProductIdSchema.make(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
const summary = (index: number) => ({
  locale: 'en',
  productId: productId(index),
  translationStatus: 'MISSING_TRANSLATION' as const,
});

/** Catalog and Assortment over `catalogue`; `pageSize` below the maximum is Catalog ending its pages early. */
const owners = (catalogue: Catalogue, pageSize = PRODUCT_SCAN_PAGE_SIZE) => {
  const calls: (CustomerProductId | undefined)[] = [];
  const read = (after: CustomerProductId | undefined) =>
    Effect.sync(() => {
      calls.push(after);
      const start = after === undefined ? 0 : Number(after.slice(-12)) + 1;
      const examined = catalogue.slice(start, start + pageSize).map((disclosable, offset) => ({
        disclosable,
        index: start + offset,
      }));
      const last = start + examined.length - 1;
      return {
        items: examined.flatMap(({ disclosable, index }) => (disclosable ? [summary(index)] : [])),
        marketId: 'market',
        next: last < catalogue.length - 1 ? productId(last) : undefined,
      };
    });
  return { calls, read };
};

interface Page {
  readonly cursor: boolean;
  readonly listed: number;
}

/** The test clock stays at zero, so no traversal runs out of time. */
const finishBy = 1;

/** Every page of one traversal: how much each lists and whether it continues. */
const walk = Effect.fn(function* walk(catalogue: Catalogue, limit: number, pageSize?: number) {
  const { read } = owners(catalogue, pageSize);
  const pages: Page[] = [];
  const seen: number[] = [];
  let start: { readonly after: CustomerProductId; readonly marketId: string } | undefined;
  do {
    const { items, marketId, next } = yield* scanProducts({ finishBy, limit, read }, start);
    pages.push({ cursor: next !== undefined, listed: items.length });
    seen.push(...items.map((item) => Number(item.productId.slice(-12))));
    start = next === undefined ? undefined : { after: next, marketId };
  } while (start !== undefined && pages.length < 100);
  return { pages, seen };
});

const hidden = (count: number): Catalogue => Array.from({ length: count }, () => false);
const shown = (count: number): Catalogue => Array.from({ length: count }, () => true);
/** Hidden Products before, between and after the disclosable ones, 179 candidates: within one request's budget. */
const interleaved: Catalogue = [...[3, 0, 60, 1, 70].flatMap((gap) => [...hidden(gap), ...shown(1)]), ...hidden(40)];
const visibleOnly = interleaved.filter(Boolean);

describe('Product list scan', () => {
  it.effect('answers pages that depend only on the disclosable Products', () =>
    Effect.gen(function* sameAsWithoutHidden() {
      for (const limit of [1, 2, 3, 5, 6, 50]) {
        const mixed = yield* walk(interleaved, limit);
        const clean = yield* walk(visibleOnly, limit);
        expect(mixed.pages).toStrictEqual(clean.pages);
        expect(mixed.seen).toStrictEqual(interleaved.flatMap((disclosable, index) => (disclosable ? [index] : [])));
        expect(mixed.pages.every(({ listed }) => listed > 0)).toBe(true);
        expect(mixed.pages.at(-1)?.cursor).toBe(false);
      }
    }),
  );

  it.effect('needs no short page for a catalogue without hidden Products at any limit', () =>
    Effect.gen(function* fullPages() {
      const { pages } = yield* walk(shown(120), 50);
      expect(pages).toStrictEqual([
        { cursor: true, listed: 50 },
        { cursor: true, listed: 50 },
        { cursor: false, listed: 20 },
      ]);
    }),
  );

  it.effect('goes on where Catalog ended a page early', () =>
    Effect.gen(function* earlyPages() {
      const catalogue = [...hidden(2), ...shown(1), ...hidden(2), ...shown(2), ...hidden(1)];
      const early = yield* walk(catalogue, 2, 3);
      expect(early).toStrictEqual(yield* walk(catalogue, 2));
      expect(early.pages).toStrictEqual([
        { cursor: true, listed: 2 },
        { cursor: false, listed: 1 },
      ]);
    }),
  );

  const budget = PRODUCT_SCAN_PAGE_BUDGET * PRODUCT_SCAN_PAGE_SIZE;

  it.effect('reads Catalog at most the budget and then continues after the last candidate examined', () =>
    Effect.gen(function* spentBudget() {
      const catalogue = [...hidden(budget + 5), ...shown(1)];
      const { calls, read } = owners(catalogue);
      const first = yield* scanProducts({ finishBy, limit: 1, read });
      expect(calls).toHaveLength(PRODUCT_SCAN_PAGE_BUDGET);
      expect(first).toStrictEqual({ items: [], marketId: 'market', next: productId(budget - 1) });
      expect((yield* walk(catalogue, 1)).pages).toStrictEqual([
        { cursor: true, listed: 0 },
        { cursor: false, listed: 1 },
      ]);
    }),
  );

  it.effect('may state a position behind which nothing is disclosable only when the budget is spent', () =>
    Effect.gen(function* trailingHidden() {
      expect((yield* walk([...shown(1), ...hidden(budget - 1)], 1)).pages).toStrictEqual([
        { cursor: false, listed: 1 },
      ]);
      expect((yield* walk([...shown(1), ...hidden(budget)], 1)).pages).toStrictEqual([
        { cursor: true, listed: 1 },
        { cursor: false, listed: 0 },
      ]);
    }),
  );

  it.effect('starts a further candidate page only when one like the last would finish in time', () =>
    Effect.gen(function* spentTime() {
      const { calls, read } = owners([...hidden(3 * PRODUCT_SCAN_PAGE_SIZE), ...shown(1)]);
      const slow = (after: CustomerProductId | undefined) =>
        read(after).pipe(Effect.tap(() => TestClock.adjust(Duration.millis(600))));
      // The second page ends at 1200; a third like it would end at 1800.
      const first = yield* scanProducts({ finishBy: 1500, limit: 1, read: slow });
      expect(calls).toHaveLength(2);
      expect(first).toStrictEqual({ items: [], marketId: 'market', next: productId(2 * PRODUCT_SCAN_PAGE_SIZE - 1) });
      // A request with no time left still reads one page, so a traversal moves on.
      yield* scanProducts({ finishBy: 0, limit: 1, read: slow });
      expect(calls).toHaveLength(3);
    }),
  );

  it.effect('refuses a Market that changes within a traversal', () =>
    Effect.gen(function* changedMarket() {
      const { read } = owners(shown(2));
      const refused = yield* scanProducts(
        { finishBy, limit: 1, read },
        { after: productId(0), marketId: 'other' },
      ).pipe(Effect.flip);
      expect(Schema.is(ProductScanMarketChanged)(refused)).toBe(true);
    }),
  );
});
