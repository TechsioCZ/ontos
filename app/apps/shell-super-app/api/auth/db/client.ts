import {
  EffectDrizzleAuthTransactionHooks,
  makeEffectDrizzleAuthAdapter,
} from '@app/better-auth-effect-drizzle/server';
import type { EffectDrizzleAuthTransaction } from '@app/better-auth-effect-drizzle/server';
import {
  DatabaseConfig,
  SHARED_RUNTIME_IDENTITY,
  acceptPersonInvitationFromTransaction,
  configureDatabasePool,
  DATABASE_POOLS,
  observeDatabasePool,
  openDatabaseClient,
  verifySessionRoleOnFirstUse,
} from '@app/core-runtime';
import type { RuntimeDatabaseConfigValue } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import type { Scope } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { BetterAuthNativeAdapter } from '../better-auth-native-adapter.ts';
import { AuthConfig } from '../config.ts';
import { AuthDatabaseConnectionError } from './connection-error.ts';
import { endConnectedAppsOf, endImpersonationsBy, ownCredential } from './credential-sessions.ts';
import { authDatabaseSchema, authRelations } from './schema.ts';
import type { AuthDatabaseExecutor, BetterAuthDatabaseAdapter } from './types.ts';
import { attributeAuthWrite } from './write-attribution.ts';

export class AuthDatabase extends Context.Service<
  AuthDatabase,
  {
    readonly adapter: BetterAuthDatabaseAdapter;
    readonly executor: AuthDatabaseExecutor;
  }
>()('@app/shell-super-app/api/auth/db/client/AuthDatabase') {}

const connectionFailure = (cause: unknown): AuthDatabaseConnectionError =>
  new AuthDatabaseConnectionError({ cause, reason: 'Unable to initialize the authentication PostgreSQL pool' });

const mapPoolConfigurationError = (error: { readonly reason: string }) =>
  new AuthDatabaseConnectionError({
    reason: `Unable to initialize the authentication PostgreSQL pool: ${error.reason}`,
  });

export const makeAuthDatabase = Effect.fn('AuthDatabase.make')(function* makeDatabase(
  configuration: RuntimeDatabaseConfigValue,
): Effect.fn.Return<(typeof AuthDatabase)['Service'], AuthDatabaseConnectionError, Scope.Scope> {
  const poolConfiguration = yield* configureDatabasePool(
    Redacted.make(configuration.connectionString),
    DATABASE_POOLS.shellAuth,
  ).pipe(Effect.mapError(mapPoolConfigurationError));
  const reactivity = yield* Reactivity.make;
  const pool = yield* openDatabaseClient(poolConfiguration).pipe(
    Effect.provideService(Reactivity.Reactivity, reactivity),
    Effect.mapError(connectionFailure),
  );
  // Building the authentication database opens no connection; the first use confirms the enrolled session role.
  const client = verifySessionRoleOnFirstUse(pool, configuration.expectedRole);
  yield* observeDatabasePool(DATABASE_POOLS.shellAuth)(client.poolStats);
  const executor = yield* makeWithDefaults({ relations: authRelations }).pipe(
    Effect.provideService(PgClient.PgClient, client),
  );
  const adapter = yield* makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema).pipe(
    Effect.provideService(EffectDrizzleAuthTransactionHooks, {
      afterConsume: Effect.fn('AuthDatabase.acceptConsumedInvitation')(function* acceptConsumedInvitation(
        transaction: EffectDrizzleAuthTransaction,
        model: string,
        row: Parameters<(typeof EffectDrizzleAuthTransactionHooks)['Service']['afterConsume']>[2],
      ) {
        if (
          model !== 'verification' ||
          !Schema.is(Schema.String)(row['identifier']) ||
          !row['identifier'].startsWith('reset-password:')
        ) {
          return;
        }
        // Only consumeOne inside the native password transaction reaches this hook. Deletes/cleanup and sign-in do not.
        // Decode no token-bearing field: credentials and invitation secrets must not enter failures or audit evidence.
        const consumed = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            expiresAt: Schema.Date,
            id: Schema.String,
            value: Schema.String,
          }),
        )({ expiresAt: row['expiresAt'], id: row['id'], value: row['value'] });
        yield* ownCredential(transaction, consumed.value);
        yield* endConnectedAppsOf(transaction, consumed.value);
        // Better Auth ends the person's own sessions itself, next in this transaction.
        yield* endImpersonationsBy(transaction, consumed.value);
        yield* acceptPersonInvitationFromTransaction(transaction, {
          expiresAt: consumed.expiresAt,
          providerSubjectId: consumed.value,
          verificationId: consumed.id,
        });
      }, Effect.orDie),
      beforeWrite: attributeAuthWrite,
    }),
  );
  return { adapter, executor };
});

/** Project only the native SDK factory from this request's Auth persistence; never expose its executor. */
export const BetterAuthNativeAdapterLive = Layer.effect(
  BetterAuthNativeAdapter,
  Effect.gen(function* makeBetterAuthNativeAdapter() {
    const database = yield* AuthDatabase;
    return { forOptions: database.adapter };
  }),
);

export const AuthDatabaseLive = Layer.effect(
  AuthDatabase,
  Effect.gen(function* makeAuthDatabaseService() {
    const configuration = yield* AuthConfig;
    return yield* makeAuthDatabase({
      connectionString: configuration.connectionString,
      expectedRole: SHARED_RUNTIME_IDENTITY.role,
    });
  }),
);

/**
 * Opens the authentication database for one caller-named connection and the session role it must verify on first
 * use, for composition roots that already hold a validated runtime connection instead of `AuthConfig`.
 */
export const AuthDatabaseForExpectedRoleLive = (configuration: RuntimeDatabaseConfigValue) =>
  Layer.effect(AuthDatabase, makeAuthDatabase(configuration));

/**
 * Opens the authentication database from the runtime role's `DatabaseConfig` alone, for operator
 * tools such as the schema verifier that never sign sessions and so hold no Better Auth secret.
 */
export const AuthDatabaseFromDatabaseConfigLive = Layer.effect(
  AuthDatabase,
  Effect.gen(function* makeAuthDatabaseFromDatabaseConfig() {
    const configuration = yield* DatabaseConfig;
    return yield* makeAuthDatabase(configuration);
  }),
);
