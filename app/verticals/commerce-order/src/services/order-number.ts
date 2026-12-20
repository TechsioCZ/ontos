import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { orderNumberSequences } from '../db/schema.ts';

/**
 * The next order number of one selling Legal Entity, as ten zero-padded digits. The row lock the upsert takes
 * serializes that Legal Entity's commits until the transaction ends, and a rolled-back commit returns its number.
 */
export const allocateOrderNumber = Effect.fn('OrderNumber.allocate')(function* allocateOrderNumber(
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
    .returning({ lastValue: orderNumberSequences.lastValue });
  return row === undefined ? undefined : String(row.lastValue).padStart(10, '0');
});
