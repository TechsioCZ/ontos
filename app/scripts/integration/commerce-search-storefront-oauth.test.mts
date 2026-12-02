import { randomBytes, randomUUID } from 'node:crypto';

import { PrincipalResolverLive } from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { eq } from 'drizzle-orm';
import { Clock, Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';

import { AuthConfig } from '../../apps/shell-super-app/api/auth/config.ts';
import { AuthDatabase, makeAuthDatabase } from '../../apps/shell-super-app/api/auth/db/client.ts';
import { user } from '../../apps/shell-super-app/api/auth/db/schema.ts';
import {
  AuthenticationService,
  AuthenticationServiceLive,
  StorefrontOAuthIssuer,
  makeAuthenticationService,
} from '../../apps/shell-super-app/api/auth/service.ts';
import { StorefrontOAuthTransportLive } from '../../apps/shell-super-app/api/auth/storefront-oauth-transport.ts';
import { CoreDatabase, makeCoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../packages/core-runtime/src/db/config.ts';
import type { DatabaseConnectionPair } from '../../packages/core-runtime/src/db/config.ts';
import {
  accessWorkloadBindings,
  coreRelations,
  principalAuthBindings,
  principals,
  tenants,
} from '../../packages/core-runtime/src/db/schema.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../../packages/core-runtime/tests/support/database.ts';

import { expect, it } from 'effect-rstest';

import { PrincipalBindingInactiveError } from '../../packages/core-runtime/src/auth/principal-binding-inactive-error.ts';
import {
  AuthBindingIdSchema,
  PrincipalIdSchema,
  TenantIdSchema,
} from '../../packages/core-runtime/src/auth/external-identity-contracts.ts';
import { resolveStorefrontOAuthClient } from '../../packages/core-runtime/src/auth/storefront-oauth-client-binding.ts';
import { StorefrontProductSearchResponseSchema } from '../../verticals/commerce-search/shared/apis/storefront-product-search.ts';
import { makeNativeSearchIngress } from './fixtures/commerce-search-storefront-oauth/native-hosts.mts';
import { prepareGovernedDiscovery } from './fixtures/commerce-search-storefront-oauth/owner-actions.mts';
import { prepareStorefrontRegistry } from './fixtures/commerce-search-storefront-oauth/registry-facts.mts';
import { runSearchProjectionCycle } from './fixtures/commerce-search-storefront-oauth/worker-cycle.mts';
import { policyFixtureServices } from './support/symmy-c14-policy-fixture.mts';

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const tokenResponse = Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1)),
  expires_at: Schema.Int,
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  scope: Schema.Literal('storefront'),
  token_type: Schema.Literal('Bearer'),
});

