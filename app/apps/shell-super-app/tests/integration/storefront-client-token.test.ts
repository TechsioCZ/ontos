import { apiKey } from '@better-auth/api-key';
import { NodeCrypto } from '@effect/platform-node';
import {
  ContextAccessLive,
  DatabaseConfig,
  applicationCompositionContentRevision,
  validateActiveApplicationCompositionSnapshot,
  DATABASE_POOLS,
  CoreDatabasePool,
} from '@app/core-runtime';
import { PrincipalIdSchema, TenantIdSchema } from '@app/core-runtime/access/ids';
import { AuthenticationNamespaceRegistrationSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { CoreDatabase, CoreDatabaseLive } from '@app/core-runtime/db/client';
import {
  AuthenticationNamespaceRegistry,
  TrustedAuthenticationAdmissionService,
  TrustedExternalSubjectAdmissionService,
  externalIdentityFailure,
  makeAuthenticationNamespaceRegistry,
} from '@app/core-runtime/auth/external-identity-admission';
import { makeActiveApplicationCompositionService } from '@app/core-runtime/modules/active-application-composition';
import {
  STAFF_AUTHENTICATION_NAMESPACE_ID,
  staffAuthenticationNamespaceRegistration,
} from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { GatewayContextV2ClaimsSchema, GatewayContextV3ClaimsSchema } from '@app/shared-contracts';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { betterAuth } from 'better-auth';
import { Clock, ConfigProvider, Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { createLocalJWKSet, decodeJwt, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import { inspect } from 'node:util';

import { changeStorefrontClientEnrollment } from '../../../../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import {
  lockApplicationCompositionPublication,
  publishApplicationCompositionAuthority,
} from '../../../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { SessionSubjectInstallation } from '../../api/auth/external-identity-runtime.ts';
import {
  ExternalIdentityHttpConfigurationSchema,
  ExternalIdentityHttpConfigurationService,
} from '../../api/auth/external-identity/index.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { startNativeHttpServer } from '../support/native-http-server.ts';
import { provisionPlatformModuleCredentials } from '../support/platform-module-credentials.ts';

/*
 * The Storefront Client token endpoint (#1417) on the production Shell composition over a real case database and
 * engine, served on a real socket: two Tenants, two Storefront Applications of one Tenant, and the module credential
 * of the Commerce Storefront API edge that presents their tokens.
 */

class StorefrontFixtureFailure extends Schema.TaggedError<StorefrontFixtureFailure>()('StorefrontFixtureFailure', {
  reason: Schema.String,
}) {}

const { apiPrefix } = shellAuthenticationApiContract;
const tokenPath = `${apiPrefix}/auth/oauth2/token`;
const gatewayIssuer = 'https://shell.example.test';
const edgeAppId = 'commerce-storefront-api';
const edgeModuleId = 'commerce.storefront-api';
const ownerAppId = 'party-registry';
const ownerModuleId = 'party.registry';
const customerNamespace = 'test.customer.external.v1';
const authSecret = 'storefront-client-token-integration-secret';
const workloadKey = 'commerce.storefront-client';
/** The second workload a storefront Principal holds: Shell reads the customer's Principal Auth Binding with it. */
const identityProviderWorkloadKey = 'core.identity-provider';
/** The third: the client reads its own binding at Storefront Registry with it. */
const bindingLookupWorkloadKey = 'commerce.storefront-registry.storefront-client';
const registryAppId = 'storefront-registry';
const registryModuleId = 'commerce.storefront-registry';

const ProblemSchema = Schema.Struct({
  detail: Schema.String,
  error: Schema.String,
  status: Schema.Int,
  title: Schema.String,
  type: Schema.String,
});
const TokenResponseSchema = Schema.Struct({
  access_token: Schema.String,
  expires_in: Schema.Literal(300),
  token_type: Schema.Literal('Bearer'),
});
const GatewayResponseSchema = Schema.Struct({ token: Schema.String });

const uuid = Effect.sync(() => globalThis.crypto.randomUUID());

interface ClientKey {
  readonly providerKeyId: string;
  readonly secret: string;
}

interface Actor {
  readonly key: ClientKey;
  readonly principalId: string;
  readonly tenantId: string;
}

interface RegistryBinding {
  readonly sellingLegalEntityIds: readonly string[];
  readonly storefrontAppId: string;
  readonly storefrontApplicationId: string;
}

/** Registry's identity of the registration each Storefront id of this suite names. */
const registrations = new Map<string, string>();
const registrationOf = (storefrontAppId: string): string => {
  const registration = registrations.get(storefrontAppId) ?? globalThis.crypto.randomUUID();
  registrations.set(storefrontAppId, registration);
  return registration;
};

const bindingOf = (actor: Actor, storefrontAppId: string, sellingLegalEntityIds: readonly string[]) =>
  [
    `${actor.tenantId}:${actor.principalId}`,
    { sellingLegalEntityIds, storefrontAppId, storefrontApplicationId: registrationOf(storefrontAppId) },
  ] as const;

const AssertedPrincipalSchema = Schema.Struct({ principalId: PrincipalIdSchema, tenantId: TenantIdSchema });

/**
 * What Storefront Registry answers a client about its own binding. The real answer, behind the real gate, is proved
 * by the composed Storefront suites; here the Shell side is exercised alone, so the Principal is read from the
 * assertion the Shell issued.
 */
const registryStandIn = (bindings: ReadonlyMap<string, RegistryBinding>) => async (request: Request) => {
  const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /u, '');
  const principal = Schema.decodeUnknownSync(AssertedPrincipalSchema)(decodeJwt(token)['principal']);
  const bound = bindings.get(`${principal.tenantId}:${principal.principalId}`);
  return bound === undefined
    ? Response.json({ outcome: 'NOT_BOUND' })
    : Response.json({
        outcome: 'BOUND',
        revision: 1,
        sellingLegalEntityIds: bound.sellingLegalEntityIds,
        storefrontAppId: bound.storefrontAppId,
        storefrontApplicationId: bound.storefrontApplicationId,
      });
};

const clientOf = (actor: Actor) => ({ clientId: actor.principalId, secret: actor.key.secret });

const basicAuthorization = (client: { readonly clientId: string; readonly secret: string }) =>
  Buffer.from(`${client.clientId}:${client.secret}`).toString('base64');

const formRequest = (values: Record<string, string>) => ({ form: values });

/** A body of undeclared length; `fetch` requires `duplex` for a streamed one, which `RequestInit` does not type. */
const streamed = (body: string, headers: Headers): RequestInit & { readonly duplex: 'half' } => ({
  body: new Blob([body]).stream(),
  duplex: 'half',
  headers,
});

/** Real managed API keys, hashed and stored by the same provider the Shell verifies them with. */
const makeKeyFactory = Effect.fn('StorefrontClientToken.keyFactory')(function* makeKeyFactory(
  accessCase: AccessAdminCase,
) {
  const database = yield* makeAuthDatabase(accessCase.databases.admin);
  const auth = betterAuth({
    baseURL: gatewayIssuer,
    database: database.adapter,
    logger: { disabled: true },
    plugins: [apiKey({ rateLimit: { enabled: false }, references: 'user' })],
    secret: authSecret,
  });
  const userId = yield* uuid;
  yield* accessCase.admin
    .unsafe(
      `insert into auth."user" (id, name, email, email_verified, created_at, updated_at)
       values ('${userId}', 'Credential issuer', '${userId}@example.test', true, now(), now())`,
    )
    .pipe(Effect.orDie);

  const issueKey = Effect.fn('StorefrontClientToken.issueKey')(function* issueKey(input: {
    readonly principalId: string;
    readonly tenantId: string;
  }) {
    const created = yield* Effect.promise(
      async () => await auth.api.createApiKey({ body: { name: 'storefront', userId } }),
    );
    yield* accessCase.admin
      .unsafe(
        `insert into core.principal_auth_bindings
           (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider,
            subject_type, provider_subject_id, status)
         values ('${yield* uuid}', '${input.tenantId}', '${input.principalId}',
                 '${STAFF_AUTHENTICATION_NAMESPACE_ID}', 'better_auth', 'api_key', '${created.id}', 'active')`,
      )
      .pipe(Effect.orDie);
    return { providerKeyId: created.id, secret: created.key } satisfies ClientKey;
  });

  const principal = Effect.fn('StorefrontClientToken.principal')(function* principalWithKey(
    tenantId: string,
    kind: 'integration' | 'service',
    workload: 'bound' | 'none',
  ) {
    const principalId = yield* uuid;
    yield* accessCase.admin
      .unsafe(
        `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
         values ('${principalId}', '${tenantId}', '${kind}', 'Storefront fixture', 'active')`,
      )
      .pipe(Effect.orDie);
    if (workload === 'bound') {
      yield* accessCase.admin
        .unsafe(
          `insert into core.access_workload_bindings
             (binding_id, tenant_id, principal_id, workload_key, incarnation, status)
           values (gen_random_uuid(), '${tenantId}', '${principalId}', '${workloadKey}', gen_random_uuid(), 'active'),
                  (gen_random_uuid(), '${tenantId}', '${principalId}', '${identityProviderWorkloadKey}',
                   gen_random_uuid(), 'active'),
                  (gen_random_uuid(), '${tenantId}', '${principalId}', '${bindingLookupWorkloadKey}',
                   gen_random_uuid(), 'active')`,
        )
        .pipe(Effect.orDie);
    }
    return { key: yield* issueKey({ principalId, tenantId }), principalId, tenantId } satisfies Actor;
  });

  return { authDatabase: database, issueKey, principal };
});

const publish = Effect.fn('StorefrontClientToken.publish')(function* publishRelease(
  accessCase: AccessAdminCase,
  registryOrigin: string,
) {
  const base = yield* makeCompositionSnapshot(
    [
      makeModuleContractFixture({ appId: edgeAppId, moduleId: edgeModuleId }),
      makeModuleContractFixture({ appId: ownerAppId, moduleId: ownerModuleId }),
      makeModuleContractFixture({ appId: registryAppId, moduleId: registryModuleId }),
    ],
    600_000,
  );
  // The Registry release is the stand-in below: the Shell reaches it only through its owner release relay.
  const composition = {
    ...base.composition,
    modules: base.composition.modules.map((module) =>
      module.deployment.appId === registryAppId
        ? { ...module, backend: { baseUrl: `${registryOrigin}/`, transport: 'node-http' as const } }
        : module,
    ),
  };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    ...base,
    composition: { ...composition, revision: yield* applicationCompositionContentRevision(composition) },
  });
  const context = yield* Layer.build(
    CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
      Layer.provide(Layer.succeed(DatabaseConfig, accessCase.databases.admin)),
    ),
  );
  yield* Context.get(context, CoreDatabase).executor.transaction(
    Effect.fn('StorefrontClientToken.publishInTransaction')(function* publishInTransaction(transaction) {
      yield* lockApplicationCompositionPublication(transaction);
      return yield* publishApplicationCompositionAuthority(transaction, snapshot);
    }),
  );
  return snapshot;
});

