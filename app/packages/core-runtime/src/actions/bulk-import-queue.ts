import { sql } from 'drizzle-orm';
import { Clock, Effect, Option, Ref, Semaphore } from 'effect';

import type { AccessWorkload } from '../authorization/access-declaration.ts';
import type { CoreTransaction } from '../db/types.ts';
import { ModuleStateCheckUnavailableError } from '../modules/module-state-check-unavailable-error.ts';
import type { OperationalScope } from '../operations/context.ts';

/**
 * The registered workloads that import a company's products, prices, stock and customers in bulk. Only their writes wait
 * for one another. Every other write goes straight to the Tenant row, as a customer's does: a payment notification, an
 * invoice, an order's ERP report, a message relay, and any workload nobody listed here.
 */
export const BULK_IMPORT_WORKLOADS: ReadonlySet<string> = new Set([
  'commerce.assortment.symmy-product-visibility',
  'commerce.catalog.symmy-product-import',
  'commerce.catalog.symmy-variant-gtin',
  'commerce.catalog.symmy-variant-localized-facts',
  'commerce.catalog.symmy-variant-sku',
  'commerce.customer-context.source-write',
  'commerce.inventory.source-provision',
  'commerce.inventory.source-write',
  'commerce.pricing.source-write',
  'commerce.tax.symmy-buyer-vat-status',
  'demo.merchandise.symmy-catalog-import',
  'integration.symmy-admit',
  'party.registry.source-write',
  'pricing.price-group-catalog.source-write',
]);

/** How long one Action waits for its turn, a connection and the Tenant row together: one statement deadline. */
export const BULK_IMPORT_WAIT_MS = 30_000;
/**
 * The connections of an owner's pool of 8 that bulk imports may hold at once in one process: the import whose turn it
 * is and the one after it. More would only wait for the Tenant row while holding a connection a customer needs.
 */
export const BULK_IMPORT_CONNECTIONS = 2;

/** An Action such a workload may run, called by a machine. A person running the same Action waits for no import. */
const isBulkImport = (accessWorkload: AccessWorkload | undefined, scope: OperationalScope): boolean =>
  (scope.authMethod === 'system' || scope.authMethod === 'api_key') &&
  accessWorkload?.workloads.some((workload) => BULK_IMPORT_WORKLOADS.has(workload)) === true;

const waitedTooLong = (cause?: unknown) => {
  const failure = new ModuleStateCheckUnavailableError({
    code: 'module_state_check_unavailable',
    reason: 'The import write did not get its turn in time',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/** What an Action's transactions do around the lock of the Tenant row. */
export interface TenantWriteTurn {
  /** Runs a whole transaction, once this process has a connection to spare for it. */
  readonly connect: <Value, Failure, Requirements>(
    transaction: Effect.Effect<Value, Failure, Requirements>,
  ) => Effect.Effect<Value, Failure | ModuleStateCheckUnavailableError, Requirements>;
  /** Runs `lock`, the statements that lock the Tenant row and recheck it, when it is this write's turn. */
  readonly lockTenant: <Value, Failure, Requirements>(
    transaction: Pick<CoreTransaction, 'execute'>,
    lock: Effect.Effect<Value, Failure, Requirements>,
  ) => Effect.Effect<Value, Failure | ModuleStateCheckUnavailableError, Requirements>;
}

const straightToTheRow: TenantWriteTurn = {
  connect: (transaction) => transaction,
  lockTenant: (_transaction, lock) => lock,
};

/**
 * Lets one bulk import write of a Tenant at a time reach the Tenant row; the others wait for one another on an advisory
 * lock, in the order they came, until the first commits. The row has at most one import holding it or waiting for it,
 * so a customer's write waits for that one instead of for every import that came before.
 *
 * The advisory lock is taken immediately before the row and never while holding it: whoever holds it holds the row or
 * waits for it, so an import waiting here waits for nobody it would not have waited for at the row.
 */
const makeImportTurn = Effect.fn('BulkImportQueue.makeTurn')(function* makeImportTurn(
  connections: Semaphore.Semaphore,
  tenantId: string,
) {
  // Whole milliseconds left; zero would switch the server's statement deadline off.
  const left = yield* Ref.make(BULK_IMPORT_WAIT_MS);
  const remaining = Ref.get(left).pipe(
    Effect.filterOrFail(
      (milliseconds) => milliseconds > 0,
      () => waitedTooLong(),
    ),
  );
  const waiting = Effect.fnUntraced(function* measuredWait<Value, Failure, Requirements>(
    wait: Effect.Effect<Value, Failure, Requirements>,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const value = yield* wait;
    const waited = Math.ceil((yield* Clock.currentTimeMillis) - startedAt);
    yield* Ref.update(left, (milliseconds) => milliseconds - waited);
    return value;
  });
  /** The next statement of the transaction may take what is left of the wait. */
  const limitToRemaining = Effect.fnUntraced(function* limitToRemaining(transaction: Pick<CoreTransaction, 'execute'>) {
    const limit = String(yield* remaining);
    yield* transaction.execute(sql`select set_config('statement_timeout', ${limit}, true)`, 'objects');
  });
  const turn: TenantWriteTurn = {
    connect: Effect.fnUntraced(function* connectInTurn(transaction) {
      const limit = yield* remaining;
      const permit = yield* waiting(connections.takeScoped(1).pipe(Effect.timeoutOption(limit)));
      return Option.isNone(permit) ? yield* waitedTooLong() : yield* transaction;
    }, Effect.scoped),
    lockTenant: Effect.fnUntraced(function* lockInTurn(transaction, lock) {
      const queueKey = `core.bulk-import:${tenantId}`;
      yield* Effect.gen(function* waitForTurn() {
        yield* limitToRemaining(transaction);
        yield* waiting(
          transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${queueKey}, 0))`, 'objects'),
        );
        yield* limitToRemaining(transaction);
      }).pipe(Effect.mapError((cause) => waitedTooLong(cause)));
      const value = yield* waiting(lock);
      // The import's own statements run under the connection's deadline again.
      yield* transaction
        .execute(sql`set local statement_timeout to default`, 'objects')
        .pipe(Effect.mapError((cause) => waitedTooLong(cause)));
      return value;
    }),
  };
  return turn;
});

/** One per process, beside its connection pool. */
export const openBulkImportQueue = () => {
  const connections = Semaphore.makeUnsafe(BULK_IMPORT_CONNECTIONS);
  return (accessWorkload: AccessWorkload | undefined, scope: OperationalScope): Effect.Effect<TenantWriteTurn> =>
    isBulkImport(accessWorkload, scope)
      ? makeImportTurn(connections, scope.tenantId)
      : Effect.succeed(straightToTheRow);
};
