import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Predicate, Schema } from 'effect';
import type { CoreDbExecutor, CoreTransaction } from '../db/types.ts';
import { OperationContextUnavailable } from './errors.ts';

const transactionTimeUnavailable = (cause?: unknown): OperationContextUnavailable => {
  const failure = new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'The trusted operation time could not be established',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const readOperationTime = (database: Pick<CoreDbExecutor, 'execute'>, statement: SQL) =>
  database.execute<{ readonly operation_at: Date }>(statement, 'objects').pipe(
    Effect.mapError(transactionTimeUnavailable),
    Effect.flatMap((rows) => {
      const [row] = rows;
      if (row === undefined || !Predicate.isDate(row.operation_at) || !Number.isFinite(row.operation_at.getTime())) {
        return Effect.fail(transactionTimeUnavailable());
      }
      return Effect.succeed(DateTime.fromDateUnsafe(row.operation_at));
    }),
  );

/** Reads PostgreSQL's immutable start time for this open transaction; outside one, the time of this one statement. */
export const trustedTransactionTime = (database: Pick<CoreDbExecutor, 'execute'>) =>
  readOperationTime(database, sql`select transaction_timestamp() as operation_at`);

/**
 * Reads PostgreSQL's `statement_timestamp()` of this one statement: the start of the statement Core
 * issues now, so it is never earlier than any lock wait (a composition fence) earlier in the same
 * transaction, unlike `transaction_timestamp()`.
 */
export const trustedStatementTime = (transaction: CoreTransaction) =>
  readOperationTime(transaction, sql`select statement_timestamp() as operation_at`);

/** An owner's "now": see {@link trustedNowFrom}. Core gives it to the steps that may name an instant themselves. */
export interface TrustedNowContext {
  /** Asked when run, so an owner that needs no instant costs no statement. */
  readonly trustedNow?: Effect.Effect<DateTime.Utc, OperationContextUnavailable>;
}

/** {@link trustedNowFrom} for an instant the database already named in this execution: it costs no statement. */
export const trustedNowAt = (stored: DateTime.Utc) =>
  DateTime.now.pipe(Effect.map((local) => DateTime.min(stored, local)));

/**
 * The present instant that has come on both clocks: the earlier of the database's and the application's. An owner routine
 * refuses an instant ahead of the database clock, and another owner's service one ahead of its own, so the application
 * clock alone fails as soon as it runs milliseconds ahead.
 */
export const trustedNowFrom = (
  database: Pick<CoreDbExecutor, 'execute'>,
): NonNullable<TrustedNowContext['trustedNow']> =>
  Effect.suspend(() => trustedTransactionTime(database)).pipe(Effect.flatMap(trustedNowAt));

/** The owner step's trusted now; a context Core did not build has none and fails closed. */
export const requireTrustedNow = (context: TrustedNowContext) =>
  context.trustedNow ?? Effect.fail(transactionTimeUnavailable());

/**
 * The select-list item `operation_at`: PostgreSQL's `statement_timestamp()`, the start of the statement
 * that carries it. Carried by a statement issued after a composition fence returned, it is never earlier
 * than that lock wait, unlike `transaction_timestamp()` or the start of the fence statement itself.
 */
export const trustedStatementTimeColumn: SQL = sql`statement_timestamp() as operation_at`;

/** Decodes the `operation_at` column: a valid `Date` PostgreSQL returned, as a UTC instant. */
export const TrustedOperationTimeSchema = Schema.DateTimeUtcFromDate;
