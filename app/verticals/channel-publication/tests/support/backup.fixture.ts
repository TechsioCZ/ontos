import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { Config, Context, Effect, Layer, Redacted, Schema } from 'effect';
import { ChildProcess } from 'effect/process';

import { lifecycleWorldOver } from './lifecycle-world.fixture.ts';
import type { LifecycleWorld } from './lifecycle-world.fixture.ts';
import { schemaWorldOver, uuid } from './schema-world.fixture.ts';

/*
 * A real backup of a test world and its restore: `pg_dump` and `pg_restore` inside the database container the other
 * native suites use. The restored database is a second world over its own connections, dropped with the test's scope.
 */

const container = Config.String('ONTOS_TEST_DB_CONTAINER').pipe(Config.withDefault('ontos-db'));

const Name = Schema.Struct({ name: Schema.String });

const databaseUrl = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
};

/** Runs one tool inside the database container; anything but success fails the test. */
const inContainer = (name: string, ...args: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* runTool() {
      const tool = yield* ChildProcess.make('docker', ['exec', name, ...args], { stderr: 'ignore', stdout: 'ignore' });
      const code = yield* tool.exitCode;
      yield* code === 0 ? Effect.void : Effect.die(`${args.join(' ')} ended with ${String(code)}`);
    }),
  ).pipe(Effect.orDie);

const connect = (connectionString: string) =>
  Layer.build(PgClient.layer({ maxConnections: 4, url: Redacted.make(connectionString) })).pipe(
    Effect.map((services) => Context.get(services, PgClient.PgClient)),
  );

/** Takes the backup now; the answer restores it into a new database whenever the test asks. */
export const backupOf = Effect.fnUntraced(function* backupOf(world: LifecycleWorld) {
  const name = yield* container;
  const connections = yield* loadDatabaseConnectionPair();
  const user = new URL(connections.admin.connectionString).username;
  const [source] = yield* world.select(Name, 'SELECT current_database() AS name');
  const restored = `d27fix_restored_${(yield* uuid).replaceAll('-', '')}`;
  const file = `/tmp/${restored}.dump`;
  // Registered first, so it runs after the restored world's connections are closed.
  yield* Effect.addFinalizer(() =>
    inContainer(name, 'rm', '-f', file).pipe(
      Effect.andThen(inContainer(name, 'dropdb', '-U', user, '--if-exists', '--force', restored)),
    ),
  );
  yield* inContainer(name, 'pg_dump', '-U', user, '-Fc', '-f', file, '-d', source?.name ?? '');

  return Effect.gen(function* restore() {
    yield* inContainer(name, 'createdb', '-U', user, restored);
    yield* inContainer(name, 'pg_restore', '-U', user, '--exit-on-error', '-d', restored, file);
    const adminUrl = databaseUrl(connections.admin.connectionString, restored);
    const runtimeUrl = databaseUrl(connections.runtime.connectionString, restored);
    const [admin, runtime] = yield* Effect.all([connect(adminUrl), connect(runtimeUrl)], { concurrency: 1 });
    return yield* lifecycleWorldOver(schemaWorldOver({ admin, adminUrl, name: restored, runtime, runtimeUrl }));
  });
});
