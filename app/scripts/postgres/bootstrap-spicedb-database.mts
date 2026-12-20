/// <reference types="node" />
import { Command, Flag } from 'effect/cli';
import { NodeServices } from '@effect/platform-node';

import { PgClient } from '@effect/sql-pg';
import { Config, ConfigProvider, Console, Effect, Exit, Match, Option, Redacted, Schema, Scope } from 'effect';
import type { Connection } from 'effect/sql/SqlConnection';
import { withMigrationWriter } from '../application-migration-writer-fence.mts';
import type { FileSystem } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { APP_ENV_PATH } from '../../packages/core-runtime/src/environment/workspace-environment.ts';
import { parseSpiceDbDatabaseBootstrapConfig } from '../../packages/core-runtime/src/install/spicedb-database-config.ts';
import type { SpiceDbDatabaseBootstrapConfig } from '../../packages/core-runtime/src/install/spicedb-database-config.ts';

class SpiceDbDatabaseBootstrapError extends Schema.TaggedError<SpiceDbDatabaseBootstrapError>()(
  'SpiceDbDatabaseBootstrapError',
  {
    cause: Schema.optionalKey(Schema.Unknown),
    reason: Schema.String,
  },
) {}

const bootstrapFailure = (reason: string, cause?: unknown): SpiceDbDatabaseBootstrapError =>
  new SpiceDbDatabaseBootstrapError(cause === undefined ? { reason } : { cause, reason });

const quoteLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const query = (
  client: Connection,
  text: string,
  values?: readonly string[],
): Effect.Effect<readonly (readonly unknown[])[], SpiceDbDatabaseBootstrapError> =>
  client
    .executeValues(text, values ?? [])
    .pipe(Effect.mapError((cause) => bootstrapFailure('SpiceDB PostgreSQL bootstrap query failed', cause)));

const loadRootConfiguration = (): Effect.Effect<
  SpiceDbDatabaseBootstrapConfig,
  SpiceDbDatabaseBootstrapError,
  FileSystem.FileSystem
> =>
  Effect.gen(function* loadRootConfigurationEffect() {
    const fileProvider = yield* ConfigProvider.fromDotEnv({
      path: APP_ENV_PATH,
      preserveEmptyStrings: true,
    }).pipe(
      Effect.catchTag('PlatformError', (failure) =>
        Match.value(failure.reason).pipe(
          Match.tag('NotFound', () => Effect.succeed(ConfigProvider.fromUnknown({}, { preserveEmptyStrings: true }))),
          Match.orElse(() => Effect.fail(failure)),
        ),
      ),
      Effect.mapError((cause) => bootstrapFailure(`Unable to load the root environment from ${APP_ENV_PATH}`, cause)),
    );

    const provider = ConfigProvider.orElse(ConfigProvider.fromEnv({ preserveEmptyStrings: true }), fileProvider);
    const [adminUrl, spiceDbPassword] = yield* Effect.all(
      [
        Config.Redacted('DATABASE_ADMIN_URL').parse(provider),
        Config.Redacted('SPICEDB_DATABASE_PASSWORD').parse(provider),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.mapError((cause) => bootstrapFailure('SpiceDB PostgreSQL bootstrap configuration is invalid', cause)),
    );

    return yield* Effect.try({
      catch: (cause) => bootstrapFailure('SpiceDB PostgreSQL bootstrap configuration is invalid', cause),
      try: () =>
        parseSpiceDbDatabaseBootstrapConfig({
          DATABASE_ADMIN_URL: Redacted.value(adminUrl),
          SPICEDB_DATABASE_PASSWORD: spiceDbPassword,
        }),
    });
  });

const connectAdmin = (connectionString: Redacted.Redacted) =>
  PgClient.makeClient({ url: connectionString }).pipe(
    Effect.mapError((cause) => bootstrapFailure('Unable to connect to the administrative PostgreSQL database', cause)),
  );

const bootstrapDatabase = (
  client: Connection,
  configuration: SpiceDbDatabaseBootstrapConfig,
): Effect.Effect<void, SpiceDbDatabaseBootstrapError> =>
  Effect.gen(function* bootstrapDatabaseEffect() {
    const role = yield* query(client, 'select exists(select 1 from pg_catalog.pg_roles where rolname = $1) as exists', [
      configuration.user,
    ]);
    const password = quoteLiteral(configuration.password);
    yield* query(
      client,
      role[0]?.[0] === true
        ? `alter role spicedb login password ${password} nosuperuser nocreatedb nocreaterole noinherit nobypassrls`
        : `create role spicedb login password ${password} nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
    );

    const database = yield* query(
      client,
      `select pg_catalog.pg_get_userbyid(datdba) as owner
       from pg_catalog.pg_database
       where datname = $1`,
      [configuration.database],
    );
    if (database.length === 0) {
      yield* query(client, 'create database spicedb owner spicedb');
    } else if (database[0]?.[0] !== configuration.user) {
      yield* bootstrapFailure('Existing spicedb database must be owned by the spicedb role');
    }
  });

export const bootstrapSpiceDatabase = (
  connection: Connection,
  configuration: SpiceDbDatabaseBootstrapConfig,
  release: boolean,
  attempt: string | undefined,
  evict: Effect.Effect<void>,
) => {
  const work = bootstrapDatabase(connection, configuration);
  return !release && attempt === undefined
    ? work
    : withMigrationWriter(connection, attempt, 'session', work, evict).pipe(
        Effect.catchTag('MigrationFenceError', () =>
          Effect.fail(bootstrapFailure('Migration writer fence unavailable')),
        ),
      );
};

const run = (release: boolean) =>
  Effect.gen(function* mainEffect() {
    const attempt = yield* Config.option(Config.String('ONTOS_MIGRATION_ATTEMPT'))
      .parse(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))
      .pipe(
        Effect.map(Option.getOrUndefined),
        Effect.mapError(() => bootstrapFailure('Unable to read migration attempt')),
      );
    const configuration = yield* loadRootConfiguration();
    const owner = yield* Scope.fork(yield* Effect.scope, 'sequential');
    const client = yield* connectAdmin(Redacted.make(configuration.adminUrl)).pipe(Scope.provide(owner));
    const connection = yield* client.reserve.pipe(
      Scope.provide(owner),
      Effect.mapError(() => bootstrapFailure('Unable to pin the administrative PostgreSQL connection')),
    );
    yield* bootstrapSpiceDatabase(connection, configuration, release, attempt, Scope.close(owner, Exit.void));
    yield* Console.log('Verified least-privilege PostgreSQL database and role for SpiceDB');
  }).pipe(
    Effect.scoped,
    Effect.tapError((failure) => Console.error(failure.reason)),
  );

const command = Command.make(
  'bootstrap-spicedb-database',
  { release: Flag.Boolean('release').pipe(Flag.withDefault(false)) },
  ({ release }) => run(release),
);
const main = Command.run(command, { version: '1.0.0' }).pipe(Effect.provide(NodeServices.layer));
if (import.meta.main) {
  const exit = await Effect.runPromiseExit(main.pipe(Effect.provide(Reactivity.layer)));
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
