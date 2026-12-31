import { sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { CommerceEnrollmentOwnerTransactionRunner } from './owner-transition-production.ts';

const decodeDatabaseTime = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ database_seconds: Schema.Finite })]),
);

/** The current second of the owner's database. No Tenant is installed: the statement reads nothing but the clock. */
export const enrollmentDatabaseTimeSeconds = CommerceEnrollmentOwnerTransactionRunner.pipe(
  Effect.flatMap(({ runWorker }) =>
    runWorker((execute) =>
      execute(sql`select extract(epoch from clock_timestamp())::double precision as database_seconds`),
    ),
  ),
  Effect.flatMap(decodeDatabaseTime),
  Effect.map(([{ database_seconds: seconds }]) => seconds),
);
