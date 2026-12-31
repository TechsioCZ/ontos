import {
  DatabaseConfig,
  OwnerDatabasePool,
  configureDatabasePool,
  observeDatabasePool,
  openDatabaseClient,
} from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import type { EffectPgDatabase } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import { contentRelations } from './schema.ts';

const failureFields = { cause: Schema.optionalKey(Schema.Unknown), reason: Schema.String };
const failureContract = Schema.TaggedStruct('ContentDatabaseUnavailable', failureFields);
export const ContentDatabaseUnavailable = Schema.TaggedError<typeof failureContract.Type>()(
  'ContentDatabaseUnavailable',
  failureFields,
);
const unavailable = <Cause>(cause: Cause) =>
  new ContentDatabaseUnavailable({ cause, reason: 'Content database initialization failed' });

export type ContentDatabaseExecutor = EffectPgDatabase<typeof contentRelations>;

export class ContentDatabase extends Context.Service<ContentDatabase, { readonly executor: ContentDatabaseExecutor }>()(
  '@app/content/database/client/ContentDatabase',
) {}
export const ContentPgClientLive = Layer.effect(
  PgClient.PgClient,
  Effect.gen(function* contentPgClient() {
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
export const ContentDatabaseLive = Layer.effect(
  ContentDatabase,
  makeWithDefaults({ relations: contentRelations }).pipe(Effect.map((executor) => ({ executor }))),
);
