import { randomBytes, randomUUID } from 'node:crypto';

import { findPostgresFailure, PrincipalResolverLive } from '@app/core-runtime';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  TenantIntentLoaderLive,
} from '@app/core-runtime/actions/runtime-wiring';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { layer as nodeCryptoLayer } from '@effect/platform-node/NodeCrypto';
import { eq } from 'drizzle-orm';
import { Clock, Config, Context, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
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
import {
  StorefrontProductSearchForbiddenProblemSchema,
  StorefrontProductSearchResponseSchema,
  StorefrontProductSearchUnavailableProblemSchema,
} from '../../verticals/commerce-search/shared/apis/storefront-product-search.ts';
import { extractStorefrontReadFailureStages } from './support/commerce-search-storefront-oauth-diagnostics.mts';
import { makeNativeSearchIngress } from './support/commerce-search-storefront-oauth-native-hosts.mts';
import { prepareGovernedDiscovery } from './support/commerce-search-storefront-oauth-owner-actions.mts';
import { prepareStorefrontRegistry } from './support/commerce-search-storefront-oauth-registry-facts.mts';
import { runSearchProjectionCycle } from './support/commerce-search-storefront-oauth-worker-cycle.mts';
import { policyFixtureServices } from './support/symmy-c14-policy-fixture.mts';

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));

const describeStorefrontSearchRefusal = Effect.fn('CommerceSearchStorefrontOAuth.describeSearchRefusal')(
  function* describeStorefrontSearchRefusal(response: Response) {
    if (response.status !== 403) {
      return '';
    }
    const body = yield* Effect.tryPromise(() => response.text()).pipe(Effect.option);
    if (Option.isNone(body)) {
      return 'Storefront search returned a 403 without a recognized Problem';
    }
    if (body.value.length === 0) {
      return 'Storefront search returned an empty 403';
    }
    const problem = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchForbiddenProblemSchema), {
      onExcessProperty: 'error',
    })(body.value);
    return Option.isSome(problem) && problem.value.type === 'https://ontos.dev/problems/read-forbidden'
      ? 'Storefront search returned the governed read-forbidden Problem'
      : 'Storefront search returned a 403 without a recognized Problem';
  },
);

