/**
 * Fills one Product list page from Catalog pages of candidates. The candidate pages have a fixed size, so the answer
 * depends on the disclosable Products and not on how many others lie between them, until the scan budget ends: the
 * page budget, or the time by which the scan has to finish.
 */
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import { STOREFRONT_PRODUCT_PAGE_DEFAULT } from '@app/commerce-storefront-api-contracts/products';
import { Clock, Effect, Schema } from 'effect';

import { PRODUCT_SCAN_PAGE_BUDGET } from './channel-routes.ts';

/**
 * The candidates of one Catalog page, whatever `limit` the storefront stated. One page fills a default page and finds the
 * Product behind it; Catalog assesses every candidate, so a larger page would spend more of the deadline at once.
 */
export const PRODUCT_SCAN_PAGE_SIZE = STOREFRONT_PRODUCT_PAGE_DEFAULT + 1;

/** One Catalog page of candidates after a position, as far as it may be disclosed. */
export interface ScannedCandidates {
  /** The disclosable Products, in Catalog's order. */
  readonly items: readonly CustomerProductSummary[];
  /** The Market they were decided for. */
  readonly marketId: string;
  /** Catalog's position while candidates remain. Catalog may end a page early, so it says nothing about its size. */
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
  readonly read: (after: CustomerProductId | undefined) => Effect.Effect<ScannedCandidates, Failure, Requirements>;
}

const scanFrom = <Failure, Requirements>(
  scan: Scan<Failure, Requirements>,
  state: {
    readonly after: CustomerProductId | undefined;
    readonly found: readonly CustomerProductSummary[];
    readonly marketId: string | undefined;
    readonly pagesLeft: number;
  },
): Effect.Effect<ScannedCandidates, Failure | ProductScanMarketChanged, Requirements> =>
  Effect.all([Clock.currentTimeMillis, scan.read(state.after), Clock.currentTimeMillis], { concurrency: 1 }).pipe(
    Effect.flatMap(([started, { items, marketId, next }, now]) => {
      if (state.marketId !== undefined && state.marketId !== marketId) {
        return Effect.fail(new ProductScanMarketChanged());
      }
      const found = [...state.found, ...items];
      // A further disclosable Product is known: the page is full and the next one starts after its last item.
      if (found.length > scan.limit) {
        const listed = found.slice(0, scan.limit);
        return Effect.succeed({ items: listed, marketId, next: listed.at(-1)?.productId });
      }
      // Catalog has no more candidates, or the budget is spent and the position is the last candidate examined.
      return next === undefined || state.pagesLeft === 1 || now + (now - started) > scan.finishBy
        ? Effect.succeed({ items: found, marketId, next })
        : scanFrom(scan, { after: next, found, marketId, pagesLeft: state.pagesLeft - 1 });
    }),
  );

/**
 * At most `limit` disclosable Products after `start`, and the position of a next page. A position is stated when a
 * further disclosable Product was found, or when the budget ended while Catalog still had candidates.
 */
export const scanProducts = <Failure, Requirements>(scan: Scan<Failure, Requirements>, start?: ScanStart) =>
  scanFrom(scan, {
    after: start?.after,
    found: [],
    marketId: start?.marketId,
    pagesLeft: PRODUCT_SCAN_PAGE_BUDGET,
  });
