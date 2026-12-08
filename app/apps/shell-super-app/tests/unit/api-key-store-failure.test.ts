import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Result } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { expect, it } from 'effect-rstest';

import { makeApiKeyService } from '../../api/auth/api-key-service.ts';
import { AuthConfig } from '../../api/auth/config.ts';
import { AuthDatabase } from '../../api/auth/db/client.ts';
import { authDatabaseSchema, authRelations } from '../../api/auth/db/schema.ts';
import { controlledAuthConnection, controlledPgClient } from '../support/gateway-delegation-test.ts';
import type { DelegationUnitRows } from '../support/gateway-delegation-test.ts';

const rawKey = 'controlled-unit-key-that-no-store-knows-0123456789';
/** One stored, enabled, unlimited key as `auth.apikey` columns in schema order. */
const storedKeyRow = [
  'controlled-key',
  'default',
  null,
  null,
  'controlled-user',
  null,
  'controlled-hash',
  null,
  null,
  null,
  true,
  false,
  null,
  null,
  0,
  null,
  null,
  null,
  '1970-01-01T00:00:00.000Z',
  '1970-01-01T00:00:00.000Z',
  null,
  null,
];

/** The real provider over the real Drizzle adapter and controlled SQL; no database or network. */
const verify = Effect.fn('ApiKeyStoreFailureTest.verify')(function* verify(
  batches: DelegationUnitRows,
  unavailable = false,
) {
  const controlled = controlledAuthConnection(batches, unavailable);
  const sql = yield* SqlClient.make({
    acquirer: Effect.succeed(controlled.connection),
    compiler: PgClient.makeCompiler(),
    driver: 'controlled-auth-unit',
    spanAttributes: [],
  }).pipe(Effect.provide(Reactivity.layer));
  const executor = yield* makeWithDefaults({ relations: authRelations }).pipe(
    Effect.provideService(PgClient.PgClient, controlledPgClient(sql)),
  );
  const adapter = yield* makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema);
  const keys = yield* makeApiKeyService().pipe(
    Effect.provideService(AuthConfig, {
      baseUrl: 'http://localhost:3020',
      connectionString: 'postgresql://unit.invalid/unit',
      secret: 'controlled-unit-secret-0123456789abcdef',
      secureCookies: false,
      supportUserIds: [],
      trustedOrigins: [],
    }),
    Effect.provideService(AuthDatabase, { adapter, executor }),
  );
  const result = yield* keys.verify(rawKey).pipe(Effect.result);
  return { queries: controlled.queries, result };
});

const failureCode = <Success, Failure extends { readonly code: string }>(result: Result.Result<Success, Failure>) =>
  Result.isFailure(result) ? result.failure.code : 'verified';

it.effect('keeps a key the store does not know invalid', () =>
  Effect.gen(function* unknownKey() {
    const { queries, result } = yield* verify([[]]);
    expect(queries).toHaveLength(1);
    expect(failureCode(result)).toBe('api_key_invalid');
  }),
);

it.effect('reports a failed key lookup as an unavailable provider, not an invalid key', () =>
  Effect.gen(function* failedLookup() {
    const { queries, result } = yield* verify([], true);
    expect(queries).toHaveLength(1);
    expect(failureCode(result)).toBe('api_key_provider_unavailable');
  }),
);

it.effect('reports a failed usage write for a known key as an unavailable provider', () =>
  Effect.gen(function* failedWrite() {
    // The controlled connection answers the lookup and refuses every write.
    const { queries, result } = yield* verify([[storedKeyRow]]);
    expect(queries.at(-1)).toMatch(/^update "auth"\."apikey"/u);
    expect(failureCode(result)).toBe('api_key_provider_unavailable');
  }),
);
