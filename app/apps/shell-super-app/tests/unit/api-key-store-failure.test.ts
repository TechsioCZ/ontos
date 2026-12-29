import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Layer, Effect, Result } from 'effect';
import { Digest } from 'effect/crypto';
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
/** The real key service over the real Drizzle executor and controlled SQL; no database or network. */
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
  }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));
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
    Effect.provideContext(yield* Layer.build(Digest.layerWebCrypto)),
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

it.effect('answers when a verified key ends, for a mint that happens later', () =>
  Effect.gen(function* keyEnd() {
    const ending = yield* verify([[[true, '1970-01-01 00:01:00+00', 'ending-key']]]);
    expect(ending.result).toMatchObject({ success: { expiresAt: 60_000, providerKeyId: 'ending-key' } });
    const endless = yield* verify([[[true, null, 'endless-key']]]);
    expect(endless.result).toMatchObject({ success: { expiresAt: null, providerKeyId: 'endless-key' } });
  }),
);

it.effect('reports a failed key lookup as an unavailable provider, not an invalid key', () =>
  Effect.gen(function* failedLookup() {
    const { queries, result } = yield* verify([], true);
    expect(queries).toHaveLength(1);
    expect(failureCode(result)).toBe('api_key_provider_unavailable');
  }),
);
