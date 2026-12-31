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
import { and, eq, isNull, lte, notExists, sql } from 'drizzle-orm';
import {
  parties,
  partyAliases,
  partyRegisterEnrichment as queue,
  partyOfficialIdentifiers as ids,
  partyRelations,
} from './schema.ts';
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

/** Only the Party worker login reads due rows. The transaction closes before any provider or gateway call. */
export const dueRegisterChecks = (
  database: typeof PartyDatabase.Service,
  tenantId: string,
  register: 'ARES' | 'VIES',
) =>
  database.executor.transaction(
    Effect.fn('PartyDatabase.dueRegisterChecks')(function* due(transaction) {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${tenantId}, true),set_config('ontos.legal_entity_id','',true)`,
        'objects',
      );
      return yield* transaction
        .select({
          partyId: parties.partyId,
          revision: parties.revision,
          register: queue.register,
          identifier: queue.identifier,
          attempts: queue.attempts,
        })
        .from(queue)
        .innerJoin(parties, and(eq(parties.tenantId, queue.tenantId), eq(parties.partyId, queue.partyId)))
        .innerJoin(
          ids,
          and(
            eq(ids.tenantId, queue.tenantId),
            eq(ids.partyId, queue.partyId),
            eq(ids.normalizedValue, queue.identifier),
            eq(ids.identifierTypeKey, register === 'ARES' ? 'ICO' : 'CZ_DIC'),
            eq(ids.isCurrent, true),
          ),
        )
        .where(
          and(
            eq(queue.tenantId, tenantId),
            eq(queue.register, register),
            eq(queue.status, 'pending'),
            lte(queue.nextAttempt, sql`now()`),
            eq(parties.currentType, 'ORGANIZATION'),
            isNull(parties.archivedAt),
            notExists(
              transaction
                .select({ id: partyAliases.aliasPartyId })
                .from(partyAliases)
                .where(and(eq(partyAliases.tenantId, queue.tenantId), eq(partyAliases.aliasPartyId, queue.partyId))),
            ),
          ),
        )
        .orderBy(queue.nextAttempt, queue.partyId)
        .limit(4);
    }),
  );
