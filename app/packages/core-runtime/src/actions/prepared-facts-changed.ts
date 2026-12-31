import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import type { CoreTransaction } from '../db/types.ts';
import { OperationContextUnavailable } from '../operations/errors.ts';

const PREPARED_FACTS_CHANGED_REASON = 'What the Action prepared changed before it held the Tenant lock';

/**
 * An owner's answer under the Tenant lock when a fact its `beforeTenantLock` preparation relied on moved meanwhile. The
 * owner wrote nothing yet and holds the lock, so Core has it do the whole work in the same transaction: no fact moves
 * there any more, and the write keeps its turn. No caller ever sees this failure.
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