const refusedAdmission = () =>
  Effect.fail(externalIdentityFailure('identity_unavailable', 'No Commerce verification in this fixture'));

/** Everything the Shell logs while the case runs. */
const captureConsole = (lines: string[]) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const originals = (['debug', 'error', 'info', 'log', 'warn'] as const).map(
        (method) => [method, console[method]] as const,
      );
      for (const [method] of originals) {
        console[method] = (...args: readonly unknown[]) => {
          lines.push(inspect(args, { breakLength: Number.POSITIVE_INFINITY, depth: 8, maxStringLength: null }));
        };
      }
      return originals;
    }),
    (originals) =>
      Effect.sync(() => {
        for (const [method, original] of originals) {
          console[method] = original;
        }
      }),
  );

const makeWorld = Effect.fn('StorefrontClientToken.world')(function* makeWorld(accessCase: AccessAdminCase) {
  const keys = yield* makeKeyFactory(accessCase);
  const tenantA = accessCase.tenantId;
  // The case seeds a second, foreign Tenant with its own company.
  const [foreignRow] = yield* accessCase.admin
    .unsafe<{ readonly tenant_id: string }>(`select tenant_id from core.tenants where tenant_id <> '${tenantA}'`)
    .pipe(Effect.orDie);
  const tenantB = foreignRow?.tenant_id ?? '';
  expect(tenantB).not.toBe('');
  const [companyBRow] = yield* accessCase.admin
    .unsafe<{ readonly legal_entity_id: string }>(
      `select legal_entity_id from core.legal_entities where tenant_id = '${tenantB}'`,
    )
    .pipe(Effect.orDie);
  const companyB = companyBRow?.legal_entity_id ?? '';
  const [companyA1 = '', companyA2 = ''] = accessCase.companies;
  for (const tenant of [tenantA, tenantB]) {
    for (const moduleKey of [edgeModuleId, ownerModuleId]) {
      yield* accessCase.admin
        .unsafe(
          `insert into core.tenant_module_states (tenant_module_state_id, tenant_id, module_key, state)
           values (gen_random_uuid(), '${tenant}', '${moduleKey}', 'active') on conflict do nothing`,
        )
        .pipe(Effect.orDie);
    }
  }

  const storefrontA1 = yield* keys.principal(tenantA, 'service', 'bound');
  const storefrontA2 = yield* keys.principal(tenantA, 'service', 'bound');
  const storefrontB = yield* keys.principal(tenantB, 'service', 'bound');
  const unbound = yield* keys.principal(tenantA, 'service', 'bound');
  const noWorkload = yield* keys.principal(tenantA, 'service', 'none');
  const integration = yield* keys.principal(tenantA, 'integration', 'none');
  // A storefront client presenting its own key where a module credential belongs. Only the platform enrols module
  // credentials, so a storefront client's key is never one, and the delegated exchange refuses it as unbound.
  const storefrontModule = yield* keys.principal(tenantA, 'service', 'bound');
  // Registry records whatever Selling Legal Entity ids the operator names; this client's is another Tenant's company.
  const foreignCompany = yield* keys.principal(tenantA, 'service', 'bound');
  // Demo admits a workload as a module call's subject only in the company registered for its active binding (D6, O73),
  // as an operator registers a Storefront Client's selling company. The clients the Registry below binds to one company
  // of their own Tenant are registered for it; the others are refused before any exchange.
  for (const [client, legalEntityId] of [
    [storefrontA1, companyA1],
    [storefrontB, companyB],
  ] as const) {
    yield* accessCase.admin
      .unsafe(
        `insert into core.access_workload_company_bindings
           (company_binding_id, incarnation, tenant_id, workload_binding_id, legal_entity_id, status)
         select gen_random_uuid(), gen_random_uuid(), tenant_id, binding_id, '${legalEntityId}', 'active'
           from core.access_workload_bindings
          where tenant_id = '${client.tenantId}' and principal_id = '${client.principalId}'
            and workload_key = '${workloadKey}' and status = 'active'`,
      )
      .pipe(Effect.orDie);
  }

  const registry = yield* startNativeHttpServer(
    registryStandIn(
      new Map([
        bindingOf(storefrontA1, 'storefront-a1', [companyA1]),
        bindingOf(storefrontA2, 'storefront-a2', [companyA1, companyA2]),
        bindingOf(storefrontB, 'storefront-b', [companyB]),
        bindingOf(noWorkload, 'storefront-no-workload', [companyA1]),
        bindingOf(integration, 'storefront-integration', [companyA1]),
        bindingOf(foreignCompany, 'storefront-foreign-company', [companyB]),
      ]),
    ),
  );
  const snapshot = yield* publish(accessCase, registry.origin);
  const { revision } = snapshot.composition;
  // The edge's and another module's credentials, provisioned by the platform for this release; the Shell derives
  // their bindings from the enrolment.
  const moduleCredentials = yield* provisionPlatformModuleCredentials({
    appIds: [edgeAppId, ownerAppId],
    authDatabase: keys.authDatabase,
    authSecret,
    authUrl: gatewayIssuer,
    databases: accessCase.databases,
    hostId: 'storefront-client-token',
    snapshot,
  });
  const edgeModule: Actor =
    moduleCredentials.get(edgeAppId) ?? (yield* new StorefrontFixtureFailure({ reason: 'No edge module credential' }));
  const otherModule: Actor =
    moduleCredentials.get(ownerAppId) ??
    (yield* new StorefrontFixtureFailure({ reason: 'No module credential of the owner' }));

  const { privateKey, publicKey } = yield* Effect.promise(
    async () => await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
  );
  const [privateJwk, publicJwk] = yield* Effect.promise(
    async () => await Promise.all([exportJWK(privateKey), exportJWK(publicKey)]),
  );
  const jwk = { alg: 'EdDSA', crv: 'Ed25519', kid: 'storefront', kty: 'OKP', use: 'sig', x: publicJwk.x } as const;
  const environment = {
    BETTER_AUTH_SECRET: authSecret,
    BETTER_AUTH_URL: gatewayIssuer,
    DATABASE_URL: accessCase.databases.runtime.connectionString,
    ONTOS_GATEWAY_ISSUER: gatewayIssuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: JSON.stringify({ keys: [jwk] }),
    ONTOS_STOREFRONT_TOKEN_LIMITS: JSON.stringify({
      failedAttemptsPerSource: 5,
      forwardedForHops: 1,
      maxBodyBytes: 512,
      requestsPerSource: 40,
      requestsTotal: 10_000,
      windowSeconds: 600,
    }),
  };

  const configuration = yield* parseGatewayIssuerConfig({
    ONTOS_GATEWAY_ISSUER: gatewayIssuer,
    ONTOS_GATEWAY_PRIVATE_JWK: JSON.stringify({ ...jwk, d: privateJwk.d }),
  });
  const clock = yield* Clock.Clock;
  const issuerLayer = makeGatewayIssuerLayer({
    currentTimeSeconds: clock.currentTimeMillis.pipe(Effect.map((milliseconds) => Math.floor(milliseconds / 1000))),
    generateJti: uuid,
    loadAdmission: Effect.succeed({
      audiences: new Map(
        snapshot.composition.modules.map((module) => [module.deployment.appId, module.deployment.buildMarker] as const),
      ),
      revision,
    }),
    loadConfig: Effect.succeed(configuration),
  }).pipe(Layer.provide(scopeGrantRegistrarLayer()));

  const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  // The customer namespace is registered, so the binding read can answer that no such customer binding exists.
  const namespaces = makeAuthenticationNamespaceRegistry([
    yield* staffAuthenticationNamespaceRegistration(['shell-super-app']),
    yield* Schema.decodeUnknownEffect(AuthenticationNamespaceRegistrationSchema)({
      allowedAudiences: ['shell-super-app', ownerAppId],
      authenticationNamespaceId: customerNamespace,
      provider: 'fixture-provider',
      requiresOperationAdmission: true,
      reservationPrincipalKind: 'human',
      subjectTypes: ['user'],
      trustedAttesterPrincipalIds: [],
    }),
  ]);
  // No browser session is used here, and the production authentication layer would open the environment's database.
  const runtime = makeShellAuthenticationApiRuntime(
    Layer.succeed(AuthenticationService, makeAuthenticationServiceDouble()),
    issuerLayer,
    undefined,
    Effect.succeed(installed),
    false,
    Layer.mergeAll(ContextAccessLive, Layer.succeed(AuthenticationNamespaceRegistry, namespaces)),
    undefined,
    undefined,
    Layer.mergeAll(
      Layer.succeed(SessionSubjectInstallation, { layer: Layer.empty }),
      Layer.succeed(
        ExternalIdentityHttpConfigurationService,
        yield* Schema.decodeUnknownEffect(ExternalIdentityHttpConfigurationSchema)({
          grants: [
            {
              operation: 'gateway-context',
              receivingAudience: 'shell-super-app',
              targetAudience: ownerAppId,
              targetAuthenticationNamespaceId: customerNamespace,
              tenantId: tenantA,
              workloadAuthenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
              workloadPrincipalId: storefrontA1.principalId,
            },
          ],
          providerEndpointAudience: 'shell-super-app',
        }),
      ),
      Layer.succeed(TrustedAuthenticationAdmissionService, { verify: refusedAdmission }),
      Layer.succeed(TrustedExternalSubjectAdmissionService, { admit: refusedAdmission }),
    ),
    undefined,
    makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    accessCase.databases,
  );
  const originalProvider = yield* ConfigProvider.ConfigProvider;
  const handler = yield* Effect.acquireRelease(
    Effect.tryPromise({
      catch: () => new StorefrontFixtureFailure({ reason: 'The Shell API handler could not be created' }),
      try: async () =>
        await createEffectBffTestHandler({
          module: {
            default: defineEffectBff({
              ...runtime,
              layer: runtime.layer.pipe(
                Layer.provideMerge(
                  ConfigProvider.layer(
                    ConfigProvider.fromEnvRecord(environment).pipe(ConfigProvider.orElse(originalProvider)),
                  ),
                ),
              ),
            }),
          },
          prefix: apiPrefix,
        }),
    }),
    (created) => Effect.promise(created.dispose.bind(created)),
  );
  const server = yield* startNativeHttpServer(async (request) => await handler.handler(request));

  const send = (path: string, init: RequestInit) =>
    Effect.promise(async () => {
      const response = await fetch(`${server.origin}${path}`, { method: 'POST', ...init });
      const text = await response.text();
      return { headers: response.headers, status: response.status, text };
    });
  const json = (path: string, headers: Record<string, string>, body: Schema.Json) =>
    send(path, { body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

  let sources = 0;
  /** A fresh source address per call, so the endpoint's limits never carry between unrelated assertions. */
  const freshSource = () => {
    sources += 1;
    return `203.0.113.${sources % 250}.${sources}`;
  };

  const requestToken = (
    client: { readonly clientId: string; readonly secret: string } | undefined,
    options: {
      readonly body?: string;
      readonly chunked?: string;
      readonly contentType?: string;
      readonly form?: Record<string, string>;
      readonly source?: string;
    } = {},
  ) => {
    const headers = new Headers({
      'content-type': options.contentType ?? 'application/x-www-form-urlencoded',
      'x-forwarded-for': `10.0.0.1, ${options.source ?? freshSource()}`,
    });
    if (client !== undefined) {
      headers.set('authorization', `Basic ${basicAuthorization(client)}`);
    }
    const { chunked } = options;
    return send(
      tokenPath,
      chunked === undefined
        ? {
            body: options.body ?? new URLSearchParams(options.form ?? { grant_type: 'client_credentials' }).toString(),
            headers,
          }
        : streamed(chunked, headers),
    );
  };
  const accessTokenOf = Effect.fn('StorefrontClientToken.accessToken')(function* accessTokenOf(
    actor: Actor,
    form: Record<string, string> = {},
  ) {
    const issued = yield* requestToken(clientOf(actor), { form: { grant_type: 'client_credentials', ...form } });
    expect(issued.status, issued.text).toBe(200);
    return (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TokenResponseSchema))(issued.text)).access_token;
  });

  const correlation = { 'x-correlation-id': 'storefront-client-token' };
  const exchange = Effect.fn('StorefrontClientToken.exchange')(function* exchange(
    token: string,
    options: { readonly legalEntityScope?: 'subject' | 'tenant'; readonly module?: Actor } = {},
  ) {
    return yield* json(
      `${apiPrefix}/auth/delegated/gateway-context`,
      { ...correlation, 'x-api-key': (options.module ?? edgeModule).key.secret },
      {
        audience: ownerAppId,
        compositionRevision: revision,
        exchangeId: yield* uuid,
        legalEntityScope: options.legalEntityScope ?? 'subject',
        subject: { _tag: 'Assertion', sourceAssertion: token },
      },
    );
  });
  const apiKeyGateway = (secret: string) =>
    json(
      `${apiPrefix}/auth/api-key/gateway-context`,
      { ...correlation, 'x-api-key': secret },
      { audience: ownerAppId, compositionRevision: revision },
    );
  const externalGateway = (secret: string, extra: Readonly<Record<string, string>>) =>
    json(
      `${apiPrefix}/auth/identity/external/gateway-context`,
      { ...correlation, 'x-api-key': secret },
      {
        audience: ownerAppId,
        authenticationNamespaceId: customerNamespace,
        authenticationRef: 'better-auth-session:customer',
        compositionRevision: revision,
        providerSubjectId: 'customer-subject',
        sessionCredential: 'commerce-portal.session=customer-cookie',
        subjectType: 'user',
        ...extra,
      },
    );

  const verify = (token: string, audience: string) =>
    Effect.promise(
      async () =>
        await jwtVerify(token, createLocalJWKSet({ keys: [{ ...jwk, x: publicJwk.x ?? '' }] }), {
          audience,
          issuer: gatewayIssuer,
        }),
    );
  const sql = (statement: string) => accessCase.admin.unsafe(statement).pipe(Effect.asVoid, Effect.orDie);
  /** Applies one fact change for the duration of `during`, then restores it. */
  const changed = <Value, Failure, Requirements>(
    change: string,
    restore: string,
    during: Effect.Effect<Value, Failure, Requirements>,
  ) =>
    Effect.acquireUseRelease(
      sql(change),
      () => during,
      () => sql(restore),
    );

  return {
    accessTokenOf,
    admin: accessCase.databases.admin,
    apiKeyGateway,
    changed,
    companyA1,
    companyA2,
    companyB,
    edgeModule,
    exchange,
    externalGateway,
    foreignCompany,
    integration,
    keys,
    noWorkload,
    otherModule,
    requestToken,
    revision,
    send,
    sql,
    storefrontA1,
    storefrontA2,
    storefrontB,
    storefrontModule,
    tenantA,
    tenantB,
    unbound,
    verify,
  };
});

