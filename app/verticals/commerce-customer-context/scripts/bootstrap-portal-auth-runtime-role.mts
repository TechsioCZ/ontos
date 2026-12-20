/// <reference types="node" />

import { NodeServices } from '@effect/platform-node';
import { Command, Flag } from 'effect/cli';
import { PgClient } from '@effect/sql-pg';
import {
  Array as EffectArray,
  Config,
  ConfigProvider,
  Console,
  Effect,
  Exit,
  Option,
  Order,
  Redacted,
  Schema,
} from 'effect';
import { activeTransactionConnection } from 'effect/sql/SqlClient';
import { withMigrationWriter } from '../../../scripts/application-migration-writer-fence.mts';
import { Reactivity } from 'effect/reactivity';
import { getTableName } from 'drizzle-orm';

import type { CommercePortalAuthDatabaseConnectionPair } from './portal-auth-database-config.mts';

import { loadCommercePortalAuthDatabaseConfig } from './portal-auth-database-config.mts';
import { COMMERCE_PORTAL_AUTH_TABLES } from '../src/portal-auth/persistence/portal-auth-tables.ts';

class PortalAuthRuntimeBootstrapError extends Schema.TaggedError<PortalAuthRuntimeBootstrapError>()(
  'PortalAuthRuntimeBootstrapError',
  { reason: Schema.String },
) {}

const failure = (reason: string, cause?: unknown) =>
  Object.defineProperty(new PortalAuthRuntimeBootstrapError({ reason }), 'cause', { value: cause });

