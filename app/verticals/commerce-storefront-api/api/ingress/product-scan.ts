/**
 * Fills one Product list page from pages of Catalog candidates. Assortment names the disclosable candidates of a page,
 * and Catalog summarizes only those, as far as the page still needs them. The candidate pages have a fixed size, so the
 * answer depends on the disclosable Products and not on how many others lie between them. A page is complete or there
 * is none: a scan whose budget ends (the page budget, or the time by which it has to finish) before the page is full
 * or the end of the candidates is proven fails whole, with no Product and no position, so no short page, count or
 * bound of the candidates left out is ever disclosed.
 */
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import { Array as EffectArray, Clock, Effect, Schema } from 'effect';

import { PRODUCT_SCAN_PAGE_BUDGET, PRODUCT_SUMMARY_BATCH_SIZE, PRODUCT_SUMMARY_STEP } from './channel-routes.ts';
import { ProductScanIncomplete } from './product-scan-incomplete.ts';

/** The summary calls of one request that run at a time. They are independent reads. */
const SUMMARY_CONCURRENCY = 2;

/** The owner answers one traversal is filled from. */
interface ProductScanSource<Failure, Requirements> {
  /** One page of candidate Products after a position, in Catalog's order, and Catalog's position while more remain. */
  readonly candidates: (after: CustomerProductId | undefined) => Effect.Effect<
    {
      readonly next: CustomerProductId | undefined;
      readonly productIds: readonly CustomerProductId[];
    },
    Failure,
    Requirements
  >;
  /** Which candidates may be disclosed, and the Market that was decided. Asked about an empty page too. */
  readonly decide: (
    productIds: readonly CustomerProductId[],
  ) => Effect.Effect<
    { readonly disclosableProductIds: readonly string[]; readonly marketId: string },
    Failure,
    Requirements
  >;
  /**
   * The Products Catalog lists among those asked about, in their order. `examinedThrough` is the last one Catalog
   * examined: it may end its answer before the last one asked about.
   */
  readonly summarize: (
    productIds: EffectArray.NonEmptyReadonlyArray<CustomerProductId>,
  ) => Effect.Effect<
    { readonly examinedThrough: CustomerProductId; readonly items: readonly CustomerProductSummary[] },
    Failure,
    Requirements
  >;
}

/** A complete page, the Market it was decided for and where it continues: after a listed Product, or nowhere. */
interface ScannedProducts {
  readonly items: readonly CustomerProductSummary[];
  readonly marketId: string;
  readonly next: CustomerProductId | undefined;
}

/** Where a traversal continues, and the Market it was decided for. */
interface ScanStart {
  readonly after: CustomerProductId;
  readonly marketId: string;
}

/** The candidate pages of one traversal must be decided for one Market. */
export class ProductScanMarketChanged extends Schema.TaggedError<ProductScanMarketChanged>()(
  'ProductScanMarketChanged',
  {},
) {}

interface Scan<Failure, Requirements> {
  /**
   * A further candidate page starts only when one lasting as long as the last would end by this instant. The first page
   * always starts, so a traversal moves on.
   */
  readonly finishBy: number;
  readonly limit: number;
  readonly source: ProductScanSource<Failure, Requirements>;
}

interface Summaries {
  /** Set when Catalog ended an answer early: the last Product it examined, behind which nothing was summarized. */
  readonly endedAt: CustomerProductId | null;
  readonly items: readonly CustomerProductSummary[];
}

/**
 * Summaries of the disclosable Products of one candidate page, in their order, until `wanted` are listed or none is
 * left. Whole steps are asked for, so a candidate page costs no more calls than its size has steps.
 */
