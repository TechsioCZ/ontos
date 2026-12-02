// @rstest-environment node

import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { jwt } from 'better-auth/plugins';
import { Effect, Layer, ManagedRuntime, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  STOREFRONT_OAUTH_BASE_PATH,
  STOREFRONT_OAUTH_SCOPE,
  storefrontOAuthProvider,
} from '../../api/auth/storefront-oauth-provider.ts';

const baseURL = 'https://storefront-oauth-provider.invalid';
const endpoint = (path: string) => new URL(`${STOREFRONT_OAUTH_BASE_PATH}${path}`, baseURL);
const staffEmail = 'operator@storefront-oauth-provider.invalid';

const realm = (run: typeof Effect.runPromise) =>
  betterAuth({
    basePath: STOREFRONT_OAUTH_BASE_PATH,
    baseURL,
    database: memoryAdapter({
      account: [],
      jwks: [],
      oauthAccessToken: [],
      oauthClient: [],
      oauthClientAssertion: [],
      oauthClientResource: [],
      oauthConsent: [],
      oauthRefreshToken: [],
      oauthResource: [],
      session: [],
      user: [],
      verification: [],
    }),
    emailAndPassword: { enabled: true },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      ...storefrontOAuthProvider(({ user }) => user?.email === staffEmail, run),
    ],
    secret: `${crypto.randomUUID()}${crypto.randomUUID()}`,
  });

const basicAuthorization = (clientId: string, clientSecret: string) =>
  `Basic ${btoa([clientId, clientSecret].join(':'))}`;
const AccessToken = Schema.Struct({ access_token: Schema.NonEmptyString });

it.effect('native storefront tokens have no session authority and stop working immediately on revoke or disable', () =>
  Effect.scoped(
    Effect.gen(function* exerciseNativeProvider() {
      const runtime = yield* Effect.acquireRelease(
        Effect.sync(() => ManagedRuntime.make(Layer.empty)),
        (current) => Effect.promise(current.dispose),
      );
      yield* Effect.promise(async () => {
        const auth = realm(runtime.runPromise);
        const operator = await auth.api.signUpEmail({
          asResponse: true,
          body: { email: staffEmail, name: 'Operator', password: crypto.randomUUID() },
        });
        const cookie = operator.headers.get('set-cookie')?.split(';')[0];
        if (cookie === undefined) {
          throw new Error('The staff session was not issued');
        }
        const headers = new Headers({ cookie });
        const client = await auth.api.adminCreateOAuthClient({
          body: { grant_types: ['client_credentials'], token_endpoint_auth_method: 'client_secret_basic' },
          headers,
        });
        if (client.client_secret === undefined) {
          throw new Error('The private client secret was not issued');
        }
        const credentials = basicAuthorization(client.client_id, client.client_secret);
        const issue = () =>
          auth.handler(
            new Request(endpoint('/oauth2/token'), {
              body: new URLSearchParams({ grant_type: 'client_credentials', scope: STOREFRONT_OAUTH_SCOPE }),
              headers: { authorization: credentials },
              method: 'POST',
            }),
          );
        const unbound = await issue();
        expect(unbound.status).toBe(400);
        await auth.api.adminUpdateOAuthClient({
          body: { client_id: client.client_id, update: { client_credentials_scopes: [STOREFRONT_OAUTH_SCOPE] } },
          headers,
        });
        const sign = async () => {
          const response = await issue();
          expect(response.status).toBe(200);
          const raw: unknown = await response.json();
          const { access_token: token } = Schema.decodeUnknownSync(AccessToken)(raw);
          expect(raw).toMatchObject({ scope: STOREFRONT_OAUTH_SCOPE, token_type: 'Bearer' });
          expect(raw).not.toHaveProperty('refresh_token');
          expect(raw).not.toHaveProperty('id_token');
          return token;
        };
        const introspect = (token: string) =>
          auth.api.introspectStorefrontBearer({
            asResponse: true,
            headers: new Headers({ authorization: `Bearer ${token}` }),
          });
        const revoked = await sign();
        const active = await introspect(revoked);
        expect(await active.json()).toEqual({ clientId: client.client_id });
        const revoke = await auth.handler(
          new Request(endpoint('/oauth2/revoke'), {
            body: new URLSearchParams({ token: revoked, token_type_hint: 'access_token' }),
            headers: { authorization: credentials },
            method: 'POST',
          }),
        );
        expect(revoke.status).toBe(200);
        const afterRevocation = await introspect(revoked);
        expect(afterRevocation.status).toBe(401);
        const disabled = await sign();
        await auth.api.adminUpdateOAuthClient({
          body: { client_id: client.client_id, update: { disabled: true } },
          headers,
        });
        const afterDisable = await introspect(disabled);
        const reissue = await issue();
        expect(afterDisable.status).toBe(401);
        expect(reissue.status).toBe(401);
      });
    }),
  ),
);
