import {
  DatabaseConfig,
  DatabaseConnectionError,
  OwnerDatabasePool,
  configureDatabasePool,
  observeDatabasePool,
  openDatabaseClient,
} from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Layer, Redacted } from 'effect';
import { channelPublicationRelations } from './schema.ts';

/** Core's own connection failure, so a host that runs this module's workers beside others names no new failure. */
const unavailable = <Cause>(cause: Cause) =>
  new DatabaseConnectionError({ cause, reason: 'Channel Publication database initialization failed' });

export type ChannelPublicationDatabaseExecutor = EffectPgDatabase<typeof channelPublicationRelations>;
/** One transaction of the module's own connection. */
export type ChannelPublicationTransaction = Parameters<
  Parameters<ChannelPublicationDatabaseExecutor['transaction']>[0]
>[0];

export class ChannelPublicationDatabase extends Context.Service<
  ChannelPublicationDatabase,
  { readonly executor: ChannelPublicationDatabaseExecutor }
>()('@app/channel-publication/database/client/ChannelPublicationDatabase') {}
export const ChannelPublicationPgClientLive = Layer.effect(
  PgClient.PgClient,
  Effect.gen(function* channelPublicationPgClient() {
    const configuration = yield* DatabaseConfig;
    const pool = yield* OwnerDatabasePool;
    const poolConfiguration = yield* configureDatabasePool(Redacted.make(configuration.connectionString), pool).pipe(
      Effect.mapError(unavailable),
    );
    const client = yield* openDatabaseClient(poolConfiguration).pipe(Effect.mapError(unavailable));
    yield* observeDatabasePool(pool)(client.poolStats);
    return client;
  }),
);
export const ChannelPublicationDatabaseLive = Layer.effect(
  ChannelPublicationDatabase,
  makeWithDefaults({ relations: channelPublicationRelations }).pipe(Effect.map((executor) => ({ executor }))),
);
