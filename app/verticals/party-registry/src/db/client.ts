import type { DatabasePoolSettings } from '@app/core-runtime';
import {
  DatabaseConfig,
  OwnerDatabasePool,
  configureDatabasePool,
  observeDatabasePool,
  openDatabaseClient,
} from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { Scope } from 'effect';
import { Context, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { PartyDatabaseConnectionError } from './connection-error.ts';
import { partyRelations } from './schema.ts';
import type { PartyDatabaseExecutor } from './types.ts';

export class PartyDatabase extends Context.Service<
  PartyDatabase,
  {
    readonly executor: PartyDatabaseExecutor;
  }
>()('@app/party-registry/db/client/PartyDatabase') {}

const connectionFailure = (cause: unknown): PartyDatabaseConnectionError =>
  new PartyDatabaseConnectionError({
    cause,
    reason: 'Unable to initialize the Party Registry PostgreSQL connection pool',
  });

type ContextServiceContract<Service> =
  Service extends Context.Key<infer _Identifier, infer Contract> ? Contract : never;

export const makePartyDatabase = Effect.fn('Client.makePartyDatabase')(function* makeDatabase(
  configuration: ContextServiceContract<typeof DatabaseConfig>,
  pool: DatabasePoolSettings,
): Effect.fn.Return<ContextServiceContract<typeof PartyDatabase>, PartyDatabaseConnectionError, Scope.Scope> {
  const poolConfiguration = yield* configureDatabasePool(Redacted.make(configuration.connectionString), pool).pipe(
    Effect.mapError((error) => new PartyDatabaseConnectionError({ reason: error.reason })),
  );
  const reactivity = yield* Reactivity.make;
  const client = yield* openDatabaseClient(poolConfiguration).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
    Effect.mapError(connectionFailure),
  );
  yield* observeDatabasePool(pool)(client.poolStats);
  return {
    executor: yield* makeWithDefaults({ relations: partyRelations }).pipe(
      Effect.provideService(PgClient.PgClient, client),
    ),
  };
});

export const PartyDatabaseLive: Layer.Layer<
  PartyDatabase,
  PartyDatabaseConnectionError,
  DatabaseConfig | OwnerDatabasePool
> = Layer.effect(
  PartyDatabase,
  Effect.gen(function* makePartyDatabaseService() {
    const configuration = yield* DatabaseConfig;
    const pool = yield* OwnerDatabasePool;
    return yield* makePartyDatabase(configuration, pool);
  }),
);
