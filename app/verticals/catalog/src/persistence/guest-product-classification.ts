import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { sameCatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import { GuestFenceProductIdsSchema } from '@app/catalog-selection-contracts/guest-product-classification';

import {
  attributeValueSets,
  productBrandAssignments,
  productCategories,
  productCategoryAssignments,
  productInventoryEpochs,
  searchSourceImpacts,
} from '../database/schema.ts';
import { assortmentProductClassificationV1SourceForScope } from './assortment-product-classification-v1.ts';
import {
  DiscoveryClassificationUnavailable,
  decodeDiscoveryClassificationBasis,
  observedClassificationFence,
} from './catalog-search-classifications.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';
import { catalogSearchBasisColumns, decodeCatalogSearchBasisRow } from './catalog-search-currentness.ts';

const PendingImpactsRowSchema = Schema.Struct({
  oldestImpactAt: Schema.Int,
  productIds: GuestFenceProductIdsSchema,
});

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
  function* observeGuestClassificationFence(
    executor: CatalogSearchBasisExecutor,
    expectedBasis: CatalogSearchBasis,
    productIds?: typeof GuestFenceProductIdsSchema.Type,
  ) {
    const { tenantId } = executor.scope;
    const now = yield* DateTime.now;
    // Product inserts and lifecycle transitions advance inventory and also name the Product in this ledger. A
    // shared marker names the Category, Brand or Attribute Definition it changed (or the classification counters,
    // which move only beside such a change); the presented Products under any of them are dropped as well. An
    // unkeyed shared marker and an incomplete (including oversized) suffix cannot prove unaffected membership.
    // The oldest recorded impact of the suffix dates the change Search has not applied yet.
    const impacts =
      productIds === undefined
        ? sql`null`
        : sql`
      (with recursive i as (
          select epoch, product_id, shared_kind, shared_id, recorded_at from ${searchSourceImpacts}
          where tenant_id = ${tenantId}::uuid and epoch > ${expectedBasis.sourceEpoch}::bigint
          order by epoch, impact_seq limit 1001
        ), subtree(category_id) as (
          select shared_id from i where shared_kind = 'CATEGORY'
          union
          select c.category_id from ${productCategories} c
          join subtree on c.tenant_id = ${tenantId}::uuid and c.parent_category_id = subtree.category_id
        ), presented(product_id) as (
          select distinct unnest(${sql.param(productIds)}::uuid[])
        )
      select case when count(*) <= 1000 and count(distinct i.epoch) = basis.epoch - ${expectedBasis.sourceEpoch}::bigint
          and bool_and(i.product_id is not null or i.shared_kind is not null)
        then jsonb_build_object(
          'oldestImpactAt', floor(extract(epoch from min(i.recorded_at)) * 1000)::bigint,
          'productIds', (select coalesce(jsonb_agg(p.product_id), '[]'::jsonb) from presented p
            where exists (select 1 from i where i.product_id = p.product_id)
              or exists (select 1 from ${productCategoryAssignments} a
                where a.tenant_id = ${tenantId}::uuid and a.product_id = p.product_id
                  and a.category_id in (select category_id from subtree))
              or exists (select 1 from ${productBrandAssignments} b
                where b.tenant_id = ${tenantId}::uuid and b.product_id = p.product_id
                  and b.brand_id in (select shared_id from i where shared_kind = 'BRAND'))
              or exists (select 1 from ${attributeValueSets} v
                where v.tenant_id = ${tenantId}::uuid and v.product_id = p.product_id
                  and v.attribute_definition_id in (select shared_id from i where shared_kind = 'ATTRIBUTE')))) end
        from i)
    `;
    const rows = yield* executor
      .select({
        ...catalogSearchBasisColumns(tenantId, sql`clock_timestamp()`),
        fence: observedClassificationFence(tenantId),
        impacts: sql<unknown>`${impacts}`,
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
    if (
      searchBasis === 'STALE' &&
      owner.incarnation === expectedBasis.incarnation &&
      BigInt(owner.inventoryEpoch) >= BigInt(expectedBasis.inventoryEpoch) &&
      owner.nextBoundary === expectedBasis.nextBoundary &&
      (expectedBasis.nextBoundary === undefined ||
        DateTime.formatIso(now).replace('Z', '000Z') < expectedBasis.nextBoundary) &&
      row.impacts !== null
    ) {
      const catchUp = yield* Schema.decodeUnknownEffect(PendingImpactsRowSchema)(row.impacts).pipe(
        Effect.mapError(invalidSnapshot),
      );
      return {
        catchUp: { oldestImpactAt: DateTime.makeUnsafe(catchUp.oldestImpactAt), productIds: catchUp.productIds },
        classificationBasis,
        searchBasis,
      } as const;
    }
    return { classificationBasis, searchBasis } as const;
  },
);

export const guestProductClassificationForScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  Effect.succeed({
    fence: (expectedBasis: CatalogSearchBasis, productIds?: typeof GuestFenceProductIdsSchema.Type) =>
      observeGuestClassificationFence(transaction, expectedBasis, productIds),
    product: assortmentProductClassificationV1SourceForScope(transaction, scope, true),
  });

export type GuestProductClassificationBinding = Effect.Success<ReturnType<typeof guestProductClassificationForScope>>;
