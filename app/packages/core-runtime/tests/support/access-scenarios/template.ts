import { v1 } from '@authzed/authzed-node';
import { PgClient } from '@effect/sql-pg';
import { Context, Effect, Layer, Redacted } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { loadDatabaseConnectionPair } from '../../../src/db/config.ts';
import type { LoadDatabaseConnectionPairOptions } from '../../../src/db/config.ts';
import { loadSpiceDbConfig, SpiceDbConfig } from '../../../src/permissions/config.ts';
import { ONTOS_SPICEDB_SCHEMA } from '../../../src/permissions/schema.ts';
import { newSpiceDbGrpcClient } from '../../../src/permissions/spicedb-grpc-rpc.ts';
import { acquireOutlivingCleanup } from '../database.ts';
import { cloneDatabase, createTemplateDatabase, dropDatabase, replacedDatabase } from './database.ts';

/** A native client that stays usable for every cleanup finalizer the scenario registers after it. */
export const acquireScenarioPgClient = (connectionString: string, maxConnections: number) =>
  PgClient.layer({ maxConnections, url: Redacted.make(connectionString) }).pipe(
    Layer.build,
    acquireOutlivingCleanup,
    Effect.map(Context.get(PgClient.PgClient)),
  );

/** Only the suite owns this database. Close the migration pool before PostgreSQL takes any copies. */
const buildTemplate = Effect.fn('AccessScenarios.buildTemplate')(function* buildTemplate(
  options: LoadDatabaseConnectionPairOptions,
) {
  const connections = yield* loadDatabaseConnectionPair(options);
  const crypto = yield* SecureRandom.SecureRandom;
  const server = yield* acquireScenarioPgClient(connections.admin.connectionString, 1);
  const name = `core_template_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  yield* Effect.acquireRelease(server.unsafe(`create database "${name}"`), () => dropDatabase(server, name));
  const initializeTrust = yield* Effect.scoped(
    Effect.gen(function* migrate() {
      const template = yield* acquireScenarioPgClient(replacedDatabase(connections.admin.connectionString, name), 1);
      const migrations = yield* createTemplateDatabase(template);
      // Replay the reviewed migration's entropy generation, never a sealing key shared between cases.
      const initializers = migrations.filter((sql) => sql.includes('INSERT INTO trust.scope_sealing_keys'));
      const [initialize] = initializers;
      if (initialize === undefined || initializers.length !== 1) {
        return yield* Effect.die('Expected exactly one Core scope sealing key initializer');
      }
      yield* template.unsafe('truncate trust.scope_sealing_keys');
      return initialize;
    }),
  );
  return { connections, initializeTrust, name, server };
});

export class ScenarioTemplate extends Context.Service<
  ScenarioTemplate,
  Effect.Success<ReturnType<typeof buildTemplate>>
>()('@app/core-runtime/tests/support/access-scenarios/template/ScenarioTemplate') {}

export const scenarioTemplateLayer = (options: LoadDatabaseConnectionPairOptions = {}) =>
  Layer.effect(ScenarioTemplate, buildTemplate(options).pipe(Effect.orDie));

/** Install the same schema once, before any isolated tenant projects its own relationships. */
export const projectionScenarioLayer = (options: { readonly envPath?: string } = {}) =>
  Layer.merge(
    scenarioTemplateLayer(options),
    Layer.effect(
      SpiceDbConfig,
      Effect.gen(function* installSchema() {
        const config = yield* loadSpiceDbConfig(options);
        yield* Effect.acquireUseRelease(
          Effect.sync(() => newSpiceDbGrpcClient(config)),
          (client) =>
            Effect.tryPromise(() =>
              client.promises.writeSchema(v1.WriteSchemaRequest.create({ schema: ONTOS_SPICEDB_SCHEMA })),
            ),
          (client) => Effect.sync(() => client.close()),
        );
        return config;
      }).pipe(Effect.orDie),
    ),
  );

/** Case scope owns the clone; close its clients before dropping it, even on failure. */
export const acquireScenarioDatabase = Effect.fn('AccessScenarios.acquireDatabase')(function* acquireDatabase(
  maxConnections: number,
) {
  const { connections, initializeTrust, name, server } = yield* ScenarioTemplate;
  const crypto = yield* SecureRandom.SecureRandom;
  const database = `core_case_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  yield* Effect.acquireRelease(cloneDatabase(server, name, database), () => dropDatabase(server, database));
  const adminUrl = replacedDatabase(connections.admin.connectionString, database);
  const admin = yield* acquireScenarioPgClient(adminUrl, maxConnections);
  yield* admin.unsafe(initializeTrust);
  return { admin, adminUrl, runtimeUrl: replacedDatabase(connections.runtime.connectionString, database) };
}, Effect.orDie);