const makeStaffRealm = Effect.fn('CommerceSearchStorefrontOAuth.staffRealm')(function* makeStaffRealm(
  isolated?: DatabaseConnectionPair,
) {
  const connections = isolated ?? (yield* loadDatabaseConnectionPair({ envPath: '/dev/null' }));
  const admin = yield* makeTestPgClient(connections.admin.connectionString);
  const core = yield* makeTestDatabaseFromClient(admin, coreRelations);
  const baseUrl = 'https://storefront-oauth-acceptance.invalid';
  const config = {
    baseUrl,
    connectionString: connections.runtime.connectionString,
    secret: randomBytes(32).toString('base64url'),
    secureCookies: true,
    supportUserIds: [],
    trustedOrigins: [baseUrl],
  } satisfies typeof AuthConfig.Service;
  const auth = yield* makeAuthDatabase(config);
  const runtimeCore = yield* makeCoreDatabase(connections.runtime);
  const resolver = PrincipalResolverLive({ authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID }).pipe(
    Layer.provide(Layer.succeed(CoreDatabase, runtimeCore)),
  );
  const dependencies = Layer.merge(Layer.succeed(AuthDatabase, auth), resolver);
  const fixtureAuthentication = yield* makeAuthenticationService({ allowFixtureSignUp: true }).pipe(
    Effect.provide(dependencies),
    Effect.provideService(AuthConfig, config),
  );
  const tenantId = randomUUID();
  const principalId = randomUUID();
  const bindingId = randomUUID();
  const email = `staff-${principalId}@fixture.invalid`;
  const password = Redacted.make(randomBytes(32).toString('base64url'));
  const supportUserId = yield* fixtureAuthentication.createFixtureUser(email, 'OAuth acceptance operator', password);
  if (isolated === undefined) {
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* cleanStaffRealm() {
        yield* core.delete(principalAuthBindings).where(eq(principalAuthBindings.principalAuthBindingId, bindingId));
        yield* core.delete(principals).where(eq(principals.principalId, principalId));
        yield* core.delete(tenants).where(eq(tenants.tenantId, tenantId));
        yield* auth.executor.delete(user).where(eq(user.id, supportUserId));
      }).pipe(Effect.orDie),
    );
  }
  yield* core.insert(tenants).values({
    defaultLocale: 'en',
    name: 'OAuth acceptance Tenant',
    slug: `oauth-${tenantId}`,
    status: 'active',
    tenantId,
  });
  yield* core.insert(principals).values({
    displayName: 'OAuth acceptance operator',
    kind: 'human',
    principalId,
    status: 'active',
    tenantId,
  });
  yield* core.insert(principalAuthBindings).values({
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    principalAuthBindingId: bindingId,
    principalId,
    provider: 'better_auth',
    providerSubjectId: supportUserId,
    status: 'active',
    subjectType: 'user',
    tenantId,
  });
  const operatorConfig = Layer.succeed(AuthConfig, { ...config, supportUserIds: [supportUserId] });
  const coreLayer = Layer.succeed(CoreDatabase, runtimeCore);
  const authServices = yield* Layer.build(
    AuthenticationServiceLive.pipe(Layer.provide(dependencies), Layer.provide(operatorConfig)),
  );
  const access = AccessDecisionLive.pipe(
    Layer.provide(AccessEnforcementPortsLive),
    Layer.provide(TenantIntentLoaderLive),
    Layer.provide(coreLayer),
    Layer.provide(nodeCryptoLayer),
  );
  const requestDependencies = Layer.mergeAll(Layer.succeedContext(authServices), operatorConfig, coreLayer, access);
  const http = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        StorefrontOAuthTransportLive.pipe(
          HttpRouter.provideRequest(requestDependencies),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    (server) => Effect.promise(server.dispose),
  );
  const request = (path: string, init: RequestInit) =>
    Effect.tryPromise(async () => await http.handler(new Request(new URL(path, baseUrl), init)));
  const authentication = Context.get(authServices, AuthenticationService);
  const issuer = Context.get(authServices, StorefrontOAuthIssuer);
  const operatorSignIn = () => authentication.signIn(email, password, new Headers({ origin: baseUrl }));
  const requestBearer = (clientId: string, clientSecret: Redacted.Redacted) => {
    const basic = Buffer.from(`${clientId}:${Redacted.value(clientSecret)}`).toString('base64');
    return request('/oauth/oauth2/token', {
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: 'storefront' }),
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });
  };
  return {
    admin,
    core,
    issuer,
    operatorSignIn,
    principalId,
    request,
    requestBearer,
    runtimeCore,
    tenantId,
  };
});

const decodeIssuedBearer = (response: Response) =>
  Effect.tryPromise(() => response.text()).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(tokenResponse))),
  );

const ClientCredentials = Schema.Struct({
  authBindingId: AuthBindingIdSchema,
  clientId: Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand('StorefrontOAuthClientId')),
  clientSecret: Schema.String.check(Schema.isMinLength(1)),
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
});

const manageClient =
  (realm: Effect.Success<ReturnType<typeof makeStaffRealm>>, cookie: string) =>
  (
    body:
      | { readonly command: 'provision'; readonly name: string; readonly principalId: string }
      | { readonly clientId: string; readonly command: 'disable' },
  ) =>
    encodeJson(body).pipe(
      Effect.flatMap((json) =>
        realm.request('/oauth/clients', {
          body: json,
          headers: { 'content-type': 'application/json', cookie },
          method: 'POST',
        }),
      ),
    );