type World = Effect.Success<ReturnType<typeof makeWorld>>;
type Answer = Effect.Success<ReturnType<World['requestToken']>>;

const expectRefusal = (answer: Answer, status: number, error: string, cause = error) => {
  expect(
    { status: answer.status, text: answer.text },
    `${cause}: ${answer.status} ${answer.text.slice(0, 200)}`,
  ).toMatchObject({ status });
  expect(answer.headers.get('content-type')).toContain('application/problem+json');
  expect(answer.headers.get('cache-control')).toBe('no-store');
  const problem = Schema.decodeUnknownSync(Schema.fromJsonString(ProblemSchema))(answer.text);
  expect(problem).toMatchObject({ error, status });
};

/** Each Storefront Application gets its own bound token, across two Tenants. */
const issuesBoundTokens = Effect.fn('StorefrontClientToken.issuesBoundTokens')(function* issuesBoundTokensScenario(
  world: World,
) {
  const expectations = [
    [world.storefrontA1, 'storefront-a1', world.companyA1, {}],
    [world.storefrontA2, 'storefront-a2', world.companyA2, { legal_entity_id: world.companyA2 }],
    [world.storefrontB, 'storefront-b', world.companyB, {}],
  ] as const;
  for (const [actor, storefrontAppId, legalEntityId, form] of expectations) {
    const answer = yield* world.requestToken(clientOf(actor), {
      form: {
        grant_type: 'client_credentials',
        // A client-chosen identity is not an input: unknown parameters are ignored.
        storefront_app_id: 'storefront-a2',
        tenant_id: world.tenantB,
        ...form,
      },
    });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TokenResponseSchema))(answer.text);
    expect(Object.keys(JSON.parse(answer.text)).toSorted()).toEqual(['access_token', 'expires_in', 'token_type']);
    const verified = yield* world.verify(body.access_token, edgeAppId);
    const claims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema)(verified.payload);
    expect(claims.tokenUse).toBe('storefront_client_access');
    expect(claims.compositionRevision).toBe(world.revision);
    expect(claims.exp - claims.iat).toBe(300);
    expect(claims.principal).toMatchObject({
      authContextRef: `better-auth-api-key:${actor.key.providerKeyId}`,
      authMethod: 'api_key',
      legalEntityId,
      principalId: actor.principalId,
      tenantId: actor.tenantId,
      trustedStorefrontId: storefrontAppId,
      trustedStorefrontResourceId: registrationOf(storefrontAppId),
    });
  }
});

