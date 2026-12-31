import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import type { CoreTransaction } from '../db/types.ts';
import { OperationContextUnavailable } from '../operations/errors.ts';

const PREPARED_FACTS_CHANGED_REASON = 'What the Action prepared changed before it held the Tenant lock';

/**
 * How often one request starts over after a concurrent write moved what it had prepared. The last time it prepares
 * nothing and does the whole work under the Tenant lock, where nothing moves, so that it finishes beside any traffic.
 */
export const PREPARED_FACTS_RESTARTS = 3;

/**
 * An owner's answer under the Tenant lock when a fact its `beforeTenantLock` preparation relied on moved meanwhile.
 * Nothing was written yet, and Core starts the Action over.
 */
export const preparedFactsChanged = () =>
  new OperationContextUnavailable({ code: 'operation_context_unavailable', reason: PREPARED_FACTS_CHANGED_REASON });

export const isPreparedFactsChanged = (failure: OperationContextUnavailable): boolean =>
  failure.reason === PREPARED_FACTS_CHANGED_REASON;

/**
 * Runs `reads` in a savepoint in which PostgreSQL refuses every write and row lock, a function's too. Releasing it gives
 * the transaction its own mode back.
 */
export const readOnlySavepoint = <Value, Failure, Requirements>(
  transaction: CoreTransaction,
  reads: Effect.Effect<Value, Failure, Requirements>,
) =>
  transaction.transaction((savepoint) =>
    savepoint.execute(sql`set local transaction_read_only to on`, 'objects').pipe(Effect.andThen(reads)),
  );
