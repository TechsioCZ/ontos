import { sql } from 'drizzle-orm';
import { Clock, Effect, Option, Ref } from 'effect';

import type { AccessWorkload } from '../authorization/access-declaration.ts';
import type { BulkImportPlaces } from '../db/bulk-import-places.ts';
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
  'privacy.core.source-processing-intake',
]);

/**
 * The bulk imports an integration waits for inside its own HTTP request: admitting a batch, the Privacy intake that
 * admission starts with, and each stock row. Its request ends at 25 s, so they go before the writes of admitted jobs,
 * which run from a durable queue. Measured on STABLE (2027-01-02): behind a customer import's job writes one admission
 * took 18 s (median) and one stock row 7 s, and a tenth of the batches answered 503.
 */
const CALLER_WAITS_WORKLOADS: ReadonlySet<string> = new Set([
  'commerce.inventory.source-write',
  'integration.symmy-admit',
  'privacy.core.source-processing-intake',
]);

/**
 * How long one Action waits for its place, its turn and the Tenant row, and prepares before the row, together. The
 * caller must still get the retryable 503: a Symmy route answers at 25 s and a host cuts a request off at 30 s with an
 * answer nobody may retry.
 *
 * Measured on STABLE (2026-12-31, 2,353 import writes): the transaction of a write took at most 4.1 s before it asked
 * for the row and 2.2 s after it got it, so one that waited 15 s ends about 21.3 s after it began. At most 15 writes
 * held or awaited the row at once; 14 holds in a row took 5.2 s (p95) and 9.0 s at most, and 24 in a row 12.3 s.
 */
export const BULK_IMPORT_WAIT_MS = 15_000;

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

/**
 * The two waits of an import, each a span of its own: for a place in this process, before it has a connection, and for
 * its Tenant's turn in PostgreSQL. The names are fixed and carry no attributes, so neither the Tenant nor the lock key
 * can become a label. Only an import opens them, one of each for every transaction.
 */
const permitWait = Effect.withSpan('BulkImportQueue.waitPermit', { captureStackTrace: false });
const advisoryWait = Effect.withSpan('BulkImportQueue.waitAdvisory', { captureStackTrace: false });

/** The preparation of a transaction that has none. */
export const NOTHING_TO_PREPARE = Option.none<Effect.Effect<never>>();

/** What an Action's transactions do around the lock of the Tenant row. */
export interface TenantWriteTurn {
  /** Runs a whole transaction, once its pool has a place for it. */
  readonly connect: <Value, Failure, Requirements>(
    transaction: Effect.Effect<Value, Failure, Requirements>,
  ) => Effect.Effect<Value, Failure | ModuleStateCheckUnavailableError, Requirements>;
  /**
   * When it is this write's turn, runs `preparation`, if there is one, and then `lock`, the statements that lock the
   * Tenant row and recheck it. Answers what was prepared.
   */
  readonly lockTenant: <Prepared, PreparationFailure, PreparationRequirements, Failure, Requirements>(
    transaction: Pick<CoreTransaction, 'execute'>,
    preparation: Option.Option<Effect.Effect<Prepared, PreparationFailure, PreparationRequirements>>,
    lock: Effect.Effect<void, Failure, Requirements>,
  ) => Effect.Effect<
    Option.Option<Prepared>,
    Failure | ModuleStateCheckUnavailableError | PreparationFailure,
    PreparationRequirements | Requirements
  >;
}

/**
 * Everybody else's write waits for no import and has no limit here. It may prepare too: a person who runs an import's
 * Action does the same reads, a fixed number of them, each under the connection's own statement deadline.
 */
const straightToTheRow: TenantWriteTurn = {
  connect: (transaction) => transaction,
  lockTenant: (_transaction, preparation, lock) =>
    preparation.pipe(
      Effect.transposeOption,
      Effect.tap(() => lock),
    ),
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
  takePlace: ReturnType<BulkImportPlaces['take']>,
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
  /** A preparation of many statements ends at the limit too, whatever each statement may still take. */
  const withinRemaining = Effect.fnUntraced(function* withinRemaining<Value, Failure, Requirements>(
    preparation: Effect.Effect<Value, Failure, Requirements>,
  ) {
    const limit = yield* remaining;
    const prepared = yield* waiting(preparation.pipe(Effect.timeoutOption(limit)));
    return Option.isNone(prepared) ? yield* waitedTooLong() : prepared.value;
  });
  const turn: TenantWriteTurn = {
    connect: Effect.fnUntraced(function* connectInTurn(transaction) {
      const limit = yield* remaining;
      // The refusal is inside the span: a wait that reached the limit ends as a failure.
      yield* waiting(takePlace.pipe(Effect.timeoutOption(limit))).pipe(
        Effect.filterOrFail(
          (place) => Option.isSome(place),
          () => waitedTooLong(),
        ),
        permitWait,
      );
      return yield* transaction;
    }, Effect.scoped),
    lockTenant: Effect.fnUntraced(function* lockInTurn(transaction, preparation, lock) {
      const queueKey = `core.bulk-import:${tenantId}`;
      yield* Effect.gen(function* waitForTurn() {
        yield* limitToRemaining(transaction);
        yield* waiting(
          transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${queueKey}, 0))`, 'objects'),
        ).pipe(advisoryWait);
        yield* limitToRemaining(transaction);
      }).pipe(Effect.mapError((cause) => waitedTooLong(cause)));
      const prepared = yield* preparation.pipe(
        Option.map((reads) => withinRemaining(reads)),
        Effect.transposeOption,
      );
      if (Option.isSome(prepared)) {
        // The row gets what the preparation left.
        yield* limitToRemaining(transaction).pipe(Effect.mapError((cause) => waitedTooLong(cause)));
      }
      yield* waiting(lock);
      // The import's own statements run under the connection's deadline again.
      yield* transaction
        .execute(sql`set local statement_timeout to default`, 'objects')
        .pipe(Effect.mapError((cause) => waitedTooLong(cause)));
      return prepared;
    }),
  };
  return turn;
});

/** The queue over the places of one native pool, which every runtime and owner over that pool shares. */
export const openBulkImportQueue =
  (places: BulkImportPlaces) =>
  (accessWorkload: AccessWorkload | undefined, scope: OperationalScope): Effect.Effect<TenantWriteTurn> =>
    isBulkImport(accessWorkload, scope)
      ? makeImportTurn(
          places.take(
            scope.tenantId,
            accessWorkload?.workloads.some((workload) => CALLER_WAITS_WORKLOADS.has(workload)) === true,
          ),
          scope.tenantId,
        )
      : Effect.succeed(straightToTheRow);
