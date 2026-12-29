// @effect-diagnostics globalConsole:off processEnv:off -- Existing compatibility boundary; expires: 2026-12-31.
import { DatabaseConfigLive } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';

import { compareAuthCatalog } from '../api/auth/db/catalog.ts';
import { AuthDatabase, AuthDatabaseFromDatabaseConfigLive } from '../api/auth/db/client.ts';
import { AUTH_SCHEMA_NAME, AUTH_TABLES } from '../api/auth/db/schema.ts';

class AuthDatabaseVerificationError extends Schema.TaggedError<AuthDatabaseVerificationError>()(
  'AuthDatabaseVerificationError',
  {
    reason: Schema.String,
  },
) {}

const verification = Effect.gen(function* verifyAuthDatabase() {
  const database = yield* AuthDatabase;

  for (const table of AUTH_TABLES) {
    yield* database.executor
      .select()
      .from(table)
      .limit(0)
      .pipe(
        Effect.mapError(
          () =>
            new AuthDatabaseVerificationError({
              reason: `Typed verification failed for one ${AUTH_SCHEMA_NAME} table`,
            }),
        ),
      );
  }

  const catalog = yield* database.executor
    .execute<{
      readonly kind: 'migration' | 'table';
      readonly schema_name: string;
      readonly table_name: string;
    }>(
      sql`
        with auth_tables as (
          select
            ${'table'}::text as kind,
            namespace.nspname as schema_name,
            relation.relname as table_name
          from pg_catalog.pg_namespace as namespace
          inner join pg_catalog.pg_class as relation
            on relation.relnamespace = namespace.oid
          where relation.relkind in (${'r'}, ${'p'})
            and namespace.nspname = ${AUTH_SCHEMA_NAME}
        ),
        migration_bookkeeping as (
          select
            ${'migration'}::text as kind,
            namespace.nspname as schema_name,
            relation.relname as table_name
          from pg_catalog.pg_namespace as namespace
          inner join pg_catalog.pg_class as relation
            on relation.relnamespace = namespace.oid
          where relation.relkind = ${'r'}
            and namespace.nspname = ${'drizzle'}
            and relation.relname = ${'__drizzle_migrations_auth'}
        )
        select kind, schema_name, table_name from auth_tables
        union all
        select kind, schema_name, table_name from migration_bookkeeping
        order by kind, schema_name, table_name
      `,
      'objects',
    )
    .pipe(
      Effect.mapError(
        () =>
          new AuthDatabaseVerificationError({
            reason: 'Unable to compare the PostgreSQL authentication catalog',
          }),
      ),
    );

  const tableNames: string[] = [];
  const migrationBookkeepingTables: string[] = [];

  for (const row of catalog) {
    if (row.kind === 'migration') {
      if (row.table_name !== null) {
        migrationBookkeepingTables.push(row.table_name);
      }
    } else if (row.table_name !== null) {
      tableNames.push(`${row.schema_name}.${row.table_name}`);
    }
  }

  const expectedMigrationBookkeepingTables = ['__drizzle_migrations_auth'];
  migrationBookkeepingTables.sort();
  const difference = compareAuthCatalog(tableNames);
  if (
    migrationBookkeepingTables.length !== expectedMigrationBookkeepingTables.length ||
    migrationBookkeepingTables.some((tableName, index) => tableName !== expectedMigrationBookkeepingTables[index]) ||
    difference.missing.length > 0 ||
    difference.unexpected.length > 0
  ) {
    return yield* new AuthDatabaseVerificationError({
      reason: `Auth catalog mismatch; missing=[${difference.missing.join(', ')}], unexpected=[${[
        ...difference.unexpected,
      ].join(', ')}], migrationTables=[${migrationBookkeepingTables.join(', ')}]`,
    });
  }

  return {
    tableCount: AUTH_TABLES.length,
  };
});

// Schema verification only needs the runtime role's connection, not the Better Auth secret or URL.
const runtime = AuthDatabaseFromDatabaseConfigLive.pipe(Layer.provide(DatabaseConfigLive));
const result = await Layer.build(runtime).pipe(
  Effect.flatMap((services) => Effect.provideContext(verification, services)),
  Effect.scoped,
  Effect.runPromise,
);

console.log(`Verified ${result.tableCount} typed tables in PostgreSQL schema ${AUTH_SCHEMA_NAME}`);
