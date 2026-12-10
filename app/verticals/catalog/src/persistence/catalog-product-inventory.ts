import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { ReadHandlerUnavailable } from '@app/core-runtime';
import {
  CatalogProductInventoryEpochSchema,
  CatalogProductInventoryItemSchema,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { productInventoryEpochs, products } from '../database/schema.ts';

const SnapshotSchema = Schema.Struct({
  epoch: CatalogProductInventoryEpochSchema,
  items: Schema.Array(CatalogProductInventoryItemSchema).check(Schema.isMaxLength(101)),
});

export const catalogProductInventoryUnavailable = (cause?: unknown) => {
  const failure = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'Catalog Product identity inventory is unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { value: cause });
  }
  return failure;
};

/** One statement observes the tuple page and fence together, including an empty inventory. */
export const catalogProductInventoryForScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  Effect.succeed({
    snapshot: Effect.fn('CatalogProductInventory.snapshot')(function* snapshot(input: {
      readonly afterProductId: string | null;
      readonly limit: number;
    }) {
      const page = transaction
        .select({
          currentRevision: products.currentRevision,
          lifecycle: products.lifecycleState,
          productId: products.productId,
        })
        .from(products)
        .where(
          and(
            eq(products.tenantId, scope.tenantId),
            input.afterProductId === null ? undefined : gt(products.productId, input.afterProductId),
          ),
        )
        .orderBy(asc(products.productId))
        .limit(input.limit + 1)
        .as('inventory_page');
      const rows = yield* (
        transaction
          .select({
            currentRevision: page.currentRevision,
            epoch: sql<string>`coalesce(${productInventoryEpochs.epoch}, 0)::text`,
            lifecycle: page.lifecycle,
            productId: page.productId,
          })
          // Drizzle has no relation-free one-row anchor builder. VALUES preserves the epoch when
          // neither the tenant epoch nor the bounded Product page has a row; all data uses typed joins.
          .from(sql`(values (true)) as inventory_anchor(present)`)
          .leftJoin(productInventoryEpochs, eq(productInventoryEpochs.tenantId, scope.tenantId))
          .leftJoinLateral(page, sql`true`)
          .orderBy(asc(page.productId))
          .pipe(Effect.mapError(catalogProductInventoryUnavailable))
      );
      const [first] = rows;
      if (first === undefined) {
        return yield* catalogProductInventoryUnavailable();
      }
      return yield* Schema.decodeUnknownEffect(SnapshotSchema)({
        epoch: first.epoch,
        items: rows.flatMap((row) =>
          row.productId === null
            ? []
            : [
                {
                  currentRevision: row.currentRevision,
                  lifecycle: row.lifecycle,
                  productRef: {
                    moduleId: 'commerce.catalog',
                    resourceId: row.productId,
                    resourceType: 'commerce.catalog.product',
                    tenantId: scope.tenantId,
                  },
                },
              ],
        ),
      }).pipe(Effect.mapError(catalogProductInventoryUnavailable));
    }),
    tenantId: scope.tenantId,
  });

export type CatalogProductInventoryServices = Effect.Success<ReturnType<typeof catalogProductInventoryForScope>>;
