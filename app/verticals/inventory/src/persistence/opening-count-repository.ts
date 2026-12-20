import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, eq, or, sql } from 'drizzle-orm';
import { Effect } from 'effect';
import type { RecordOpeningCountPayload } from '../../shared/actions/record-opening-count.ts';
import { StockCorrectionUnavailable } from '../../shared/domain/stock-correction.ts';
import { inventoryStockCorrectionSourceEvidence as evidence } from './stock-correction-source-evidence-table.ts';
import { inventoryStockItems as items } from './stock-item-table.ts';
import { inventoryStockPositions as positions } from './stock-position-table.ts';

type Transaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new StockCorrectionUnavailable({
      code: 'stock_correction_unavailable',
      reason: 'Opening count fence unavailable',
      retryable: true,
    }),
    'cause',
    { value: cause },
  );

export const openingCountPersistenceForScope = (
  transaction: Transaction,
  scope: Pick<OperationalScope, 'tenantId'>,
) => ({
  hasEvidence: (payload: RecordOpeningCountPayload) =>
    transaction
      .select({ id: evidence.evidenceId })
      .from(evidence)
      .where(
        and(
          eq(evidence.tenantId, scope.tenantId),
          or(eq(evidence.positionId, payload.positionRef.resourceId), eq(evidence.evidenceId, payload.countId)),
        ),
      )
      .limit(1)
      .pipe(
        Effect.mapError(unavailable),
        Effect.map((rows) => rows.length > 0),
      ),
  // An absent count has no row to lock. Serialize even when a competing request names another Position.
  lockIdentity: (payload: RecordOpeningCountPayload) =>
    transaction
      .select({
        fence: sql`pg_advisory_xact_lock(hashtextextended('inventory:opening:' || ${scope.tenantId}::text || ':' || ${payload.countId}::text, 0))`,
      })
      .from(positions)
      .where(and(eq(positions.tenantId, scope.tenantId), eq(positions.stockPositionId, payload.positionRef.resourceId)))
      .limit(1)
      .pipe(Effect.mapError(unavailable), Effect.asVoid),
  lockPosition: (payload: RecordOpeningCountPayload) =>
    transaction
      .select({ id: positions.stockPositionId })
      .from(positions)
      .innerJoin(
        items,
        and(
          eq(items.tenantId, positions.tenantId),
          eq(items.stockItemId, positions.stockItemId),
          eq(items.stockUnitResourceId, positions.stockUnitResourceId),
          eq(items.stockUnitTenantId, positions.stockUnitTenantId),
          eq(items.stockUnitModuleId, positions.stockUnitModuleId),
          eq(items.stockUnitResourceType, positions.stockUnitResourceType),
        ),
      )
      .where(and(eq(positions.tenantId, scope.tenantId), eq(positions.stockPositionId, payload.positionRef.resourceId)))
      .for('update')
      .pipe(
        Effect.mapError(unavailable),
        Effect.map((rows) => rows.length === 1),
      ),
});