const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;
const quoteLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`;

/**
 * The runtime URL is the single source of the provider runtime credential, exactly as
 * `DATABASE_URL` is for `ontos_runtime` and `SPICEDB_DATABASE_PASSWORD` is for `spicedb`.
 */
const runtimePassword = (connectionString: Redacted.Redacted) =>
  Effect.try({
    catch: (cause) => failure('The provider runtime URL must carry a password', cause),
    try: () => {
      const url = new URL(Redacted.value(connectionString));
      return url.searchParams.getAll('password').at(-1) ?? decodeURIComponent(url.password);
    },
  }).pipe(
    Effect.filterOrFail(
      (password) => password.length > 0,
      () => failure('The provider runtime URL must carry a password'),
    ),
  );

const query = <Row extends object>(client: PgClient.PgClient, sql: string, values: readonly string[] = []) =>
  client.unsafe<Row>(sql, values).pipe(Effect.mapError((cause) => failure('Provider privilege query failed', cause)));

const expectedTables = EffectArray.sort(COMMERCE_PORTAL_AUTH_TABLES.map(getTableName), Order.String);
const restrictedLoginRole = `select not rolsuper and not rolbypassrls and not rolcreatedb
               and not rolcreaterole and rolcanlogin as safe from pg_catalog.pg_roles where rolname = $1`;

const validateGrantTarget = Effect.fn('CommercePortalAuthRuntime.validateGrantTarget')(function* validateGrantTarget(
  client: PgClient.PgClient,
  configuration: CommercePortalAuthDatabaseConnectionPair,
) {
  const [identity] = yield* query<{ database: string; role: string; sessionRole: string }>(
    client,
    'select current_database() as database, current_user as role, session_user as "sessionRole"',
  );
  if (
    configuration.admin.user === configuration.runtime.user ||
    configuration.admin.database !== configuration.runtime.database ||
    configuration.admin.host !== configuration.runtime.host ||
    configuration.admin.port !== configuration.runtime.port ||
    identity?.database !== configuration.admin.database ||
    identity.role !== configuration.admin.user ||
    identity.sessionRole !== configuration.admin.user
  ) {
    yield* failure('Provider administrator connection does not match the configured identity');
  }
  const tables = expectedTables;
  const inventory = yield* query<{ name: string }>(
    client,
    `select tablename as name from pg_catalog.pg_tables where schemaname = 'commerce_auth' order by tablename`,
  );
  if (inventory.length !== tables.length || !inventory.every((row, index) => row.name === tables[index])) {
    yield* failure('Provider schema must match its migrated table inventory before granting privileges');
  }
});

const applyCanonicalRuntimeGrants = Effect.fn('CommercePortalAuthRuntime.applyGrants')(function* applyGrants(
  client: PgClient.PgClient,
  configuration: CommercePortalAuthDatabaseConnectionPair,
) {
  const role = quoteIdentifier(configuration.runtime.user);
  const tables = expectedTables;
  yield* query(client, `grant connect on database ${quoteIdentifier(configuration.runtime.database)} to ${role}`);
  yield* query(client, `grant usage on schema commerce_auth to ${role}`);
  for (const table of tables) {
    yield* query(
      client,
      `grant select, insert, update, delete on table commerce_auth.${quoteIdentifier(table)} to ${role}`,
    );
  }
});

/** Grants only to an existing restricted login; never creates or alters a role or its password. */
export const grantCommercePortalAuthRuntimePrivileges = Effect.fn('CommercePortalAuthRuntime.grantExisting')(
  function* grantExistingRuntimePrivileges(
    client: PgClient.PgClient,
    configuration: CommercePortalAuthDatabaseConnectionPair,
  ) {
    yield* client
      .withTransaction(
        Effect.gen(function* grantExistingRuntimeTransaction() {
          yield* validateGrantTarget(client, configuration);
          const [existing] = yield* query<{ safe: boolean }>(client, restrictedLoginRole, [configuration.runtime.user]);
          if (existing === undefined || !existing.safe) {
            yield* failure('The provider runtime role must already be a restricted login role');
          }
          yield* applyCanonicalRuntimeGrants(client, configuration);
        }),
      )
      .pipe(
        Effect.catchTag('SqlError', (cause) => Effect.fail(failure('Provider runtime role transaction failed', cause))),
      );
  },
);

const refused = () => Effect.fail(failure('Portal migration writer refused'));

export const portalReleaseGuard = (release: boolean, attempt?: string) =>
  Effect.gen(function* selectGuard() {
    if ((release || attempt !== undefined) && (attempt === undefined || !/^[0-9a-f]{32}$/u.test(attempt))) {
      return yield* failure('Invalid migration attempt');
    }
    return (
      service: PgClient.PgClient['transactionService'],
      work: Effect.Effect<void, PortalAuthRuntimeBootstrapError>,
    ) =>
      Effect.gen(function* guardTransaction() {
        if (attempt === undefined) {
          return yield* work;
        }
        const pin = yield* Effect.serviceOption(service);
        if (Option.isNone(pin)) {
          return yield* failure('Missing portal writer transaction');
        }
        // Transaction locks end on rollback/commit. The enclosing makeClient scope closes the dedicated wire on failure.
        return yield* withMigrationWriter(
          yield* activeTransactionConnection(pin.value).pipe(Effect.catch(refused)),
          attempt,
          'transaction',
          work,
          Effect.void,
        ).pipe(Effect.catchTag('MigrationFenceError', refused));
      });
  });

const main = (release: boolean) =>
  Effect.scoped(
    Effect.gen(function* bootstrapPortalAuthRuntimeRole() {
      const token = yield* Config.option(Config.Redacted('ONTOS_MIGRATION_ATTEMPT'))
        .parse(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))
        .pipe(Effect.mapError(() => failure('Invalid migration attempt')));
      const guard = yield* portalReleaseGuard(release, Option.isSome(token) ? Redacted.value(token.value) : undefined);
      const configuration = yield* loadCommercePortalAuthDatabaseConfig();
      const client = yield* PgClient.makeClient({ url: configuration.admin.connectionString }).pipe(
        Effect.mapError((cause) => failure('Provider administrator connection failed', cause)),
      );
      yield* validateGrantTarget(client, configuration);
      const role = quoteIdentifier(configuration.runtime.user);
      const password = quoteLiteral(yield* runtimePassword(configuration.runtime.connectionString));
      yield* client
        .withTransaction(
          guard(
            client.transactionService,
            Effect.gen(function* provisionRuntimeRole() {
              // A fresh deployment gets the role; a redeployment re-asserts its restrictions and the
              // credential its runtime URL names. An existing role is inspected before any mutation, so a
              // runtime URL that names a privileged role fails without rewriting that role.
              const [existing] = yield* query<{ safe: boolean }>(client, restrictedLoginRole, [
                configuration.runtime.user,
              ]);
              if (existing !== undefined && !existing.safe) {
                yield* failure('The configured provider runtime role exists but is not a restricted login role');
              }
              yield* query(
                client,
                `${existing === undefined ? 'create' : 'alter'} role ${role} login password ${password}
               nosuperuser nocreatedb nocreaterole noinherit nobypassrls`,
              );
              const [provisioned] = yield* query<{ safe: boolean }>(client, restrictedLoginRole, [
                configuration.runtime.user,
              ]);
              if (provisioned === undefined || !provisioned.safe) {
                yield* failure('The provider runtime role must be a restricted login role');
              }
              yield* applyCanonicalRuntimeGrants(client, configuration);
            }),
          ),
        )
        .pipe(
          Effect.catchTag('SqlError', (cause) =>
            Effect.fail(failure('Provider runtime role transaction failed', cause)),
          ),
        );
      yield* Console.log(
        'Provisioned the provider runtime role and granted it the exact migrated Commerce authentication tables',
      );
    }).pipe(Effect.tapError((failureValue) => Console.error(failureValue.reason))),
  );

if (import.meta.main) {
  const command = Command.make(
    'bootstrap-portal-auth-runtime-role',
    { release: Flag.Boolean('release').pipe(Flag.withDefault(false)) },
    ({ release }) => main(release),
  );
  const exit = await Effect.runPromiseExit(
    Command.run(command, { version: '1.0.0' }).pipe(
      Effect.provide(Reactivity.layer),
      Effect.provide(NodeServices.layer),
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
