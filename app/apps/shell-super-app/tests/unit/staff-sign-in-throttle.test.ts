// @rstest-environment node
import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import { PrincipalResolver } from '@app/core-runtime';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Redacted, Schema } from 'effect';
import { SecureRandom, Digest } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { AuthConfig } from '../../api/auth/config.ts';
import { AuthDatabase } from '../../api/auth/db/client.ts';
import { authDatabaseSchema, authRelations } from '../../api/auth/db/schema.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { shellTestAuthentication } from '../support/shell-authentication.ts';
import { staffSignInDigest } from '../../api/auth/db/staff-sign-in-throttle.ts';
import { InvalidCredentialsError } from '../../api/auth/errors.ts';
import { makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';

const email = 'staff@example.test';
const origin = 'https://shell.example.test';
const secret = Redacted.make('unit-test-only-staff-authentication-secret');

const makeTestAuthentication = Effect.fn('StaffSignInTest.makeAuthentication')(function* makeTestAuthenticationEffect(
  connection: ReturnType<typeof testSqlConnection>,
) {
  const databaseServices = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const executor = yield* makeWithDefaults({ relations: authRelations }).pipe(Effect.provideContext(databaseServices));
  const core = yield* makeWithDefaults({ relations: coreRelations }).pipe(Effect.provideContext(databaseServices));
  const adapter = yield* makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema);
  return yield* shellTestAuthentication({}).pipe(
    Effect.provideContext(yield* Layer.build(Layer.mergeAll(SecureRandom.layerWebCrypto, Digest.layerWebCrypto))),
    Effect.provideService(CoreDatabase, { executor: core }),
    Effect.provideService(AuthConfig, {
      baseUrl: origin,
      connectionString: 'postgresql://unused',
      secret: Redacted.value(secret),
      secureCookies: true,
      supportUserIds: [],
      trustedOrigins: [origin],
    }),
    Effect.provideService(AuthDatabase, { adapter, executor }),
    Effect.provideService(PrincipalResolver, makePrincipalResolverDouble()),
  );
});

it('keys attempted logins by normalized address and deployment secret', () => {
  const digest = staffSignInDigest(email, secret);
  expect(digest).toMatch(/^[a-f0-9]{64}$/u);
  expect(staffSignInDigest(` ${email.toUpperCase()} `, secret)).toBe(digest);
  expect(staffSignInDigest('other@example.test', secret)).not.toBe(digest);
  expect(staffSignInDigest(email, Redacted.make('rotated-test-secret'))).not.toBe(digest);
});

it.effect.each(['spent', 'unavailable'] as const)(
  'stops before Better Auth reads credentials when the shared budget is %s',
  (state) =>
    Effect.gen(function* refusedSignIn() {
      const queries: { readonly params: readonly unknown[]; readonly statement: string }[] = [];
      const connection = testSqlConnection((statement, params) => {
        queries.push({ params, statement });
        return state === 'spent'
          ? Effect.succeed([])
          : Effect.fail(new SqlError({ reason: new ConnectionError({ cause: 'offline', message: 'offline' }) }));
      });
      const authentication = yield* makeTestAuthentication(connection);
      for (const address of ['192.0.2.1', '192.0.2.2']) {
        const headers = new Headers({ 'cf-connecting-ip': address, origin, 'x-forwarded-for': address });
        const failure = yield* Effect.flip(authentication.signIn(email, 'short', headers));
        expect(failure).toMatchObject(
          state === 'spent'
            ? { _tag: 'StaffSignInThrottled', retryAfterSeconds: 60 }
            : { _tag: 'AuthenticationUnavailableError', reason: 'database_unavailable' },
        );
      }
      // Each refusal reserves nothing and leaves one audit row; an unavailable audit never changes the refusal.
      expect(queries.map(({ statement }) => statement.includes('"auth"."staff_sign_in_limits"'))).toEqual([
        true,
        false,
        true,
        false,
      ]);
      expect(queries[1]?.statement).toContain('insert into "auth"."staff_security_events"');
      expect(queries[1]?.params).toContain(
        state === 'spent' ? 'StaffSignInThrottled' : 'AuthenticationUnavailableError',
      );
      for (const { params, statement } of queries) {
        expect(params).toContain(staffSignInDigest(email, secret));
        expect([statement, ...params].join(' ')).not.toMatch(/staff@example|unit-test-only|short|192\.0\.2\./u);
      }
    }),
);

it.effect('admits a short legacy password to Better Auth and charges an unknown login', () =>
  Effect.gen(function* admittedSignIn() {
    const statements: string[] = [];
    const connection = testSqlConnection((statement) => {
      statements.push(statement);
      return Effect.succeed(statements.length === 1 ? [{ window_end: '2026-12-16 12:00:00+00' }] : []);
    });
    const authentication = yield* makeTestAuthentication(connection);
    const failure = yield* Effect.flip(authentication.signIn(email, Redacted.make('short'), new Headers({ origin })));
    expect(Schema.is(InvalidCredentialsError)(failure)).toBe(true);
    expect(statements[0]).toContain('"auth"."staff_sign_in_limits"');
    // Better Auth may consult the provider registry before looking up the user.
    expect(statements.findIndex((statement) => statement.includes('"auth"."user"'))).toBeGreaterThan(0);
    expect(statements.filter((statement) => statement.includes('"auth"."staff_sign_in_limits"'))).toHaveLength(1);
  }),
);