const summarizeUntil = <Failure, Requirements>(
  summarize: ProductScanSource<Failure, Requirements>['summarize'],
  disclosable: readonly CustomerProductId[],
  wanted: number,
  listed: readonly CustomerProductSummary[],
): Effect.Effect<Summaries, Failure, Requirements> => {
  if (listed.length >= wanted || disclosable.length === 0) {
    return Effect.succeed({ endedAt: null, items: listed });
  }
  const steps = Math.ceil((wanted - listed.length) / PRODUCT_SUMMARY_STEP);
  const asked = disclosable.slice(0, steps * PRODUCT_SUMMARY_STEP);
  return Effect.forEach(
    EffectArray.chunksOf(asked, PRODUCT_SUMMARY_BATCH_SIZE),
    (batch) => summarize(batch).pipe(Effect.map((answer) => ({ answer, batch }))),
    { concurrency: SUMMARY_CONCURRENCY },
  ).pipe(
    Effect.flatMap((answers) => {
      const items = [...listed];
      for (const { answer, batch } of answers) {
        // Only a Product that was asked about, so a disclosable one, can be listed.
        const requested = new Set<string>(batch);
        items.push(...answer.items.filter(({ productId }) => requested.has(productId)));
        // Later batches are dropped: a page lists no Product behind one it did not examine.
        if (answer.examinedThrough !== batch.at(-1)) {
          return Effect.succeed({ endedAt: answer.examinedThrough, items });
        }
      }
      return summarizeUntil(summarize, disclosable.slice(asked.length), wanted, items);
    }),
  );
};

/** One candidate page: its Market, what it lists of the `wanted` Products and where the next one starts. */
const scanPage = Effect.fnUntraced(function* scanPage<Failure, Requirements>(
  source: ProductScanSource<Failure, Requirements>,
  after: CustomerProductId | undefined,
  marketId: string | undefined,
  wanted: number,
) {
  const page = yield* source.candidates(after);
  const decided = yield* source.decide(page.productIds);
  if (marketId !== undefined && marketId !== decided.marketId) {
    return yield* new ProductScanMarketChanged();
  }
  const disclosable = new Set(decided.disclosableProductIds);
  const { endedAt, items } = yield* summarizeUntil(
    source.summarize,
    page.productIds.filter((productId) => disclosable.has(productId)),
    wanted,
    [],
  );
  return { items, marketId: decided.marketId, next: endedAt ?? page.next };
});

const scanFrom = <Failure, Requirements>(
  scan: Scan<Failure, Requirements>,
  state: {
    readonly after: CustomerProductId | undefined;
    readonly found: readonly CustomerProductSummary[];
    readonly marketId: string | undefined;
    readonly pagesLeft: number;
  },
): Effect.Effect<ScannedProducts, Failure | ProductScanIncomplete | ProductScanMarketChanged, Requirements> =>
  Effect.all(
    [
      Clock.currentTimeMillis,
      // One Product beyond the limit proves a next page.
      scanPage(scan.source, state.after, state.marketId, scan.limit + 1 - state.found.length),
      Clock.currentTimeMillis,
    ],
    { concurrency: 1 },
  ).pipe(
    Effect.flatMap(([started, { items, marketId, next }, now]) => {
      const found = [...state.found, ...items];
      // A further listed Product is known: the page is full and the next one starts after its last item.
      if (found.length > scan.limit) {
        const listed = found.slice(0, scan.limit);
        return Effect.succeed({ items: listed, marketId, next: listed.at(-1)?.productId });
      }
      // Catalog has no more candidates: the page holds every Product left, and no position follows.
      if (next === undefined) {
        return Effect.succeed({ items: found, marketId, next });
      }
      // The budget is spent with candidates left: nothing is answered that would bound how many were left out.
      return state.pagesLeft === 1 || now + (now - started) > scan.finishBy
        ? Effect.fail(new ProductScanIncomplete())
        : scanFrom(scan, { after: next, found, marketId, pagesLeft: state.pagesLeft - 1 });
    }),
  );

/**
 * At most `limit` disclosable Products after `start`, and the position of a next page. A position is stated only when
 * a further disclosable Product was found. A page that is not full is the last one, which the end of Catalog's candidates
 * proves; when the budget ends first, the scan fails with `ProductScanIncomplete`.
 */
export const scanProducts = <Failure, Requirements>(scan: Scan<Failure, Requirements>, start?: ScanStart) =>
  scanFrom(scan, {
    after: start?.after,
    found: [],
    marketId: start?.marketId,
    pagesLeft: PRODUCT_SCAN_PAGE_BUDGET,
  });
