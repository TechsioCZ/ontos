import { scopedRoutineInvokerFromTransaction, withTrustedClock } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { ChannelPublicationDatabase } from '../database/client.ts';
import type { ChannelPublicationTransaction as Transaction } from '../database/client.ts';
import type { LifecycleTransaction } from '../lifecycle/transaction.ts';

/*
 * One worker phase, one transaction on the module's own database connection, scoped to one Tenant by the same
 * transaction-local settings an Action installs, so row-level security binds a worker exactly as it binds a request.
 * The Outbox Worker additionally runs it under Core's Tenant verification (`OutboxWorkerTenantScope`).
 */

/** The statements a phase may run, over one transaction already scoped to the Tenant. */
const scopedTo = (transaction: Transaction, tenantId: string): LifecycleTransaction => ({
  delete: transaction.delete.bind(transaction),
  insert: transaction.insert.bind(transaction),
  invoke: scopedRoutineInvokerFromTransaction((statement) => transaction.execute(statement, 'objects'), { tenantId })
    .invoke,
  scope: { tenantId },
  select: transaction.select.bind(transaction),
  update: transaction.update.bind(transaction),
});

/** Installs the Tenant scope on the transaction, then runs the phase. */
const runScoped = Effect.fn('TenantTransaction.phase')(function* runScoped<Value, Failure, Requirements>(
  transaction: Transaction,
  tenantId: string,
  phase: (scoped: LifecycleTransaction) => Effect.Effect<Value, Failure, Requirements>,
) {
  yield* transaction.execute(
    sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', '', true)`,
    'objects',
  );
  return yield* phase(scopedTo(transaction, tenantId));
});

/** The phase on a database the caller already holds. */
export const tenantTransactionOn = <Value, Failure, Requirements>(
  database: typeof ChannelPublicationDatabase.Service,
  tenantId: string,
  phase: (transaction: LifecycleTransaction) => Effect.Effect<Value, Failure, Requirements>,
) =>
  database.executor.transaction((transaction) =>
    runScoped(transaction, tenantId, phase).pipe(withTrustedClock(transaction)),
  );

export const inTenantTransaction = Effect.fn('TenantTransaction.inTenant')(function* inTenant<
  Value,
  Failure,
  Requirements,
>(tenantId: string, phase: (transaction: LifecycleTransaction) => Effect.Effect<Value, Failure, Requirements>) {
  const database = yield* ChannelPublicationDatabase;
  return yield* tenantTransactionOn(database, tenantId, phase);
});