/** Every unusable credential, request and client is refused, each with its own outcome. */
const refusals = Effect.fn('StorefrontClientToken.refusals')(function* refusalsScenario(world: World) {
  const a1 = clientOf(world.storefrontA1);
  const invalidClient = [
    undefined,
    { clientId: a1.clientId, secret: 'not-a-key-not-a-key-not-a-key-not-a-key' },
    // Application A1's secret presented as application A2, and as another Tenant's client.
    { clientId: world.storefrontA2.principalId, secret: a1.secret },
    { clientId: world.storefrontB.principalId, secret: a1.secret },
  ];
  for (const client of invalidClient) {
    const answer = yield* world.requestToken(client);
    expectRefusal(answer, 401, 'invalid_client');
    expect(answer.headers.get('www-authenticate')).toMatch(/^Basic /u);
  }

  // The provider deletes a key it finds expired, so the expired secret is a second key of the same client.
  const expiring = yield* world.keys.issueKey(world.storefrontA1);
  yield* world.sql(
    `update auth.apikey set expires_at = now() - interval '1 minute' where id = '${expiring.providerKeyId}'`,
  );
  expectRefusal(yield* world.requestToken({ ...a1, secret: expiring.secret }), 401, 'invalid_client');

  const key = `where id = '${world.storefrontA1.key.providerKeyId}'`;
  const binding = `where provider_subject_id = '${world.storefrontA1.key.providerKeyId}'`;
  const credentialChanges = [
    [`update auth.apikey set enabled = false ${key}`, `update auth.apikey set enabled = true ${key}`],
    [
      `update core.principal_auth_bindings set status = 'revoked', revoked_at = now() ${binding}`,
      `update core.principal_auth_bindings set status = 'active', revoked_at = null ${binding}`,
    ],
  ] as const;
  for (const [change, restore] of credentialChanges) {
    yield* world.changed(
      change,
      restore,
      world.requestToken(a1).pipe(Effect.map((answer) => expectRefusal(answer, 401, 'invalid_client'))),
    );
  }

  const grant = { grant_type: 'client_credentials' };
  const requestRefusals = [
    [formRequest({}), 'invalid_request'],
    [formRequest({ grant_type: 'password' }), 'unsupported_grant_type'],
    [formRequest({ ...grant, scope: 'orders' }), 'invalid_scope'],
    [formRequest({ ...grant, client_secret: a1.secret }), 'invalid_request'],
    [formRequest({ ...grant, client_id: world.storefrontA2.principalId }), 'invalid_request'],
    [formRequest({ ...grant, legal_entity_id: world.companyB }), 'invalid_request'],
    [formRequest({ ...grant, legal_entity_id: world.companyA2 }), 'invalid_request'],
    [{ body: 'grant_type=client_credentials&grant_type=client_credentials' }, 'invalid_request'],
    [{ body: JSON.stringify(grant), contentType: 'application/json' }, 'invalid_request'],
    [{ body: `grant_type=client_credentials&pad=${'x'.repeat(600)}` }, 'invalid_request'],
  ] as const;
  for (const [options, error] of requestRefusals) {
    expectRefusal(yield* world.requestToken(a1, options), 400, error, JSON.stringify(options).slice(0, 120));
  }
  // A chunked body declares no length, so the bound is on the bytes read.
  expectRefusal(
    yield* world.requestToken(a1, { chunked: `grant_type=client_credentials&pad=${'x'.repeat(600)}` }),
    400,
    'invalid_request',
  );
  expect((yield* world.requestToken(a1, { chunked: 'grant_type=client_credentials' })).status).toBe(200);
  // Several companies are configured, so the request must choose one.
  expectRefusal(yield* world.requestToken(clientOf(world.storefrontA2)), 400, 'invalid_request');

  for (const actor of [world.unbound, world.noWorkload, world.integration, world.edgeModule]) {
    expectRefusal(yield* world.requestToken(clientOf(actor)), 400, 'unauthorized_client', actor.principalId);
  }
  // Registry does not read Core: a binding that names a company of another Tenant is refused here, at token time.
  expectRefusal(
    yield* world.requestToken(clientOf(world.foreignCompany)),
    400,
    'unauthorized_client',
    'a binding to another Tenant’s company',
  );
  expectRefusal(
    yield* world.requestToken(clientOf(world.foreignCompany), {
      form: { grant_type: 'client_credentials', legal_entity_id: world.companyB },
    }),
    400,
    'unauthorized_client',
    'the foreign company chosen explicitly',
  );

  const principal = `where principal_id = '${world.storefrontA1.principalId}'`;
  const storefrontWorkload = `${principal} and workload_key = '${workloadKey}'`;
  const moduleState = `where tenant_id = '${world.tenantA}' and module_key = '${edgeModuleId}'`;
  const company = `where legal_entity_id = '${world.companyA1}'`;
  const clientChanges = [
    [
      `update core.principals set status = 'disabled' ${principal}`,
      `update core.principals set status = 'active' ${principal}`,
    ],
    [
      `update core.access_workload_bindings set status = 'revoked', revoked_at = now() ${storefrontWorkload}`,
      `update core.access_workload_bindings set status = 'active', revoked_at = null ${storefrontWorkload}`,
    ],
    [
      `update core.tenant_module_states set state = 'suspended' ${moduleState}`,
      `update core.tenant_module_states set state = 'active' ${moduleState}`,
    ],
    [
      `update core.legal_entities set status = 'suspended' ${company}`,
      `update core.legal_entities set status = 'active' ${company}`,
    ],
  ] as const;
  for (const [change, restore] of clientChanges) {
    yield* world.changed(
      change,
      restore,
      world.requestToken(a1).pipe(Effect.map((answer) => expectRefusal(answer, 400, 'unauthorized_client', change))),
    );
  }
  expect((yield* world.requestToken(a1)).status).toBe(200);
});

