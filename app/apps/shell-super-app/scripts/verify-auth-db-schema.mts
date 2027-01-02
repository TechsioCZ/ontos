// @effect-diagnostics globalConsole:off processEnv:off -- Existing compatibility boundary; expires: 2026-12-31.
import { DatabaseConfigLive } from '@app/core-runtime';
import { getColumns, sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';

import { compareAuthCatalog } from '../api/auth/db/catalog.ts';
import { AuthDatabase, AuthDatabaseFromDatabaseConfigLive } from '../api/auth/db/client.ts';
import { AUTH_SCHEMA_NAME, AUTH_TABLES, securityAlerts, staffSecurityEvents } from '../api/auth/db/schema.ts';

class AuthDatabaseVerificationError extends Schema.TaggedError<AuthDatabaseVerificationError>()(
  'AuthDatabaseVerificationError',
  {
    reason: Schema.String,
  },
) {}

const typedVerificationFailed = () =>
  new AuthDatabaseVerificationError({
    reason: `Typed verification failed for one ${AUTH_SCHEMA_NAME} table`,
  });
/** Without these triggers password changes and ended sessions would silently leave no event. */
const SECURITY_TRIGGERS = [
  'account.auth_staff_credential_changed',
  'account.auth_staff_credential_lifecycle',
  'account.auth_staff_credentials_truncated',
  'session.auth_staff_session_lifecycle',
  'session.auth_staff_sessions_truncated',
];
const SECURITY_TRAIL = `${AUTH_SCHEMA_NAME}.staff_security_events`;
/** The one answer about a staff sign-in the runtime may read from the trail: whether it still stands. */
const STAFF_SESSION_STANDING = `${AUTH_SCHEMA_NAME}.staff_session_standing(text,timestamptz)`;
const SECURITY_ALERTS = `${AUTH_SCHEMA_NAME}.security_alerts`;

const verification = Effect.gen(function* verifyAuthDatabase() {
  const database = yield* AuthDatabase;

  for (const table of AUTH_TABLES) {
    if (table !== staffSecurityEvents && table !== securityAlerts) {
      yield* database.executor.select().from(table).limit(0).pipe(Effect.mapError(typedVerificationFailed));
    }
  }

  // The runtime only appends to the security trail, so its columns are proved by an insert of no row.
  const columns = Object.values(getColumns(staffSecurityEvents));
  const names = sql.join(
    columns.map(({ name }) => sql.identifier(name)),
    sql`, `,
  );
  const values = sql.join(
    columns.map((column) => sql`null::${sql.raw(column.getSQLType())}`),
    sql`, `,
  );
  yield* database.executor
    .execute(sql`insert into ${staffSecurityEvents} (${names}) select ${values} where false`, 'objects')
    .pipe(Effect.mapError(typedVerificationFailed));
  const [access] = yield* database.executor
    .execute<{ readonly append_only: boolean }>(
      sql`select not has_table_privilege(${SECURITY_TRAIL}, 'select, update, delete, truncate')
        and not has_table_privilege(${SECURITY_ALERTS}, 'select, insert, update, delete, truncate') as append_only`,
      'objects',
    )
    .pipe(Effect.mapError(typedVerificationFailed));
  if (access?.append_only !== true) {
    return yield* new AuthDatabaseVerificationError({
      reason: 'The runtime role must not read, change or delete staff security events, nor touch security alerts',
    });
  }

  const [standing] = yield* database.executor
    .execute<{ readonly pinned: boolean }>(
      sql`
        select bool_and(routine.prosecdef and routine.proconfig = array['search_path=pg_catalog, pg_temp']
          and has_function_privilege(routine.oid, 'execute')
          and not has_function_privilege('public', routine.oid, 'execute')) as pinned
        from pg_catalog.pg_proc as routine
        where routine.oid = to_regprocedure(${STAFF_SESSION_STANDING})
      `,
      'objects',
    )
    .pipe(Effect.mapError(typedVerificationFailed));
  if (standing?.pinned !== true) {
    return yield* new AuthDatabaseVerificationError({
      reason: `${STAFF_SESSION_STANDING} must be a pinned SECURITY DEFINER function the runtime role alone may run`,
    });
  }

  const enabledTriggers = yield* database.executor
    .execute<{ readonly name: string }>(
      sql`
        select relation.relname || '.' || trigger.tgname as name
        from pg_catalog.pg_trigger as trigger
        inner join pg_catalog.pg_class as relation on relation.oid = trigger.tgrelid
        inner join pg_catalog.pg_namespace as namespace on namespace.oid = relation.relnamespace
        where namespace.nspname = ${AUTH_SCHEMA_NAME} and trigger.tgenabled in ('O', 'A')
      `,
      'objects',
    )
    .pipe(Effect.mapError(typedVerificationFailed));
  const missingTriggers = SECURITY_TRIGGERS.filter((name) => !enabledTriggers.some((trigger) => trigger.name === name));
  if (missingTriggers.length > 0) {
    return yield* new AuthDatabaseVerificationError({
      reason: `Staff security triggers are missing or disabled: ${missingTriggers.join(', ')}`,
    });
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