it.live(
  'rechecks the current Core service binding and the current provider client for a staff-issued machine bearer',
  () =>
    Effect.scoped(
      Effect.gen(function* storefrontOAuth() {
        const realm = yield* makeStaffRealm();
        const principalId = randomUUID();
        const name = 'Commerce Search acceptance client';
        yield* realm.core.insert(principals).values({
          displayName: name,
          kind: 'service',
          principalId,
          status: 'active',
          tenantId: realm.tenantId,
        });
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* cleanServicePrincipal() {
            yield* realm.core.delete(principalAuthBindings).where(eq(principalAuthBindings.principalId, principalId));
            yield* realm.core.delete(accessWorkloadBindings).where(eq(accessWorkloadBindings.principalId, principalId));
            yield* realm.core.delete(principals).where(eq(principals.principalId, principalId));
          }).pipe(Effect.orDie),
        );
        const operator = yield* realm.operatorSignIn();
        const cookie = operator.setCookieHeaders.map((entry) => entry.split(';', 1)[0]).join('; ');
        expect(cookie).not.toBe('');
        const manage = manageClient(realm, cookie);
        const provision = Effect.gen(function* provisionClient() {
          const registered = yield* manage({ command: 'provision', name, principalId });
          expect(registered.status).toBe(201);
          expect(registered.headers.get('cache-control')).toBe('no-store');
          const client = yield* Effect.tryPromise(() => registered.json()).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ClientCredentials)),
          );
          expect(client.principalId).toBe(principalId);
          expect(client.tenantId).toBe(realm.tenantId);
          // Unlike the support operator above, the machine sends no session cookie or person credentials.
          const issued = yield* realm.requestBearer(client.clientId, Redacted.make(client.clientSecret));
          expect(issued.status).toBe(200);
          const token = yield* decodeIssuedBearer(issued);
          const headers = new Headers({ authorization: `Bearer ${token.access_token}` });
          const introspect = Effect.tryPromise(() => realm.issuer.introspectStorefrontBearer({ headers }));
          const resolveBearer = introspect.pipe(
            Effect.flatMap(({ clientId }) => resolveStorefrontOAuthClient(clientId)),
            Effect.provideService(CoreDatabase, realm.runtimeCore),
          );
          expect(yield* resolveBearer).toMatchObject({
            authBindingId: client.authBindingId,
            principalId,
            principalKind: 'service',
            tenantId: realm.tenantId,
          });
          return { client, headers, introspect, resolveBearer, token };
        });

        const revoked = yield* provision;
        // Set up revocation without disabling the provider client; isolate the persisted Core check.
        yield* realm.core
          .update(principalAuthBindings)
          .set({ bindingRevision: 2, revokedAt: yield* DateTime.nowAsDate, status: 'revoked' })
          .where(eq(principalAuthBindings.principalAuthBindingId, revoked.client.authBindingId));
        expect(yield* revoked.introspect).toEqual({ clientId: revoked.client.clientId });
        expect(Schema.is(PrincipalBindingInactiveError)(yield* Effect.flip(revoked.resolveBearer))).toBe(true);

        const disabled = yield* provision;
        const disable = yield* manage({ clientId: disabled.client.clientId, command: 'disable' });
        expect(disable.status).toBe(204);
        expect(disabled.token.expires_at).toBeGreaterThan(Math.floor((yield* Clock.currentTimeMillis) / 1000));
        const after = yield* Effect.tryPromise(() =>
          realm.issuer.introspectStorefrontBearer({
            asResponse: true,
            headers: disabled.headers,
          }),
        );
        expect(after.status).toBe(401);
        const reissue = yield* realm.requestBearer(
          disabled.client.clientId,
          Redacted.make(disabled.client.clientSecret),
        );
        expect(reissue.status).toBe(401);
      }),
    ),
);