/** Every exchange of the token rechecks the client and carries its identity unchanged. */
const exchanges = Effect.fn('StorefrontClientToken.exchanges')(function* exchangesScenario(world: World) {
  const token = yield* world.accessTokenOf(world.storefrontA1);
  const delegatedClaims = Effect.fn('StorefrontClientToken.delegated')(function* delegatedClaims(
    presented: string,
    legalEntityScope: 'subject' | 'tenant' = 'subject',
  ) {
    const answer = yield* world.exchange(presented, { legalEntityScope });
    expect(answer.status, answer.text).toBe(200);
    const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayResponseSchema))(answer.text);
    expect(decodeJwt(body.token)).not.toHaveProperty('tokenUse');
    return yield* Schema.decodeUnknownEffect(GatewayContextV3ClaimsSchema)(
      (yield* world.verify(body.token, ownerAppId)).payload,
    );
  });
  const scoped = yield* delegatedClaims(token);
  expect(scoped.act.appId).toBe(edgeAppId);
  expect(scoped.principal).toMatchObject({
    legalEntityId: world.companyA1,
    principalId: world.storefrontA1.principalId,
    tenantId: world.tenantA,
    trustedStorefrontId: 'storefront-a1',
    trustedStorefrontResourceId: registrationOf('storefront-a1'),
  });
  const tenantScoped = yield* delegatedClaims(token, 'tenant');
  expect(tenantScoped.principal.legalEntityId).toBeUndefined();
  expect(tenantScoped.principal.trustedStorefrontId).toBeUndefined();
  expect(tenantScoped.principal.trustedStorefrontResourceId).toBeUndefined();
  const foreign = yield* delegatedClaims(yield* world.accessTokenOf(world.storefrontB));
  expect(foreign.principal).toMatchObject({
    tenantId: world.tenantB,
    trustedStorefrontId: 'storefront-b',
  });

  // The same relay succeeds for an ordinary module and is refused for a storefront client's key.
  const relayable = yield* world.exchange(token);
  const { token: ownerAssertion } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayResponseSchema))(
    relayable.text,
  );
  expect((yield* world.exchange(ownerAssertion, { module: world.otherModule })).status).toBe(200);
  expect((yield* world.exchange(ownerAssertion, { module: world.storefrontModule })).status).toBe(403);

  // Only the edge's module credential presents the edge's token: another module's is a wrong audience.
  expect((yield* world.exchange(token, { module: world.otherModule })).status).toBe(401);

  const key = `where id = '${world.storefrontA1.key.providerKeyId}'`;
  const principal = `where principal_id = '${world.storefrontA1.principalId}'`;
  const storefrontWorkload = `${principal} and workload_key = '${workloadKey}'`;
  const moduleState = `where tenant_id = '${world.tenantA}' and module_key = '${edgeModuleId}'`;
  const nextRequest = [
    [401, `update auth.apikey set enabled = false ${key}`, `update auth.apikey set enabled = true ${key}`],
    [
      401,
      `update auth.apikey set expires_at = now() - interval '1 minute' ${key}`,
      `update auth.apikey set expires_at = null ${key}`,
    ],
    [
      403,
      `update core.principals set status = 'disabled' ${principal}`,
      `update core.principals set status = 'active' ${principal}`,
    ],
    [
      403,
      `update core.access_workload_bindings set status = 'revoked', revoked_at = now() ${storefrontWorkload}`,
      `update core.access_workload_bindings set status = 'active', revoked_at = null ${storefrontWorkload}`,
    ],
    [
      403,
      `update core.tenant_module_states set state = 'suspended' ${moduleState}`,
      `update core.tenant_module_states set state = 'active' ${moduleState}`,
    ],
  ] as const;
  for (const [status, change, restore] of nextRequest) {
    const answer = yield* world.changed(change, restore, world.exchange(token));
    expect(answer.status, change).toBe(status);
  }
  expect((yield* world.exchange(token)).status).toBe(200);

  // The customer route accepts the token only as `channelClient`, with the module credential of the edge.
  const channel = { channelClient: token, legalEntityId: world.companyA1 };
  const edgeSecret = world.edgeModule.key.secret;
  // Admission passes: what remains is that no such customer binding exists.
  expect((yield* world.externalGateway(edgeSecret, channel)).status).toBe(404);
  expect((yield* world.externalGateway(edgeSecret, { channelClient: token })).status).toBe(400);
  expect((yield* world.externalGateway(edgeSecret, { ...channel, legalEntityId: world.companyA2 })).status).toBe(403);
  expect((yield* world.externalGateway(world.otherModule.key.secret, channel)).status).toBe(403);
  expect((yield* world.externalGateway(edgeSecret, { ...channel, channelClient: 'a.b.c' })).status).toBe(401);
  for (const [status, change, restore] of nextRequest) {
    const answer = yield* world.changed(change, restore, world.externalGateway(edgeSecret, channel));
    expect(answer.status, change).toBe(status);
  }

  // The token and its exchanges name no operation, so they need only a readable edge module: it covers the public
  // reads a read-only or deprecated module still serves. The edge's own gate refuses its write routes there.
  for (const state of ['read_only', 'deprecated'] as const) {
    yield* world.changed(
      `update core.tenant_module_states set state = '${state}' ${moduleState}`,
      `update core.tenant_module_states set state = 'active' ${moduleState}`,
      Effect.gen(function* readableState() {
        expect((yield* world.requestToken(clientOf(world.storefrontA1))).status, state).toBe(200);
        expect((yield* world.exchange(token)).status, state).toBe(200);
        expect((yield* world.externalGateway(edgeSecret, channel)).status, state).toBe(404);
      }),
    );
  }
});

