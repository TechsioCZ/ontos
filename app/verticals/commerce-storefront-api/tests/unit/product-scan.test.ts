import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import { Duration, Effect, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import {
  PRODUCT_SCAN_PAGE_BUDGET,
  PRODUCT_SCAN_PAGE_SIZE,
  PRODUCT_SUMMARY_BATCH_SIZE,
} from '../../api/ingress/channel-routes.ts';
import { ProductScanMarketChanged, scanProducts } from '../../api/ingress/product-scan.ts';

/** One candidate of a catalogue, in id order. A `NOT_READY` one is disclosable but Catalog lists no summary for it. */
const CandidateSchema = Schema.Literals(['HIDDEN', 'NOT_READY', 'SHOWN']);
type Candidate = typeof CandidateSchema.Type;
type Catalogue = readonly Candidate[];

const productId = (index: number) =>
  CustomerProductIdSchema.make(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
const indexOf = (id: CustomerProductId) => Number(id.slice(-12));
const summary = (id: CustomerProductId): CustomerProductSummary => ({
  locale: 'en',
  productId: id,
  translationStatus: 'MISSING_TRANSLATION',
});

interface Options {
  /** The most Products one summary request examines; fewer than asked is Catalog ending its answer early. */
  readonly examines?: number;
  /** How long each candidate page takes. */
  readonly pageMillis?: number;
}

/** Catalog and Assortment over `catalogue`, recording what each was asked. */
const owners = (catalogue: Catalogue, { examines = PRODUCT_SUMMARY_BATCH_SIZE, pageMillis = 0 }: Options = {}) => {
  const pages: (CustomerProductId | undefined)[] = [];
  const decided: number[][] = [];
  const summarized: number[][] = [];
  return {
    decided,
    pages,
    source: {
      candidates: (after: CustomerProductId | undefined) =>
        TestClock.adjust(Duration.millis(pageMillis)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              pages.push(after);
              const start = after === undefined ? 0 : indexOf(after) + 1;
              const productIds = catalogue
                .slice(start, start + PRODUCT_SCAN_PAGE_SIZE)
                .map((_, offset) => productId(start + offset));
              const last = start + productIds.length - 1;
              return { next: last < catalogue.length - 1 ? productId(last) : undefined, productIds };
            }),
          ),
        ),
      decide: (productIds: readonly CustomerProductId[]) =>
        Effect.sync(() => {
          decided.push(productIds.map(indexOf));
          return {
            disclosableProductIds: productIds.filter((id) => catalogue[indexOf(id)] !== 'HIDDEN'),
            marketId: 'market',
          };
        }),
      summarize: (productIds: readonly CustomerProductId[]) =>
        Effect.sync(() => {
          summarized.push(productIds.map(indexOf));
          const examined = productIds.slice(0, examines);
          return {
            examinedThrough: examined.at(-1) ?? productId(0),
            items: examined.filter((id) => catalogue[indexOf(id)] === 'SHOWN').map(summary),
          };
        }),
    },
    summarized,
  };
};

interface Page {
  readonly cursor: boolean;
  readonly listed: number;
}

/** The test clock stays at zero, so no traversal runs out of time. */
const finishBy = 1;

/** Every page of one traversal: how much each lists and whether it continues. */
const walk = Effect.fn(function* walk(catalogue: Catalogue, limit: number, options?: Options) {
  const { source } = owners(catalogue, options);
  const pages: Page[] = [];
  const seen: number[] = [];
  let start: { readonly after: CustomerProductId; readonly marketId: string } | undefined;
  do {
    const { items, marketId, next } = yield* scanProducts({ finishBy, limit, source }, start);
    pages.push({ cursor: next !== undefined, listed: items.length });
    seen.push(...items.map((item) => indexOf(item.productId)));
    start = next === undefined ? undefined : { after: next, marketId };
  } while (start !== undefined && pages.length < 100);
  return { pages, seen };
});

const many = (candidate: Candidate, count: number): Catalogue => Array.from({ length: count }, () => candidate);
const hidden = (count: number) => many('HIDDEN', count);
const shown = (count: number) => many('SHOWN', count);
const shownIndexes = (catalogue: Catalogue) =>
  catalogue.flatMap((candidate, index) => (candidate === 'SHOWN' ? [index] : []));
/** Hidden Products before, between and after the listed ones, 179 candidates: within one request's budget. */
const interleaved: Catalogue = [...[3, 0, 60, 1, 70].flatMap((gap) => [...hidden(gap), ...shown(1)]), ...hidden(40)];
const visibleOnly = interleaved.filter((candidate) => candidate === 'SHOWN');

