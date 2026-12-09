import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Schema } from 'effect';

/**
 * The select-list item `operation_at`: PostgreSQL's `statement_timestamp()`, the start of the statement
 * that carries it. Carried by a statement issued after a composition fence returned, it is never earlier
 * than that lock wait, unlike `transaction_timestamp()` or the start of the fence statement itself.
 */
export const trustedStatementTimeColumn: SQL = sql`statement_timestamp() as operation_at`;

/** Decodes the `operation_at` column: a valid `Date` PostgreSQL returned, as a UTC instant. */
export const TrustedOperationTimeSchema = Schema.DateTimeUtcFromDate;