/** An outage is unavailable, never an invalid client, and no secret or token is logged. */
const outageAndRedaction = Effect.fn('StorefrontClientToken.outageAndRedaction')(function* outageAndRedactionScenario(
  world: World,
) {
  const lines: string[] = [];
  yield* captureConsole(lines);
  const a1 = clientOf(world.storefrontA1);
  const token = yield* world.accessTokenOf(world.storefrontA1);
  const wrongSecret = 'wrong-secret-wrong-secret-wrong-secret';
  expectRefusal(yield* world.requestToken({ ...a1, secret: wrongSecret }), 401, 'invalid_client');

  const beforeOutages = lines.length;
  const outages = [
    ['alter table auth.apikey rename to apikey_outage', 'alter table auth.apikey_outage rename to apikey'],
    [
      'revoke select on core.access_workload_bindings from ontos_runtime',
      'grant select on core.access_workload_bindings to ontos_runtime',
    ],
  ] as const;
  for (const [change, restore] of outages) {
    yield* world.changed(
      change,
      restore,
      Effect.gen(function* duringOutage() {
        expectRefusal(yield* world.requestToken(a1), 503, 'temporarily_unavailable');
        expect((yield* world.exchange(token)).status).toBe(503);
        expect((yield* world.apiKeyGateway(a1.secret)).status).toBe(503);
      }),
    );
  }

  expect(lines.length).toBeGreaterThan(beforeOutages);
  // Failed attempts are bounded per source before the secret is checked.
  const source = '198.51.100.7';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    expectRefusal(yield* world.requestToken({ ...a1, secret: wrongSecret }, { source }), 401, 'invalid_client');
  }
  const limited = yield* world.requestToken(a1, { source });
  expectRefusal(limited, 429, 'temporarily_unavailable');
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  // Another source is unaffected.
  expect((yield* world.requestToken(a1)).status).toBe(200);

  const everything = lines.join('\n');
  for (const secret of [a1.secret, wrongSecret, token, Buffer.from(`${a1.clientId}:${a1.secret}`).toString('base64')]) {
    expect(everything.includes(secret)).toBe(false);
  }
});