describe('Product list scan', () => {
  it.effect('answers pages that depend only on the disclosable Products', () =>
    Effect.gen(function* sameAsWithoutHidden() {
      for (const limit of [1, 2, 3, 5, 6, 50]) {
        const mixed = yield* walk(interleaved, limit);
        const clean = yield* walk(visibleOnly, limit);
        expect(mixed.pages).toStrictEqual(clean.pages);
        expect(mixed.seen).toStrictEqual(shownIndexes(interleaved));
        expect(mixed.pages.every(({ listed }) => listed > 0)).toBe(true);
        expect(mixed.pages.at(-1)?.cursor).toBe(false);
      }
    }),
  );

  it.effect('needs no short page for a catalogue without hidden Products at any limit', () =>
    Effect.gen(function* fullPages() {
      const { pages, seen } = yield* walk(shown(120), 50);
      expect(pages).toStrictEqual([
        { cursor: true, listed: 50 },
        { cursor: true, listed: 50 },
        { cursor: false, listed: 20 },
      ]);
      expect(seen).toStrictEqual(shownIndexes(shown(120)));
    }),
  );

  it.effect('asks Catalog to summarize only disclosable Products, as far as the page needs, in bounded batches', () =>
    Effect.gen(function* onlyWhatThePageNeeds() {
      const catalogue = [...hidden(3), ...shown(2 * PRODUCT_SCAN_PAGE_SIZE)];
      const { decided, source, summarized } = owners(catalogue);
      const page = yield* scanProducts({ finishBy, limit: 24, source });
      expect(page.items.map((item) => indexOf(item.productId))).toStrictEqual(shownIndexes(catalogue).slice(0, 24));
      expect(page.next).toBe(productId(26));
      // One candidate page decided, and 25 summaries: the 24 listed and the one that proves a next page.
      expect(decided).toHaveLength(1);
      expect(summarized.flat()).toStrictEqual(shownIndexes(catalogue).slice(0, 25));
      // They fit one call.
      expect(summarized).toHaveLength(1);
    }),
  );

  it.effect('splits the summaries of a long page into calls no larger than one batch', () =>
    Effect.gen(function* longPage() {
      const { source, summarized } = owners(shown(PRODUCT_SCAN_PAGE_SIZE));
      yield* scanProducts({ finishBy, limit: 50, source });
      expect(summarized.map((batch) => batch.length)).toStrictEqual([
        PRODUCT_SUMMARY_BATCH_SIZE,
        PRODUCT_SCAN_PAGE_SIZE - PRODUCT_SUMMARY_BATCH_SIZE,
      ]);
    }),
  );

  it.effect('asks about further disclosable Products for those Catalog does not list', () =>
    Effect.gen(function* notReady() {
      const catalogue = [...many('NOT_READY', 12), ...shown(3)];
      const { source, summarized } = owners(catalogue);
      const page = yield* scanProducts({ finishBy, limit: 1, source });
      expect(page.items.map((item) => indexOf(item.productId))).toStrictEqual([12]);
      expect(page.next).toBe(productId(12));
      expect(summarized.flat()).toStrictEqual([...catalogue.keys()]);
    }),
  );

  it.effect('asks Assortment even about a candidate page without Products', () =>
    Effect.gen(function* emptyCatalog() {
      const { decided, source, summarized } = owners([]);
      const page = yield* scanProducts({ finishBy, limit: 1, source });
      expect(page.items).toStrictEqual([]);
      expect(page.next).toBeUndefined();
      expect(decided).toStrictEqual([[]]);
      expect(summarized).toStrictEqual([]);
    }),
  );

  it.effect('goes on where Catalog ended its summaries early', () =>
    Effect.gen(function* earlySummaries() {
      const catalogue = [...hidden(2), ...shown(1), ...hidden(2), ...shown(8), ...hidden(1)];
      const early = yield* walk(catalogue, 4, { examines: 2 });
      expect(early).toStrictEqual(yield* walk(catalogue, 4));
      expect(early.pages).toStrictEqual([
        { cursor: true, listed: 4 },
        { cursor: true, listed: 4 },
        { cursor: false, listed: 1 },
      ]);
    }),
  );

  it.effect('states the last examined Product when the budget ends on an answer Catalog ended early', () =>
    Effect.gen(function* spentOnEarlyAnswers() {
      const { source } = owners(shown(40), { examines: 1 });
      const page = yield* scanProducts({ finishBy, limit: 30, source });
      // Each candidate page lists the one Product its first answer examined.
      expect(page.items).toHaveLength(PRODUCT_SCAN_PAGE_BUDGET);
      expect(page.next).toBe(page.items.at(-1)?.productId);
    }),
  );

  const budget = PRODUCT_SCAN_PAGE_BUDGET * PRODUCT_SCAN_PAGE_SIZE;

  it.effect('reads Catalog at most the budget and then continues after the last candidate examined', () =>
    Effect.gen(function* spentBudget() {
      const catalogue = [...hidden(budget + 5), ...shown(1)];
      const { pages, source } = owners(catalogue);
      const first = yield* scanProducts({ finishBy, limit: 1, source });
      expect(pages).toHaveLength(PRODUCT_SCAN_PAGE_BUDGET);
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
      const { pages, source } = owners([...hidden(3 * PRODUCT_SCAN_PAGE_SIZE), ...shown(1)], { pageMillis: 600 });
      // The second page ends at 1200; a third like it would end at 1800.
      const first = yield* scanProducts({ finishBy: 1500, limit: 1, source });
      expect(pages).toHaveLength(2);
      expect(first).toStrictEqual({ items: [], marketId: 'market', next: productId(2 * PRODUCT_SCAN_PAGE_SIZE - 1) });
      // A request with no time left still reads one page, so a traversal moves on.
      yield* scanProducts({ finishBy: 0, limit: 1, source });
      expect(pages).toHaveLength(3);
    }),
  );

  it.effect('refuses a Market that changes within a traversal, before summarizing anything', () =>
    Effect.gen(function* changedMarket() {
      const { source, summarized } = owners(shown(2));
      const refused = yield* scanProducts(
        { finishBy, limit: 1, source },
        { after: productId(0), marketId: 'other' },
      ).pipe(Effect.flip);
      expect(Schema.is(ProductScanMarketChanged)(refused)).toBe(true);
      expect(summarized).toStrictEqual([]);
    }),
  );
});
