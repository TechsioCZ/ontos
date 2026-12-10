import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { Scope } from 'effect';
import { Context, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';

import type { RuntimeDatabaseConfigValue } from './config.ts';
import { DatabaseConfig, loadDatabaseConnectionPair } from './config.ts';
import { DatabaseConnectionError } from './connection-error.ts';
import { openDatabaseClient } from './database-client.ts';
import type { DatabasePoolSettings } from './pool-configuration.ts';
import { CoreDatabasePool, DATABASE_POOLS, configureDatabasePool, observeDatabasePool } from './pool-configuration.ts';
import { coreRelations } from './schema.ts';
import { verifySessionRoleOnFirstUse } from './session-identity.ts';
import { guardPoolAcquisition, refuseInsideDatabaseTransaction } from './transaction-io-guard.ts';
import type { CoreDatabaseExecutor } from './types.ts';

export { DatabaseConnectionError } from './connection-error.ts';
export {
  CoreDatabasePool,
  DATABASE_POOLS,
  configureDatabasePool,
  observeDatabasePool,
  openDatabasePool,
} from './pool-configuration.ts';
export { OwnerDatabasePool } from './owner-database-pool.ts';
export type { DatabasePoolDeadlines, DatabasePoolSettings } from './pool-configuration.ts';

export class CoreDatabase extends Context.Service<
  CoreDatabase,
  {
    readonly executor: CoreDatabaseExecutor;
  }
>()('@app/core-runtime/db/client/CoreDatabase') {}

/**
 * Every Core client, including private lock sessions, owns its reactivity and guards acquisition. A pooled client
 * may draw from the process-shared pool; a private session always owns its pool, because it holds session state.
 */
export const guardedPgClientLayer = (
  connectionString: Redacted.Redacted,
  session: {
    readonly pool: DatabasePoolSettings;
    readonly pooling: 'pooled' | 'private';
  },
) =>
  Layer.effect(
    PgClient.PgClient,
    Effect.gen(function* guardedPgClient() {
      yield* refuseInsideDatabaseTransaction('pool-acquisition', 'PostgreSQL connection pool');
      const configuration = yield* configureDatabasePool(connectionString, session.pool);
      const reactivity = yield* Reactivity.make;
      // A private session opens its connections on demand and keeps none warm.
      const client = yield* (
        session.pooling === 'pooled'
          ? openDatabaseClient(configuration)
          : PgClient.make({ ...configuration, minConnections: 0 })
      ).pipe(Effect.provideService(Reactivity.Reactivity, reactivity));
      yield* observeDatabasePool(session.pool)(client.poolStats);
      return guardPoolAcquisition(client);
    }),
  );

export const makeCoreDatabase = Effect.fn('Client.makeCoreDatabase')(function* makeDatabase(
  configuration: Pick<RuntimeDatabaseConfigValue, 'connectionString' | 'expectedRole'>,
  pool: DatabasePoolSettings,
): Effect.fn.Return<(typeof CoreDatabase)['Service'], DatabaseConnectionError, Scope.Scope> {
  const context = yield* Layer.build(
    guardedPgClientLayer(Redacted.make(configuration.connectionString), { pool, pooling: 'pooled' }),
  ).pipe(
    Effect.mapError(
      (cause) => new DatabaseConnectionError({ cause, reason: 'Unable to initialize the native PostgreSQL client' }),
    ),
  );
  // Building the database opens no connection; the first use confirms the enrolled session role.
  const client = verifySessionRoleOnFirstUse(Context.get(context, PgClient.PgClient), configuration.expectedRole);
  return {
    // A marked transaction body that would check out a second pooled connection dies instead.
    executor: yield* makeWithDefaults({ relations: coreRelations }).pipe(
      Effect.provideService(PgClient.PgClient, client),
    ),
  };
});

/** A distinct owning Layer prevents admin/runtime clients sharing a memoized database identity. */
export const CoreAdminDatabaseLive = Layer.effect(
  CoreDatabase,
  Effect.gen(function* makeAdministrativeCoreDatabaseService() {
    const configuration = yield* loadDatabaseConnectionPair();
    return yield* makeCoreDatabase(configuration.admin, DATABASE_POOLS.operator);
  }),
);

export const CoreDatabaseLive = Layer.effect(
  CoreDatabase,
  Effect.gen(function* makeCoreDatabaseService() {
    const configuration = yield* DatabaseConfig;
    const pool = yield* CoreDatabasePool;
    return yield* makeCoreDatabase(configuration, pool);
  }),
);
