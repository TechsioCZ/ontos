import { DatabaseConfig, OwnerDatabasePool, configureDatabasePool, observeDatabasePool } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Layer, Redacted } from 'effect';

import { AvailabilityDatabaseConnectionError } from './connection-error.ts';
import { availabilityRelations } from './schema.ts';

/** Availability's only persistence: the one-use assertion identities of its governed reads. */
export class AvailabilityDatabase extends Context.Service<
  AvailabilityDatabase,
  { readonly executor: EffectPgDatabase<typeof availabilityRelations> }
>()('@app/availability/database/client/AvailabilityDatabase') {}

const connectionFailure = (cause: unknown): AvailabilityDatabaseConnectionError =>
  new AvailabilityDatabaseConnectionError({
    cause,
    reason: 'Unable to initialize the Availability native PostgreSQL client',
  });

export const AvailabilityPgClientLive = Layer.effect(
  PgClient.PgClient,
  Effect.gen(function* makeAvailabilityPgClient() {
    const configuration = yield* DatabaseConfig;
    const pool = yield* OwnerDatabasePool;
    const poolConfiguration = yield* configureDatabasePool(Redacted.make(configuration.connectionString), pool).pipe(
      Effect.mapError((error) => new AvailabilityDatabaseConnectionError({ reason: error.reason })),
    );
    const client = yield* PgClient.make(poolConfiguration).pipe(Effect.mapError(connectionFailure));
    yield* observeDatabasePool(pool)(client.poolStats);
    return client;
  }),
);

export const AvailabilityDatabaseLive = Layer.effect(
  AvailabilityDatabase,
  makeWithDefaults({ relations: availabilityRelations }).pipe(Effect.map((executor) => ({ executor }))),
);
