import { readdirSync, readFileSync } from 'node:fs';
import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Layer, Redacted, Scope } from 'effect';
import { SecureRandom } from 'effect/crypto';

/*
 * A scratch database per test world. Tests never write into the shared `ontos` database: they create `d27fix_<id>`,
 * apply this vertical's own migrations to it exactly as `db:migrate` does, connect as the migration owner and as the
 * runtime role, and drop the database when the test's scope closes.
 */

const MIGRATIONS = new URL('../../drizzle/', import.meta.url);
const STATEMENT_BREAKPOINT = '--> statement-breakpoint';

/** The vertical's migration statements in folder order, split exactly where Drizzle splits them. */
const migrationStatements = (): readonly string[] =>
  readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted()
    .flatMap((folder) =>
      readFileSync(new URL(`${folder}/migration.sql`, MIGRATIONS), 'utf-8')
        .split(STATEMENT_BREAKPOINT)
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0),
    );

const databaseUrl = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
};

export interface ScratchOptions {
  /**
   * Migrate as a role that is not a superuser and does not bypass row-level security, so the tables, the routines and
   * the owner's own policies belong to it. The default migration owner of this environment is a superuser, which
   * reads every row whatever a policy says.
   */
  readonly nonSuperuserOwner?: boolean;
}

export const scratchDatabaseWith = (options: ScratchOptions = {}) =>
  Effect.gen(function* acquireScratchDatabase() {
    const connections = yield* loadDatabaseConnectionPair();
    // The clients live in a scope of their own that closes after the drop below, so the drop never waits on a closed pool.
    const clientScope = yield* Scope.make();
    yield* Effect.addFinalizer((exit) => Scope.close(clientScope, exit));
    const connect = (connectionString: string, maxConnections: number) =>
      Layer.buildWithScope(PgClient.layer({ maxConnections, url: Redacted.make(connectionString) }), clientScope).pipe(
        Effect.map((services) => Context.get(services, PgClient.PgClient)),
      );
    const control = yield* connect(connections.admin.connectionString, 1);
    const id = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
    const name = `d27fix_${id.replaceAll('-', '')}`;
    // Registered before the database, so it runs after the database is gone: a role cannot be dropped while it owns objects.
    const owner = `${name}_owner`;
    const asOwner = options.nonSuperuserOwner === true;
    if (asOwner) {
      yield* Effect.addFinalizer(() => control.unsafe(`DROP ROLE IF EXISTS "${owner}"`).pipe(Effect.orDie));
    }
    yield* Effect.addFinalizer(() =>
      control.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).pipe(Effect.orDie),
    );
    yield* control.unsafe(`CREATE DATABASE "${name}"`);
    const adminUrl = databaseUrl(connections.admin.connectionString, name);
    const runtimeUrl = databaseUrl(connections.runtime.connectionString, name);
    const admin = yield* connect(adminUrl, 4);
    const runtime = yield* connect(runtimeUrl, 4);
    const migrate = Effect.forEach(migrationStatements(), (statement) => admin.unsafe(statement), {
      concurrency: 1,
      discard: true,
    });
    if (asOwner) {
      yield* control.unsafe(`CREATE ROLE "${owner}" NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
      yield* control.unsafe(`GRANT CREATE ON DATABASE "${name}" TO "${owner}"`);
      // One transaction, so every statement runs as the owner role on the one connection that holds `SET LOCAL ROLE`.
      yield* admin.withTransaction(Effect.andThen(admin.unsafe(`SET LOCAL ROLE "${owner}"`), migrate));
    } else {
      yield* migrate;
    }
    return { admin, adminUrl, name, runtime, runtimeUrl };
  });

export const scratchDatabase = scratchDatabaseWith();