/** A storefront API key is accepted only at the token endpoint, even after its workload is revoked. */
const tokenOnly = Effect.fn('StorefrontClientToken.tokenOnly')(function* tokenOnlyScenario(world: World) {
  const { secret } = world.storefrontA2.key;
  const expectTokenOnly = Effect.gen(function* expectRefusedEverywhere() {
    expect((yield* world.apiKeyGateway(secret)).status).toBe(403);
    expect((yield* world.externalGateway(secret, { legalEntityId: world.companyA1 })).status).toBe(403);
    expect((yield* world.exchange('a.b.c', { module: world.storefrontA2 })).status).toBe(403);
  });
  yield* expectTokenOnly;
  yield* world.sql(
    `update core.access_workload_bindings set status = 'revoked', revoked_at = now()
             where principal_id = '${world.storefrontA2.principalId}'`,
  );
  yield* expectTokenOnly;
  // A service key that never held the workload keeps its direct use.
  const control = yield* world.apiKeyGateway(world.noWorkload.key.secret);
  expect(control.status, control.text).toBe(200);
});

/** Rotation keeps `client_id` and refuses the replaced secret once its binding is revoked. */
const rotation = Effect.fn('StorefrontClientToken.rotation')(function* rotationScenario(world: World) {
  const replacement = yield* world.keys.issueKey(world.storefrontA1);
  const client = (secret: string) => ({ clientId: world.storefrontA1.principalId, secret });
  // Rotation not yet complete: both secrets still authenticate.
  expect((yield* world.requestToken(client(world.storefrontA1.key.secret))).status).toBe(200);
  expect((yield* world.requestToken(client(replacement.secret))).status).toBe(200);
  const oldToken = yield* world.accessTokenOf(world.storefrontA1);

  // `cleanupPending`: Core revoked the old binding, the provider key is still enabled.
  yield* world.sql(
    `update core.principal_auth_bindings set status = 'revoked', revoked_at = now()
             where provider_subject_id = '${world.storefrontA1.key.providerKeyId}'`,
  );
  expectRefusal(yield* world.requestToken(client(world.storefrontA1.key.secret)), 401, 'invalid_client');
  expect((yield* world.requestToken(client(replacement.secret))).status).toBe(200);
  // The token the old secret obtained stops on its next exchange.
  expect((yield* world.exchange(oldToken)).status).toBe(401);
});