it.live('serves only the visible Product to a Current OAuth storefront and rechecks its binding on every request', () =>
  Effect.scoped(
    Effect.gen(function* storefrontSearchAdmission() {
      const ingress = yield* makeNativeSearchIngress(makeStaffRealm);
      const { realm } = ingress;
      const { admin, tenantId } = realm;
      const principalId = randomUUID();
      const legalEntityId = randomUUID();
      yield* admin`insert into core.principals (tenant_id, principal_id, kind, status, display_name)
        values (${tenantId}, ${principalId}, 'service', 'active', 'Search storefront acceptance')`;
      yield* admin`insert into core.legal_entities
        (tenant_id, legal_entity_id, legal_name, registration_country, registration_number, status)
        values (${tenantId}, ${legalEntityId}, 'Search acceptance seller', 'CZ', ${legalEntityId}, 'active')`;
      const operator = yield* realm.operatorSignIn();
      const cookie = operator.setCookieHeaders.map((entry) => entry.split(';', 1)[0]).join('; ');
      const manage = manageClient(realm, cookie);
      const registered = yield* manage({ command: 'provision', name: 'Search storefront acceptance', principalId });
      expect(registered.status).toBe(201);
      const client = yield* Effect.tryPromise(() => registered.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ClientCredentials)),
      );
      const issuedResponse = yield* realm.requestBearer(client.clientId, Redacted.make(client.clientSecret));
      expect(issuedResponse.status).toBe(200);
      const token = yield* decodeIssuedBearer(issuedResponse);
      const bearer = { authorization: `Bearer ${token.access_token}` };

      const scope = { channel: 'B2C', legalEntityId, storefrontAppId: 'acceptance-shop', tenantId };
      const registry = yield* prepareStorefrontRegistry({
        actorPrincipalId: realm.principalId,
        admin,
        allowedApp: scope.storefrontAppId,
        otherApp: 'other-acceptance-shop',
        principalId,
        tenantId,
      });
      const ownerFacts = yield* prepareGovernedDiscovery(ingress, scope);
      yield* runSearchProjectionCycle(ingress.projectionWorker);
      const rawQuery = '  HoRNÍ   hrNeK  ';
      const search = (headers: Record<string, string>, requestedScope = scope) =>
        encodeJson({ payload: { languageTag: ownerFacts.languageTag, query: rawQuery }, scope: requestedScope }).pipe(
          Effect.flatMap((body) =>
            ingress.search({ body, headers: { ...headers, 'content-type': 'application/json' }, method: 'POST' }),
          ),
        );
      const admitted = yield* search(bearer);
      expect(admitted.status).toBe(200);
      const result = yield* Effect.tryPromise(() => admitted.json()).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(StorefrontProductSearchResponseSchema, { onExcessProperty: 'error' }),
        ),
      );
      expect(result).toEqual({
        products: {
          hits: [{ identity: { kind: 'product', productRef: ownerFacts.permitted }, title: ownerFacts.permittedTitle }],
          state: 'ready',
        },
        state: 'products_only',
      });
      const recorded = yield* admin<{ readonly count: number; readonly evidence: string }>`
        select result_count as count, to_jsonb(e)::text as evidence
        from core.data_access_events e where tenant_id = ${tenantId} and principal_id = ${principalId}
          and serving_module_key = 'commerce.search' and outcome = 'allowed'`;
      expect(recorded.map(({ count }) => count)).toEqual([1]);
      expect(recorded[0]?.evidence).not.toContain(rawQuery);
      expect(recorded[0]?.evidence).not.toContain(ownerFacts.hidden.resourceId);
      for (const diagnostic of ingress.ownerDiagnostics.values()) {
        expect(yield* diagnostic).not.toContain(rawQuery);
      }
      expect((yield* search(bearer, { ...scope, storefrontAppId: 'other-acceptance-shop' })).status).toBe(403);
      expect((yield* search(bearer, { ...scope, tenantId: randomUUID() })).status).toBe(403);
      expect((yield* search(bearer, { ...scope, channel: 'B2B' })).status).toBe(403);
      expect((yield* search({ cookie: Redacted.value(ownerFacts.session.cookie) })).status).toBe(401);
      expect((yield* search({ authorization: `Bearer ${Redacted.value(ingress.legacyKey)}` })).status).toBe(401);

      yield* registry.configure('REVOKED', 1);
      expect((yield* search(bearer)).status).toBe(403);
      expect(
        yield* Effect.tryPromise(() => realm.issuer.introspectStorefrontBearer({ headers: new Headers(bearer) })),
      ).toEqual({ clientId: client.clientId });
      expect((yield* manage({ clientId: client.clientId, command: 'disable' })).status).toBe(204);
      expect(token.expires_at).toBeGreaterThan(Math.floor((yield* Clock.currentTimeMillis) / 1000));
      expect((yield* search(bearer)).status).toBe(401);
    }),
  ).pipe(Effect.provide(policyFixtureServices)),
);