const checkAssortmentDatabaseIsolation = Effect.fn('CommerceSearchStorefrontOAuth.assortmentDatabaseIsolation')(
  function* checkAssortmentDatabaseIsolation(
    ingress: Effect.Success<ReturnType<typeof makeNativeSearchIngress>>,
    legalEntityId: string,
  ) {
    const { tenantId } = ingress.staff;
    const clone = new URL(ingress.database.runtime.connectionString);
    const assortment = yield* Config.schema(Schema.URLFromString, 'ASSORTMENT_DATABASE_URL');
    assortment.pathname = clone.pathname;
    const shared = yield* makeTestPgClient(clone.href);
    const dedicated = yield* makeTestPgClient(assortment.href);
    const sharedRefusal = yield* Effect.flip(
      shared.withTransaction(
        Effect.gen(function* sharedForgery() {
          yield* shared`select set_config('ontos.tenant_id', ${tenantId}, true)`;
          return yield* shared`select stable_rule_id from assortment.assortment_stable_rules`;
        }),
      ),
    );
    expect(Option.map(findPostgresFailure(sharedRefusal), ({ code }) => code)).toEqual(Option.some('42501'));
    const ownerRefusal = yield* Effect.flip(
      dedicated.withTransaction(
        Effect.gen(function* unsealedForgery() {
          yield* dedicated`select set_config('ontos.tenant_id', ${tenantId}, true)`;
          return yield* dedicated`insert into assortment.assortment_stable_rules
        (tenant_id, stable_code, action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
        values (${tenantId}, 'storefront-unsealed-probe', ${randomUUID()}, ${ingress.staff.principalId},
          ${randomUUID()}, 'scope-probe', 'Must be rejected by sealed row scope')`;
        }),
      ),
    );
    expect(Option.map(findPostgresFailure(ownerRefusal), ({ code }) => code)).toEqual(Option.some('42501'));
    const authority = yield* ingress.shell.issueFixtureSetupGateway({ audience: 'assortment', legalEntityId });
    const foreignId = randomUUID();
    yield* dedicated.withTransaction(
      Effect.gen(function* sealedScopeCannotBeReplaced() {
        yield* dedicated`select * from trust.establish_gateway_scope(${authority.token})`;
        yield* dedicated`select set_config('ontos.tenant_id', ${foreignId}, true), set_config('ontos.legal_entity_id', ${foreignId}, true)`;
        const bindings = yield* dedicated<{ legal_entity_id: string; tenant_id: string }>`
          select tenant_id, legal_entity_id from assortment.assortment_applicability_bindings`;
        expect(bindings.length).toBeGreaterThan(0);
        expect(
          bindings.every((binding) => binding.tenant_id === tenantId && binding.legal_entity_id === legalEntityId),
        ).toBe(true);
        const foreign = yield* dedicated`select 1 from assortment.assortment_applicability_bindings
          where tenant_id = ${foreignId} or legal_entity_id = ${foreignId}`;
        expect(foreign).toEqual([]);
      }),
    );
    const wrongSellerRefusal = yield* Effect.flip(
      dedicated.withTransaction(
        Effect.gen(function* sealedSellerCannotWriteAnotherSeller() {
          yield* dedicated`select * from trust.establish_gateway_scope(${authority.token})`;
          return yield* dedicated`insert into assortment.assortment_applicability_bindings
            (tenant_id, legal_entity_id, rule_revision_id, binding_kind, channel_resource_id, effective_from,
              action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
            select tenant_id, ${foreignId}, rule_revision_id, 'SHARED', channel_resource_id, effective_from,
              action_invocation_id, actor_principal_id, ${randomUUID()}, 'scope-probe', 'Wrong seller must be rejected'
            from assortment.assortment_applicability_bindings limit 1`;
        }),
      ),
    );
    expect(Option.map(findPostgresFailure(wrongSellerRefusal), ({ code }) => code)).toEqual(Option.some('42501'));
    for (const [fixtureMarker, provenance] of [
      ['C14_CANONICAL_V1', 'scope-probe'],
      [null, `internal-c14-assortment:${'1'.repeat(64)}`],
    ] as const) {
      const fixtureRefusal = yield* Effect.flip(
        dedicated.withTransaction(
          Effect.gen(function* sealedSellerCannotMintFixtureBinding() {
            yield* dedicated`select * from trust.establish_gateway_scope(${authority.token})`;
            return yield* dedicated`insert into assortment.assortment_applicability_bindings
              (tenant_id, legal_entity_id, rule_revision_id, binding_kind, fixture_scope_version,
                customer_group_resource_id, channel_resource_id, market_resource_id, storefront_resource_id,
                effective_from, action_invocation_id, actor_principal_id, idempotency_key, provenance_ref, reason)
              select tenant_id, legal_entity_id, rule_revision_id, 'COMMERCE_CUSTOMER_GROUP', ${fixtureMarker},
                ${randomUUID()}, 'B2C', market_resource_id, storefront_resource_id,
                effective_from, action_invocation_id, actor_principal_id, ${randomUUID()}, ${provenance},
                'Fixture binding requires the permit and source fence'
              from assortment.assortment_applicability_bindings
              where market_resource_id is not null and storefront_resource_id is not null limit 1`;
          }),
        ),
      );
      expect(Option.map(findPostgresFailure(fixtureRefusal), ({ code }) => code)).toEqual(Option.some('42501'));
    }
    const invocationRescopeRefusal = yield* Effect.flip(
      dedicated.withTransaction(
        Effect.gen(function* sealedSellerCannotTurnAnInvocationIntoATenantInvocation() {
          yield* dedicated`select * from trust.establish_gateway_scope(${authority.token})`;
          const invocations = yield* dedicated`select i.action_invocation_id from core.action_invocations i
            join assortment.assortment_applicability_bindings b using (action_invocation_id)
            where i.tenant_id = ${tenantId} and i.legal_entity_id = ${legalEntityId}`;
          expect(invocations.length).toBeGreaterThan(0);
          return yield* dedicated`update core.action_invocations set legal_entity_id = null
            where action_invocation_id in (select action_invocation_id from assortment.assortment_applicability_bindings)`;
        }),
      ),
    );
    expect(Option.map(findPostgresFailure(invocationRescopeRefusal), ({ code }) => code)).toEqual(Option.some('42501'));
    const mutationRefusal = yield* Effect.flip(
      dedicated.withTransaction(
        Effect.gen(function* lockedRuleRemainsImmutable() {
          yield* dedicated`select * from trust.establish_gateway_scope(${authority.token})`;
          return yield* dedicated`update assortment.assortment_stable_rules set stable_rule_id = stable_rule_id`;
        }),
      ),
    );
    const mutationCode = Option.getOrNull(Option.map(findPostgresFailure(mutationRefusal), ({ code }) => code));
    expect(['42501', '55000']).toContain(mutationCode);
  },
);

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
      yield* checkAssortmentDatabaseIsolation(ingress, legalEntityId);
      yield* runSearchProjectionCycle({
        ...ingress.projectionWorker,
        admin,
        languageTag: ownerFacts.languageTag,
        requestId: ownerFacts.requestId,
        tenantId,
      });
      const rawQuery = '  HoRNÍ   hrNeK  ';
      const search = (headers: Record<string, string>, requestedScope = scope) =>
        encodeJson({ payload: { languageTag: ownerFacts.languageTag, query: rawQuery }, scope: requestedScope }).pipe(
          Effect.flatMap((body) =>
            ingress.search({ body, headers: { ...headers, 'content-type': 'application/json' }, method: 'POST' }),
          ),
        );
      const correlationId = randomUUID();
      const admitted = yield* search({ ...bearer, 'x-correlation-id': correlationId });
      let refusal = yield* describeStorefrontSearchRefusal(admitted);
      if (admitted.status === 503) {
        const body = yield* Effect.tryPromise(() => admitted.text()).pipe(Effect.option);
        const decodeProblem = Schema.decodeUnknownOption(
          Schema.fromJsonString(StorefrontProductSearchUnavailableProblemSchema),
          { onExcessProperty: 'error' },
        );
        const problem = Option.isSome(body) ? decodeProblem(body.value) : Option.none();
        const stages = new Set<string>();
        for (const [owner, tail] of ingress.ownerDiagnostics) {
          for (const stage of extractStorefrontReadFailureStages(yield* tail, correlationId)) {
            stages.add(`${owner}:${stage}`);
          }
        }
        const kind =
          Option.isSome(problem) && problem.value.type === 'https://ontos.dev/problems/read-unavailable'
            ? 'governed read-unavailable'
            : 'without the declared Search Problem';
        refusal = `Storefront search returned 503 (${kind}); request stages: ${[...stages].join(', ') || 'none'}`;
      }
      expect(admitted.status, refusal).toBe(200);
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
      const readAllowedEvents = admin<{
        readonly code: string;
        readonly count: number;
        readonly evidence: string;
        readonly policy_key: string;
        readonly stage: string;
      }>`
        select outcome_code as code, result_count as count, to_jsonb(e)::text as evidence,
          evidence_policy_key as policy_key, outcome_stage as stage
        from core.data_access_events e where tenant_id = ${tenantId} and principal_id = ${principalId}
          and serving_module_key = 'commerce.search' and outcome = 'allowed'
        order by data_access_event_id`;
      const recorded = yield* readAllowedEvents;
      // Core records the read answer and each dependency call separately, in the same fenced write.
      const answers = recorded.filter(({ code, stage }) => code === 'read_allowed' && stage === 'evidence');
      expect(answers.map(({ count }) => count)).toEqual([1]);
      expect(answers.map(({ policy_key }) => policy_key)).toEqual([
        'commerce.search.api.storefront-product-search.evidence.v1',
      ]);
      expect(
        recorded.every(
          ({ code, stage }) =>
            (code === 'read_allowed' && stage === 'evidence') || (code === 'call_ok' && stage === 'execution'),
        ),
        'Search wrote an unexpected kind of allowed evidence',
      ).toBe(true);
      const allowedEventSnapshot = JSON.stringify(recorded);
      expect(allowedEventSnapshot.includes(rawQuery), 'Allowed event disclosed the raw query').toBe(false);
      expect(
        allowedEventSnapshot.includes(ownerFacts.hidden.resourceId),
        'Allowed event disclosed the hidden Product ID',
      ).toBe(false);
      for (const diagnostic of ingress.ownerDiagnostics.values()) {
        expect((yield* diagnostic).includes(rawQuery), 'Owner diagnostics disclosed the raw query').toBe(false);
      }

      const assertDenied = Effect.fn('CommerceSearchStorefrontOAuth.assertDenied')(function* assertDenied(input: {
        readonly response: Response;
        readonly scenario: string;
        readonly status: 401 | 403;
      }) {
        const { response, scenario, status } = input;
        expect(response.status, scenario).toBe(status);
        const body = yield* Effect.tryPromise(() => response.text()).pipe(Effect.option);
        expect(Option.isSome(body), `${scenario}: denial body could not be read`).toBe(true);
        if (Option.isSome(body)) {
          const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(body.value);
          const decoded = Option.match(parsed, { onNone: () => '', onSome: (json) => JSON.stringify(json) });
          expect(
            body.value.includes(rawQuery) || decoded.includes(rawQuery),
            `${scenario}: denial disclosed the raw query`,
          ).toBe(false);
          expect(
            body.value.includes(ownerFacts.hidden.resourceId) || decoded.includes(ownerFacts.hidden.resourceId),
            `${scenario}: denial disclosed the hidden Product ID`,
          ).toBe(false);
        }
        expect(
          JSON.stringify(yield* readAllowedEvents) === allowedEventSnapshot,
          `${scenario}: allowed events changed`,
        ).toBe(true);
      });
      yield* assertDenied({
        response: yield* search(bearer, { ...scope, storefrontAppId: 'other-acceptance-shop' }),
        scenario: 'other storefront application',
        status: 403,
      });
      yield* assertDenied({
        response: yield* search(bearer, { ...scope, tenantId: randomUUID() }),
        scenario: 'other tenant',
        status: 403,
      });
      yield* assertDenied({
        response: yield* search(bearer, { ...scope, channel: 'B2B' }),
        scenario: 'other channel',
        status: 403,
      });
      yield* assertDenied({
        response: yield* search({ cookie: Redacted.value(ownerFacts.session.cookie) }),
        scenario: 'cookie without bearer',
        status: 401,
      });
      yield* assertDenied({
        response: yield* search({ authorization: `Bearer ${Redacted.value(ingress.legacyKey)}` }),
        scenario: 'legacy API key',
        status: 401,
      });

      yield* registry.configure('REVOKED', 1);
      yield* assertDenied({ response: yield* search(bearer), scenario: 'revoked Registry binding', status: 403 });
      const headers = new Headers(bearer);
      const registryRevokedIntrospection = yield* Effect.tryPromise(() =>
        realm.issuer.introspectStorefrontBearer({ headers }),
      ).pipe(Effect.option);
      expect(
        Option.exists(registryRevokedIntrospection, (identity) => identity.clientId === client.clientId),
        'Registry revocation must not disable the OAuth provider client',
      ).toBe(true);

      expect((yield* manage({ clientId: client.clientId, command: 'disable' })).status).toBe(204);
      const introspection = yield* Effect.tryPromise(() =>
        realm.issuer.introspectStorefrontBearer({ asResponse: true, headers }),
      ).pipe(Effect.option);
      expect(
        introspection.pipe(
          Option.map((response) => response.status),
          Option.getOrUndefined,
        ),
        'Native introspection of a disabled client bearer',
      ).toBe(401);
      const reissue = yield* realm.requestBearer(client.clientId, Redacted.make(client.clientSecret));
      expect(reissue.status, 'Native token issuance for a disabled client').toBe(401);
      const coreResolution = yield* resolveStorefrontOAuthClient(client.clientId).pipe(
        Effect.provideService(CoreDatabase, realm.runtimeCore),
        Effect.flip,
        Effect.option,
      );
      expect(
        Option.exists(coreResolution, Schema.is(PrincipalBindingInactiveError)),
        'Core binding must independently reject the disabled client',
      ).toBe(true);
      yield* assertDenied({ response: yield* search(bearer), scenario: 'disabled OAuth client', status: 401 });
      expect(
        token.expires_at > Math.floor((yield* Clock.currentTimeMillis) / 1000),
        'Disabled bearer must still be unexpired',
      ).toBe(true);
    }),
  ).pipe(Effect.provide(policyFixtureServices)),
);
