import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { eq, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { productInventoryEpochs } from '../database/schema.ts';
import { assortmentProductClassificationV1SourceForScope } from './assortment-product-classification-v1.ts';
import {
  DiscoveryClassificationUnavailable,
  decodeDiscoveryClassificationBasis,
  observedClassificationFence,
} from './catalog-search-classifications.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';
import { catalogSearchBasisColumns, decodeCatalogSearchBasisRow } from './catalog-search-currentness.ts';

const invalidSnapshot = (cause?: unknown) =>
  new DiscoveryClassificationUnavailable(
    cause === undefined ? { reason: 'INVALID_SNAPSHOT' } : { cause, reason: 'INVALID_SNAPSHOT' },
  );

/**
 * The Guest classification fence and the verdict on the presented Catalog search basis, observed in ONE
 * nonlocking statement of the verified Tenant: the classification fence row, the source basis, the inventory
 * epoch and the next effective edge at the statement clock. It takes no row lock and writes nothing, so a live
 * Guest never waits for or blocks a Catalog writer. A missing fence or basis row is unavailable, never zero.
 */
export const observeGuestClassificationFence = Effect.fn('Catalog.observeGuestClassificationFence')(
  function* observeGuestClassificationFence(executor: CatalogSearchBasisExecutor, expectedBasis: CatalogSearchBasis) {
    const { tenantId } = executor.scope;
    const rows = yield* executor
      .select({
        ...catalogSearchBasisColumns(tenantId, sql`clock_timestamp()`),
        fence: observedClassificationFence(tenantId),
      })
      .from(sql`"catalog"."search_source_basis"() as basis`)
      .leftJoin(productInventoryEpochs, eq(productInventoryEpochs.tenantId, tenantId))
      .pipe(Effect.mapError(invalidSnapshot));
    const [row] = rows;
    if (row === undefined || rows.length !== 1) {
      return yield* invalidSnapshot();
    }
    // Both values come from the one row above; decoding them is pure.
    const [classificationBasis, owner] = yield* Effect.all(
      [
        decodeDiscoveryClassificationBasis(row.fence === null ? [] : [row.fence]),
        decodeCatalogSearchBasisRow(row, { locale: expectedBasis.locale, tenantId: expectedBasis.tenantId }).pipe(
          Effect.mapError(invalidSnapshot),
        ),
      ],
      { concurrency: 1 },
    );
    const searchBasis: 'CURRENT' | 'STALE' = sameCatalogSearchBasis(owner, expectedBasis) ? 'CURRENT' : 'STALE';
    return { classificationBasis, searchBasis };
  },
);

export const guestProductClassificationForScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  Effect.succeed({
    fence: (expectedBasis: CatalogSearchBasis) => observeGuestClassificationFence(transaction, expectedBasis),
    product: assortmentProductClassificationV1SourceForScope(transaction, scope, true),
  });

export type GuestProductClassificationBinding = Effect.Success<ReturnType<typeof guestProductClassificationForScope>>;
