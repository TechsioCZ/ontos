import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Context, DateTime, Effect, Predicate, Schema } from 'effect';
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

/**
 * The clock of an owner step: the database's own `clock_timestamp()`, asked afresh every time. Core provides it to every
 * owner step, over the step's open transaction where there is one. Without Core there is none, and it fails closed.
 */
export const TrustedClock = Context.Reference<Effect.Effect<DateTime.Utc, OperationContextUnavailable>>(
  '@app/core-runtime/operations/transaction-time/TrustedClock',
  { defaultValue: () => Effect.failSync(transactionTimeUnavailable) },
);

/**
 * An owner's "now". Every owner asks the one database clock, so an instant asked for later is never earlier than one
 * another owner already put on its proof, and an owner routine never sees one ahead of its own clock. Never compare or
 * mix it with the application clock. Ask once where a computation starts, and again where a proof states its end.
 */
export const trustedNow = Effect.flatten(TrustedClock);

/** Runs an owner step on the clock of `database`: its open transaction, or the pool where none is open. */
export const withTrustedClock = (database: Pick<CoreDbExecutor, 'execute'>) =>
  Effect.updateService(TrustedClock, () => readOperationTime(database, sql`select clock_timestamp() as operation_at`));

/**
 * The select-list item `operation_at`: PostgreSQL's `statement_timestamp()`, the start of the statement
 * that carries it. Carried by a statement issued after a composition fence returned, it is never earlier
 * than that lock wait, unlike `transaction_timestamp()` or the start of the fence statement itself.
 */
export const trustedStatementTimeColumn: SQL = sql`statement_timestamp() as operation_at`;

/** Decodes the `operation_at` column: a valid `Date` PostgreSQL returned, as a UTC instant. */
export const TrustedOperationTimeSchema = Schema.DateTimeUtcFromDate;
