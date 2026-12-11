import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { Scope } from 'effect';
import { Context, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';

import type { DatabaseConfigValue } from './config.ts';
import { DatabaseConfig } from './config.ts';
import { DatabaseConnectionError } from './connection-error.ts';
import type { DatabasePoolSettings } from './pool-configuration.ts';
import { CoreDatabasePool, configureDatabasePool, observeDatabasePool } from './pool-configuration.ts';
import { coreRelations } from './schema.ts';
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

export const makeCoreDatabase = Effect.fn('Client.makeCoreDatabase')(function* makeDatabase(
  configuration: Pick<DatabaseConfigValue, 'connectionString'>,
  pool: DatabasePoolSettings,
): Effect.fn.Return<(typeof CoreDatabase)['Service'], DatabaseConnectionError, Scope.Scope> {
  const poolConfiguration = yield* configureDatabasePool(Redacted.make(configuration.connectionString), pool);
  const reactivity = yield* Reactivity.make;
  const client = yield* PgClient.make(poolConfiguration).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
    Effect.mapError(
      (cause) => new DatabaseConnectionError({ cause, reason: 'Unable to initialize the native PostgreSQL client' }),
    ),
  );
  yield* observeDatabasePool(pool)(client.poolStats);
  return {
    executor: yield* makeWithDefaults({ relations: coreRelations }).pipe(
      Effect.provideService(PgClient.PgClient, client),
    ),
  };
});

export const CoreDatabaseLive = Layer.effect(
  CoreDatabase,
  Effect.gen(function* makeCoreDatabaseService() {
    const configuration = yield* DatabaseConfig;
    const pool = yield* CoreDatabasePool;
    return yield* makeCoreDatabase(configuration, pool);
  }),
);