/** A new e-shop connected, and ended, by the operator command's own write gets and loses its tokens. */
const operatorEnrollment = Effect.fn('StorefrontClientToken.operatorEnrollment')(function* operatorEnrollmentScenario(
  world: World,
) {
  const shop = world.noWorkload;
  const decision = { operator: 'ops@example.test', principalId: shop.principalId, tenantId: shop.tenantId };
  const context = yield* Layer.build(
    Layer.merge(
      NodeCrypto.layer,
      CoreDatabaseLive.pipe(
        Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
        Layer.provide(Layer.succeed(DatabaseConfig, world.admin)),
      ),
    ),
  );
  const enroll = (command: Parameters<typeof changeStorefrontClientEnrollment>[1]) =>
    changeStorefrontClientEnrollment(Context.get(context, CoreDatabase).executor, command).pipe(
      Effect.provideService(SecureRandom.SecureRandom, Context.get(context, SecureRandom.SecureRandom)),
    );
  // The runbook registers a Principal before it has any key: end the fixture's key first, then issue the shop's own.
  yield* world.sql(
    `update core.principal_auth_bindings set status = 'revoked', revoked_at = now()
             where principal_id = '${shop.principalId}'`,
  );
  yield* enroll({
    ...decision,
    action: 'register',
    identityProvider: true,
    reason: 'A new shop goes live',
    rebindRevoked: false,
  });
  const key = yield* world.keys.issueKey(shop);
  const client = { clientId: shop.principalId, secret: key.secret };
  const issued = yield* world.requestToken(client);
  expect(issued.status, issued.text).toBe(200);
  expect((yield* world.apiKeyGateway(key.secret)).status).toBe(403);

  yield* enroll({ ...decision, action: 'revoke', reason: 'The shop is closed' });
  expectRefusal(yield* world.requestToken(client), 400, 'unauthorized_client');
  expect((yield* world.apiKeyGateway(key.secret)).status).toBe(403);
});

it.layer(Layer.merge(accessAdminTemplateLayer, NodeCrypto.layer), {
  excludeTestServices: true,
  timeout: '240 seconds',
})('the Storefront Client token endpoint', (suite) => {
  // One case database serves every scenario: each bootstrap writes a whole tenant into the in-memory engine.
  suite.effect(
    'binds, refuses, rechecks, redacts, keeps keys token-only and rotates, on one released composition',
    () =>
      withAccessAdminCase((accessCase) =>
        Effect.scoped(
          Effect.gen(function* storefrontClientScenarios() {
            const world = yield* makeWorld(accessCase);
            yield* issuesBoundTokens(world);
            yield* refusals(world);
            yield* exchanges(world);
            yield* Effect.scoped(outageAndRedaction(world));
            // The last three change facts for good.
            yield* tokenOnly(world);
            yield* rotation(world);
            yield* Effect.scoped(operatorEnrollment(world));
          }).pipe(Effect.orDie),
        ),
      ),
    180_000,
  );
});
