// @rstest-environment node

import { makeEffectDrizzleAuthAdapter } from '@app/better-auth-effect-drizzle/server';
import { PrincipalResolver } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import { expect, it } from 'effect-rstest';

import { AuthConfig } from '../../api/auth/config.ts';
import { AuthDatabase } from '../../api/auth/db/client.ts';
import { authDatabaseSchema, authRelations } from '../../api/auth/db/schema.ts';
import { AuthenticationServiceLive, StorefrontOAuthIssuer } from '../../api/auth/service.ts';
import { controlledAuthConnection, controlledPgClient } from '../support/gateway-delegation-test.ts';
import { makePrincipalResolverDouble } from '../support/identity-service-doubles.ts';

it.effect('mounts the production issuer at the Shell storefront token upstream URL', () =>
  Effect.scoped(
    Effect.gen(function* testTokenMount() {
      const baseUrl = 'https://shell.invalid';
      const controlled = controlledAuthConnection([]);
      const sql = yield* SqlClient.make({
        acquirer: Effect.succeed(controlled.connection),
        compiler: PgClient.makeCompiler(),
        driver: 'controlled-auth-unit',
        spanAttributes: [],
      }).pipe(Effect.provide(Reactivity.layer));
      const pg = Effect.provideService(PgClient.PgClient, controlledPgClient(sql));
      const executor = yield* makeWithDefaults({ relations: authRelations }).pipe(pg);
      const adapter = yield* makeEffectDrizzleAuthAdapter(executor, authDatabaseSchema);
      const ports = Layer.mergeAll(
        Layer.succeed(AuthConfig, {
          baseUrl,
          connectionString: 'postgresql://unused',
          secret: `${crypto.randomUUID()}${crypto.randomUUID()}`,
          secureCookies: true,
          supportUserIds: [],
          trustedOrigins: [baseUrl],
        }),
        Layer.succeed(AuthDatabase, { adapter, executor }),
        Layer.succeed(PrincipalResolver, makePrincipalResolverDouble()),
      );
      const response = yield* Effect.gen(function* dispatchToIssuer() {
        const issuer = yield* StorefrontOAuthIssuer;
        return yield* Effect.promise(() =>
          issuer.handler(
            new Request(new URL('/shell-super-app-api/oauth/oauth2/token', baseUrl), {
              body: new URLSearchParams({ grant_type: 'unsupported' }),
              method: 'POST',
            }),
          ),
        );
      }).pipe(Effect.provide(AuthenticationServiceLive.pipe(Layer.provide(ports))));
      expect(response.status).toBe(400);
      expect(yield* Effect.promise(() => response.json())).toMatchObject({ error: 'unsupported_grant_type' });
      expect(controlled.queries).toEqual([]);
    }),
  ),
);
