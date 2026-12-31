import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { GuestFenceProductIdsSchema } from '@app/catalog-selection-contracts/guest-search-fence';
import {
  CATALOG_GUEST_SEARCH_FENCE_FUNCTION,
  decodeGuestSearchFenceRow,
  guestSearchFenceVerdict,
} from '@app/catalog-selection-contracts/guest-search-fence';
import { sql } from 'drizzle-orm';
import { Effect, Option } from 'effect';

import { assortmentProductClassificationV1SourceForScope } from './assortment-product-classification-v1.ts';
import { DiscoveryClassificationUnavailable } from './catalog-search-classifications.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';

const invalidSnapshot = (cause?: unknown) =>
  new DiscoveryClassificationUnavailable(
    cause === undefined ? { reason: 'INVALID_SNAPSHOT' } : { cause, reason: 'INVALID_SNAPSHOT' },
  );

/**
 * The Guest classification fence and the verdict on the presented Catalog search basis, observed in ONE
 * nonlocking statement of the verified Tenant through the owner-published `catalog.guest_search_fence_v2` function:
 * the classification fence row, the source basis, the inventory epoch, the next effective edge at the statement
 * clock and, when Products are named, the unapplied impact suffix. It takes no row lock and writes nothing, so a
 * live Guest never waits for or blocks a Catalog writer. Search's storefront fence statement calls the same
 * function and decides with the same `guestSearchFenceVerdict`. A missing fence or basis row is unavailable.
 */
export const observeGuestClassificationFence = Effect.fn('Catalog.observeGuestClassificationFence')(
  function* observeGuestClassificationFence(
    executor: CatalogSearchBasisExecutor,
    expectedBasis: CatalogSearchBasis,
    productIds?: typeof GuestFenceProductIdsSchema.Type,
  ) {
    const rows = yield* executor
      .select({
        fence: sql<unknown>`${sql.raw(CATALOG_GUEST_SEARCH_FENCE_FUNCTION)}(${expectedBasis.sourceEpoch}::bigint, ${
          productIds === undefined ? sql`null` : sql`${sql.param(productIds)}`
        }::uuid[])`,
      })
      .from(sql`(select 1) as fence_instant`)
      .pipe(Effect.mapError(invalidSnapshot));
    const [row] = rows;
    if (row === undefined || rows.length !== 1 || executor.scope.tenantId !== expectedBasis.tenantId) {
      return yield* invalidSnapshot();
    }
    const now = yield* trustedNow.pipe(Effect.mapError(invalidSnapshot));
    const verdict = decodeGuestSearchFenceRow(row.fence).pipe(
      Option.flatMap((fence) => guestSearchFenceVerdict(fence, expectedBasis, now)),
    );
    if (Option.isNone(verdict)) {
      return yield* invalidSnapshot();
    }
    const { catchUp, classificationBasis, searchBasis } = verdict.value;
    return catchUp === undefined
      ? ({ classificationBasis, searchBasis } as const)
      : ({ catchUp, classificationBasis, searchBasis } as const);
  },
);

export const guestProductClassificationForScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  Effect.succeed({
    fence: (expectedBasis: CatalogSearchBasis, productIds?: typeof GuestFenceProductIdsSchema.Type) =>
      observeGuestClassificationFence(transaction, expectedBasis, productIds),
    product: assortmentProductClassificationV1SourceForScope(transaction, scope, true),
  });

export type GuestProductClassificationBinding = Effect.Success<ReturnType<typeof guestProductClassificationForScope>>;
