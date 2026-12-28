import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { orderNumberSequences } from '../db/schema.ts';

/**
 * The next order number of one selling Legal Entity, as ten zero-padded digits. The row lock the upsert takes
 * serializes that Legal Entity's commits until the transaction ends, and a rolled-back commit returns its number.
 */
export const allocateTimedOrderNumber = Effect.fn('OrderNumber.allocateTimed')(function* allocateTimedOrderNumber(
  transaction: ScopedTransactionExecutor,
  ownerScope: { readonly legalEntityId: string; readonly tenantId: string },
) {
  const [row] = yield* transaction
    .insert(orderNumberSequences)
    .values({ ...ownerScope, lastValue: 1 })
    .onConflictDoUpdate({
      set: { lastValue: sql`${orderNumberSequences.lastValue} + 1` },
      target: [orderNumberSequences.tenantId, orderNumberSequences.legalEntityId],
    })
    .returning({
      databaseTimeMs: sql<number>`floor(extract(epoch from clock_timestamp()) * 1000)`.mapWith(Number),
      lastValue: orderNumberSequences.lastValue,
    });
  return row === undefined
    ? undefined
    : { databaseTimeMs: row.databaseTimeMs, orderNumber: String(row.lastValue).padStart(10, '0') };
});

export const allocateOrderNumber = (...args: Parameters<typeof allocateTimedOrderNumber>) =>
  allocateTimedOrderNumber(...args).pipe(Effect.map((row) => row?.orderNumber));
