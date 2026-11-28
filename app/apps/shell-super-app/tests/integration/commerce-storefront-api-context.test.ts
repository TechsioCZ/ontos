import { apiKey } from '@better-auth/api-key';
import {
  ActiveApplicationCompositionSnapshotSchema,
  DatabaseConfig,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  applicationCompositionContentRevision,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { CoreDatabase, CoreDatabaseLive } from '@app/core-runtime/db/client';
import {
  TrustedAuthenticationAdmissionService,
  TrustedExternalSubjectAdmissionService,
  externalIdentityFailure,
} from '@app/core-runtime/auth/external-identity-admission';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { betterAuth } from 'better-auth';
import { Clock, ConfigProvider, Context, Duration, Effect, FileSystem, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpRouter, HttpServer } from 'effect/http';
import { ChildProcess } from 'effect/process';
import { SignJWT, decodeJwt, exportJWK, generateKeyPair, importJWK } from 'jose';
import type { JWTPayload } from 'jose';

import { StorefrontContextResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/context.ts';
import { StorefrontProblemSchema } from '../../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  lockApplicationCompositionPublication,
  publishApplicationCompositionAuthority,
} from '../../../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { deriveOntosModuleDeploymentContract } from '../../../../scripts/generate-ontos-module-contract.mts';
import {
  buildProductOwner,
  c14AppRoot,
  nativePorts,
  startProductOwner,
} from '../../../../scripts/integration/support/symmy-c14-product-runtime.mts';
import { localStorefrontValues } from '../../../../scripts/local-environment-values.mts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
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
import { ModuleApiTransportLive } from '../../src/module-api/transport.ts';
import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { startNativeHttpServer } from '../support/native-http-server.ts';

/*
 * The first Commerce Storefront API route end to end (#1414, #1417, #1419): a token of the production Shell token
 * endpoint, the real edge process, the real Storefront Registry, Customer Context and Market Catalog processes over
 * one isolated case database, with every module-to-module call delegated and relayed through the Shell on loopback.
 */

const edge = 'commerce-storefront-api';
const registry = 'storefront-registry';
const customerContext = 'commerce-customer-context';
const marketCatalog = 'commerce-market-catalog';
const owners = [registry, customerContext, marketCatalog, edge] as const;
type Unit = (typeof owners)[number];
const prefixes = {
  [customerContext]: '/commerce-customer-context-api',
  [edge]: '/commerce-storefront-api-api',
  [marketCatalog]: '/commerce-market-catalog-api',
  [registry]: '/storefront-registry-api',
} as const;
const moduleKeys = [
  'commerce.customer-context',
  'commerce.market-catalog',
  'commerce.storefront-api',
  'commerce.storefront-registry',
];
const gatewayIssuer = 'https://shell.example.test';
const authSecret = 'commerce-storefront-api-context-integration-secret';
const { apiPrefix } = shellAuthenticationApiContract;
const storefrontAppId = 'shop-cz';
const contextPath = '/commerce-storefront-api-api/storefront/v1/context';

const TokenSchema = Schema.fromJsonString(Schema.Struct({ access_token: Schema.String }));
const ContextSchema = Schema.fromJsonString(StorefrontContextResponseSchema);
const ProblemSchema = Schema.fromJsonString(StorefrontProblemSchema);

const uuid = Effect.sync(() => globalThis.crypto.randomUUID());

const refusedAdmission = () =>
  Effect.fail(externalIdentityFailure('identity_unavailable', 'No Commerce verification in this fixture'));

const send = (url: string, init: RequestInit) =>
  Effect.promise(async () => {
    const response = await fetch(url, init);
    return { headers: response.headers, status: response.status, text: await response.text() };
  });

const clientBinding = (
  client: { readonly principalId: string; readonly tenantId: string },
  appId: string,
  company: string,
) => ({
  principalId: client.principalId,
  sellingLegalEntityIds: [company],
  storefrontAppId: appId,
  tenantId: client.tenantId,
});

class ComposedFixtureFailure extends Schema.TaggedError<ComposedFixtureFailure>()('ComposedFixtureFailure', {
  reason: Schema.String,
}) {}

const sqlOf = (accessCase: AccessAdminCase) => (statement: string) =>
  accessCase.admin.unsafe(statement).pipe(Effect.asVoid, Effect.orDie);

/** Owner migrations hold several statements per step, which only the simple query protocol of `psql` accepts. */
const applyMigration = (connectionString: string, file: string) =>
  ChildProcess.make(
    'psql',
    ['-X', '-q', '--single-transaction', '-v', 'ON_ERROR_STOP=1', '-d', connectionString, '-f', file],
    {
      stderr: 'inherit',
      stdout: 'ignore',
    },
  ).pipe(
    Effect.flatMap((child) => child.exitCode),
    Effect.filterOrFail(
      (exit) => Number(exit) === 0,
      () => new ComposedFixtureFailure({ reason: `An owner migration failed: ${file}` }),
    ),
    Effect.scoped,
    Effect.asVoid,
  );

/** The committed owner migrations, applied to the isolated case database only, with the runtime role's grants. */
const migrateOwners = Effect.fn(function* migrateOwners(accessCase: AccessAdminCase) {
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = sqlOf(accessCase);
  for (const [vertical, schema] of [
    [registry, 'storefront_registry'],
    [marketCatalog, 'commerce_market_catalog'],
    [customerContext, 'commerce_customer_context'],
  ] as const) {
    const directory = `${c14AppRoot}/verticals/${vertical}/drizzle`;
    for (const name of (yield* fileSystem.readDirectory(directory)).toSorted()) {
      const migration = `${directory}/${name}/migration.sql`;
      if (yield* fileSystem.exists(migration)) {
        yield* applyMigration(accessCase.databases.admin.connectionString, migration);
      }
    }
    yield* sql(`grant usage on schema ${schema} to ontos_runtime`);
    yield* sql(`grant select, insert, update, delete on all tables in schema ${schema} to ontos_runtime`);
    yield* sql(`grant usage, select on all sequences in schema ${schema} to ontos_runtime`);
    yield* sql(`grant execute on all functions in schema ${schema} to ontos_runtime`);
  }
});

const makeCompositionFor = Effect.fn(function* makeComposition(ports: ReadonlyMap<string, number>) {
  const contracts = yield* Effect.forEach(
    owners,
    (vertical) => deriveOntosModuleDeploymentContract({ vertical, workspaceRoot: c14AppRoot }),
    { concurrency: 2 },
  );
  // The fixture Shell offers exactly the Core capabilities the composed releases require.
  const shellDeployment = { appId: 'shell-super-app' as const, buildMarker: ultramodernDeliveryUnit.buildMarker };
  const base = yield* makeCompositionSnapshot(contracts, Duration.toMillis(Duration.minutes(30)), {
    document: JSON.stringify({
      contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
      coreCapabilities: [
        ...new Map(
          contracts
            .flatMap(({ manifest }) => manifest.requirements?.coreCapabilities ?? [])
            .map((capability) => [capability.id, capability]),
        ).values(),
      ],
      deployment: shellDeployment,
      schemaVersion: '2',
    }),
    receiverDeployment: shellDeployment,
  });
  const composition = {
    ...base.composition,
    modules: base.composition.modules.map((module) => ({
      ...module,
      backend: {
        baseUrl: `http://127.0.0.1:${ports.get(module.deployment.appId) ?? 0}/`,
        transport: 'node-http' as const,
      },
    })),
  };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    ...base,
    composition: { ...composition, revision: yield* applicationCompositionContentRevision(composition) },
  });
  return { contracts, snapshot };
});

const publish = Effect.fn(function* publishRelease(
  accessCase: AccessAdminCase,
  snapshot: ActiveApplicationCompositionSnapshot,
) {
  const context = yield* Layer.build(
    CoreDatabaseLive.pipe(Layer.provide(Layer.succeed(DatabaseConfig, accessCase.databases.admin))),
  );
  yield* Context.get(context, CoreDatabase).executor.transaction(
    Effect.fn(function* publishInTransaction(transaction) {
      yield* lockApplicationCompositionPublication(transaction);
      return yield* publishApplicationCompositionAuthority(transaction, snapshot);
    }),
  );
});

/** Real managed API keys, hashed and stored by the same provider the Shell verifies them with. */
const makePrincipals = Effect.fn(function* makePrincipals(accessCase: AccessAdminCase) {
  const database = yield* makeAuthDatabase({ connectionString: accessCase.databases.admin.connectionString });
  const auth = betterAuth({
    baseURL: gatewayIssuer,
    database: database.adapter,
    logger: { disabled: true },
    plugins: [apiKey({ rateLimit: { enabled: false }, references: 'user' })],
    secret: authSecret,
  });
  const sql = sqlOf(accessCase);
  const userId = yield* uuid;
  yield* sql(
    `insert into auth."user" (id, name, email, email_verified, created_at, updated_at)
     values ('${userId}', 'Credential issuer', '${userId}@example.test', true, now(), now())`,
  );
  return Effect.fn(function* principal(tenantId: string, workload: 'module' | 'storefront') {
    const principalId = yield* uuid;
    yield* sql(
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
       values ('${principalId}', '${tenantId}', 'service', 'D24 fixture', 'active')`,
    );
    if (workload === 'storefront') {
      yield* sql(
        `insert into core.access_workload_bindings (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
         values ('${yield* uuid}', '${yield* uuid}', '${tenantId}', '${principalId}', 'commerce.storefront-client', 'active')`,
      );
    }
    const created = yield* Effect.promise(async () => await auth.api.createApiKey({ body: { name: 'd24', userId } }));
    yield* sql(
      `insert into core.principal_auth_bindings
         (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider,
          subject_type, provider_subject_id, status)
       values ('${yield* uuid}', '${tenantId}', '${principalId}', '${STAFF_AUTHENTICATION_NAMESPACE_ID}',
               'better_auth', 'api_key', '${created.id}', 'active')`,
    );
    return { principalId, providerKeyId: created.id, secret: created.key, tenantId };
  });
});

const seedStorefront = Effect.fn(function* seedStorefront(
  accessCase: AccessAdminCase,
  input: { readonly allowedChannels: string; readonly appId: string; readonly tenantId: string },
) {
  const sql = sqlOf(accessCase);
  const applicationId = yield* uuid;
  yield* sql(
    `insert into storefront_registry.storefront_applications (storefront_application_id, tenant_id, storefront_app_id, current_revision)
     values ('${applicationId}', '${input.tenantId}', '${input.appId}', 1)`,
  );
  yield* sql(
    `insert into storefront_registry.storefront_application_revisions
       (tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle, effective_from, reason,
        action_invocation_id, acting_principal_id)
     values ('${input.tenantId}', '${applicationId}', 1, '${input.allowedChannels}'::jsonb, 'ACTIVE',
             now() - interval '1 day', 'D24 fixture', '${yield* uuid}', '${yield* uuid}')`,
  );
  yield* sql(
    `insert into storefront_registry.storefront_registry_generations (tenant_id, generation, last_action_invocation_id)
     values ('${input.tenantId}', 1, '${yield* uuid}')
     on conflict (tenant_id) do update set generation = storefront_registry.storefront_registry_generations.generation + 1`,
  );
  return applicationId;
});

/** One ACTIVE Market of the company, associated with the Storefront for B2C. */
const seedMarket = Effect.fn(function* seedMarket(
  accessCase: AccessAdminCase,
  input: { readonly sellingLegalEntityId: string; readonly tenantId: string },
) {
  const sql = sqlOf(accessCase);
  const marketId = yield* uuid;
  const definitionId = yield* uuid;
  const associationId = yield* uuid;
  const actor = yield* uuid;
  const { sellingLegalEntityId: seller, tenantId } = input;
  yield* sql(
    `insert into commerce_market_catalog.markets
       (market_id, tenant_id, selling_legal_entity_id, business_code, created_by_action_invocation_id,
        created_by_principal_id, recorded_at)
     values ('${marketId}', '${tenantId}', '${seller}', 'D24_CZ', '${yield* uuid}', '${actor}',
             now() - interval '2 day')`,
  );
  yield* sql(
    `insert into commerce_market_catalog.market_definition_revisions
       (market_definition_revision_id, tenant_id, market_id, selling_legal_entity_id, revision_number, purpose, channels,
        jurisdictions, supported_locales, effective_from, change_reason, action_invocation_id, acting_principal_id, recorded_at)
     values ('${definitionId}', '${tenantId}', '${marketId}', '${seller}', 1, 'D24 composed proof', '["B2C"]'::jsonb,
             '[{"code":"CZ","kind":"COUNTRY"}]'::jsonb, '["cs-CZ"]'::jsonb, now() - interval '2 day', 'D24 fixture',
             '${yield* uuid}', '${actor}', now() - interval '2 day')`,
  );
  yield* sql(
    `update commerce_market_catalog.markets set current_definition_revision_id = '${definitionId}'
     where market_id = '${marketId}'`,
  );
  yield* sql(
    `insert into commerce_market_catalog.market_lifecycle_periods
       (tenant_id, market_id, selling_legal_entity_id, revision_number, lifecycle, effective_from, reason,
        action_invocation_id, acting_principal_id, recorded_at)
     values ('${tenantId}', '${marketId}', '${seller}', 1, 'ACTIVE', now() - interval '2 day', 'D24 fixture',
             '${yield* uuid}', '${actor}', now() - interval '2 day')`,
  );
  yield* sql(
    `insert into commerce_market_catalog.storefront_associations
       (storefront_association_id, tenant_id, selling_legal_entity_id, created_by_action_invocation_id,
        created_by_principal_id, recorded_at)
     values ('${associationId}', '${tenantId}', '${seller}', '${yield* uuid}', '${actor}', now() - interval '2 day')`,
  );
  yield* sql(
    `insert into commerce_market_catalog.storefront_association_revisions
       (tenant_id, storefront_association_id, revision_number, market_id, market_definition_revision_id,
        selling_legal_entity_id, storefront_app_id, channel, effective_from, provenance_kind, provenance_reference,
        reason, action_invocation_id, acting_principal_id, recorded_at)
     values ('${tenantId}', '${associationId}', 1, '${marketId}', '${definitionId}', '${seller}', '${storefrontAppId}',
             'B2C', now() - interval '1 day', 'MIGRATION', 'd24-composed', 'D24 fixture', '${yield* uuid}', '${actor}',
             now() - interval '2 day')`,
  );
  yield* sql(
    `insert into commerce_market_catalog.market_catalog_completeness_generations (tenant_id, generation, last_action_invocation_id)
     values ('${tenantId}', 1, '${yield* uuid}')`,
  );
  return marketId;
});

const makeWorld = Effect.fn(function* makeWorld(accessCase: AccessAdminCase) {
  const sql = sqlOf(accessCase);
  yield* migrateOwners(accessCase);
  const tenantA = accessCase.tenantId;
  const [foreign] = yield* accessCase.admin
    .unsafe<{ readonly legal_entity_id: string; readonly tenant_id: string }>(
      `select tenant_id, legal_entity_id from core.legal_entities where tenant_id <> '${tenantA}' limit 1`,
    )
    .pipe(Effect.orDie);
  const tenantB = foreign?.tenant_id ?? '';
  const companyB = foreign?.legal_entity_id ?? '';
  const [companyA = ''] = accessCase.companies;
  for (const tenant of [tenantA, tenantB]) {
    for (const moduleKey of moduleKeys) {
      yield* sql(
        `insert into core.tenant_module_states (tenant_module_state_id, tenant_id, module_key, state)
         values (gen_random_uuid(), '${tenant}', '${moduleKey}', 'active')
         on conflict (tenant_id, module_key) do update set state = 'active'`,
      );
    }
  }

  const principal = yield* makePrincipals(accessCase);
  const storefront = yield* principal(tenantA, 'storefront');
  const unregistered = yield* principal(tenantA, 'storefront');
  const foreignStorefront = yield* principal(tenantB, 'storefront');
  const edgeModule = yield* principal(tenantA, 'module');
  const customerModule = yield* principal(tenantA, 'module');

  const applicationId = yield* seedStorefront(accessCase, {
    allowedChannels: '["B2C"]',
    appId: storefrontAppId,
    tenantId: tenantA,
  });
  const marketId = yield* seedMarket(accessCase, { sellingLegalEntityId: companyA, tenantId: tenantA });

  const ports = yield* nativePorts(owners);
  const { contracts, snapshot } = yield* makeCompositionFor(ports);
  yield* publish(accessCase, snapshot);
  const { revision } = snapshot.composition;
  const markerOf = (appId: string) =>
    snapshot.composition.modules.find((module) => module.deployment.appId === appId)?.deployment.buildMarker ?? '';

  const { privateKey, publicKey } = yield* Effect.promise(
    async () => await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
  );
  const [privateJwk, publicJwk] = yield* Effect.promise(
    async () => await Promise.all([exportJWK(privateKey), exportJWK(publicKey)]),
  );
  const jwk = { alg: 'EdDSA', crv: 'Ed25519', kid: 'd24', kty: 'OKP', use: 'sig', x: publicJwk.x ?? '' } as const;
  const publicJwks = JSON.stringify({ keys: [jwk] });
  const moduleBinding = (key: { readonly providerKeyId: string }, appId: Unit) => ({
    compositionRevision: revision,
    providerKeyId: key.providerKeyId,
    sourceAppId: appId,
    sourceBuildMarker: markerOf(appId),
  });
  const shellEnvironment = {
    BETTER_AUTH_SECRET: authSecret,
    BETTER_AUTH_URL: gatewayIssuer,
    DATABASE_URL: accessCase.databases.runtime.connectionString,
    ONTOS_GATEWAY_ISSUER: gatewayIssuer,
    ONTOS_GATEWAY_MODULE_BINDINGS: JSON.stringify([
      moduleBinding(edgeModule, edge),
      moduleBinding(customerModule, customerContext),
    ]),
    ONTOS_GATEWAY_PUBLIC_JWKS: publicJwks,
    ONTOS_STOREFRONT_CLIENT_BINDINGS: JSON.stringify([
      clientBinding(storefront, storefrontAppId, companyA),
      clientBinding(unregistered, 'shop-unknown', companyA),
      clientBinding(foreignStorefront, storefrontAppId, companyB),
    ]),
    ONTOS_STOREFRONT_TOKEN_LIMITS: JSON.stringify({
      failedAttemptsPerSource: 100,
      forwardedForHops: 1,
      maxBodyBytes: 512,
      requestsPerSource: 1000,
      requestsTotal: 10_000,
      windowSeconds: 600,
    }),
  };

  const issuerConfiguration = yield* parseGatewayIssuerConfig({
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
    loadConfig: Effect.succeed(issuerConfiguration),
  }).pipe(Layer.provide(scopeGrantRegistrarLayer()));
  const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const composition = makeActiveApplicationCompositionService(Effect.succeed(snapshot));
  const runtime = makeShellAuthenticationApiRuntime(
    Layer.succeed(AuthenticationService, makeAuthenticationServiceDouble()),
    issuerLayer,
    undefined,
    Effect.succeed(installed),
    false,
    undefined,
    undefined,
    undefined,
    Layer.mergeAll(
      Layer.succeed(
        ExternalIdentityHttpConfigurationService,
        yield* Schema.decodeUnknownEffect(ExternalIdentityHttpConfigurationSchema)({
          grants: [],
          providerEndpointAudience: 'shell-super-app',
        }),
      ),
      Layer.succeed(TrustedAuthenticationAdmissionService, { verify: refusedAdmission }),
      Layer.succeed(TrustedExternalSubjectAdmissionService, { admit: refusedAdmission }),
    ),
    undefined,
    composition,
    accessCase.databases,
  );
  const originalProvider = yield* ConfigProvider.ConfigProvider;
  const handler = yield* Effect.acquireRelease(
    Effect.tryPromise({
      catch: () => new ComposedFixtureFailure({ reason: 'The Shell API handler could not be created' }),
      try: async () =>
        await createEffectBffTestHandler({
          module: {
            default: defineEffectBff({
              ...runtime,
              layer: runtime.layer.pipe(
                Layer.provideMerge(
                  ConfigProvider.layer(
                    ConfigProvider.fromEnvRecord(shellEnvironment).pipe(ConfigProvider.orElse(originalProvider)),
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
  const encodedSnapshot = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    snapshot,
  );
  // A delegated base URL of this release resolves only to the Shell's module transport, bound to this composition.
  const moduleTransport = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        ModuleApiTransportLive.pipe(
          Layer.provide(Layer.succeed(ActiveApplicationCompositionService, composition)),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    (router) => Effect.promise(router.dispose.bind(router)),
  );
  const shell = yield* startNativeHttpServer(async (request) => {
    const url = new URL(request.url);
    if (url.pathname === '/composition') {
      return new Response(encodedSnapshot, { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname.startsWith(`${apiPrefix}/module-api/`)) {
      url.pathname = url.pathname.slice(apiPrefix.length);
      return await moduleTransport.handler(new Request(url, request), Context.empty());
    }
    return await handler.handler(request);
  });

  // Each owner composes the real access engine; its connection is the integration environment's own.
  const spiceDb = yield* loadSpiceDbConfig();
  const ownerEnvironment = {
    APP_ENV_PATH: '/dev/null',
    DATABASE_ADMIN_URL: accessCase.databases.admin.connectionString,
    DATABASE_URL: accessCase.databases.runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `${shell.origin}/composition`,
    ONTOS_GATEWAY_ISSUER: gatewayIssuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: publicJwks,
    ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.origin}${apiPrefix}`,
    SPICEDB_CA_CERT: spiceDb.caCertificate ?? '',
    SPICEDB_ENDPOINT: spiceDb.endpoint,
    SPICEDB_PRESHARED_KEY: spiceDb.preSharedKey,
  };
  const { ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits = '' } = localStorefrontValues([]);
  /** Only the two modules that call other modules hold a module credential. */
  const environmentOf = (unit: Unit) => {
    if (unit === edge) {
      return {
        ...ownerEnvironment,
        ONTOS_GATEWAY_MODULE_API_KEY: edgeModule.secret,
        ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits,
      };
    }
    return unit === customerContext
      ? { ...ownerEnvironment, ONTOS_GATEWAY_MODULE_API_KEY: customerModule.secret }
      : ownerEnvironment;
  };
  const processes = new Map<Unit, Effect.Success<ReturnType<typeof startProductOwner>>>();
  for (const unit of owners) {
    const contract = contracts.find(({ deployment }) => deployment.appId === unit);
    const port = ports.get(unit);
    if (contract === undefined || port === undefined) {
      return yield* new ComposedFixtureFailure({ reason: `No release contract of ${unit}` });
    }
    processes.set(
      unit,
      yield* startProductOwner({
        artifacts: yield* buildProductOwner(contract),
        contract,
        environment: environmentOf(unit),
        port,
        prefix: prefixes[unit],
      }),
    );
  }

  const accessToken = Effect.fn(function* accessToken(client: {
    readonly principalId: string;
    readonly secret: string;
  }) {
    const basic = Buffer.from(`${client.principalId}:${client.secret}`).toString('base64');
    const answer = yield* send(`${shell.origin}${apiPrefix}/auth/oauth2/token`, {
      body: 'grant_type=client_credentials',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        'x-forwarded-for': '203.0.113.7',
      },
      method: 'POST',
    });
    expect(answer.status, answer.text).toBe(200);
    return Schema.decodeUnknownSync(TokenSchema)(answer.text).access_token;
  });
  const edgeOrigin = processes.get(edge)?.origin ?? '';
  const context = (
    bearer: string | null,
    options: { readonly channel?: string; readonly headers?: HeadersInit; readonly query?: string } = {},
  ) => {
    const headers = new Headers(options.headers);
    headers.set('ontos-channel', options.channel ?? 'B2C');
    headers.set('x-correlation-id', 'd24-composed');
    if (bearer !== null) {
      headers.set('authorization', `Bearer ${bearer}`);
    }
    return send(`${edgeOrigin}${contextPath}${options.query ?? ''}`, { headers });
  };
  /** A correctly signed assertion of this release that is not an actor-less storefront access token. */
  const signed = (claims: JWTPayload) =>
    Effect.promise(
      async () =>
        await new SignJWT(claims)
          .setProtectedHeader({ alg: 'EdDSA', kid: 'd24', typ: 'JWT' })
          .sign(await importJWK({ ...jwk, d: privateJwk.d ?? '' }, 'EdDSA')),
    );

  return {
    accessToken,
    applicationId,
    companyA,
    context,
    customerModule,
    foreignStorefront,
    markerOf,
    marketId,
    processes,
    signed,
    sql,
    storefront,
    tenantA,
    unregistered,
  };
});

type World = Effect.Success<ReturnType<typeof makeWorld>>;
type Answer = Effect.Success<ReturnType<World['context']>>;

const diagnostics = (world: World) =>
  Effect.forEach([...world.processes], ([unit, process]) =>
    process.diagnostic.pipe(Effect.map((text) => `--- ${unit}\n${text}`)),
  ).pipe(Effect.map((lines) => lines.join('\n')));

const expectProblem = Effect.fn(function* expectProblem(world: World, answer: Answer, status: number, code: string) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
  expect(answer.headers.get('content-type')).toContain('application/problem+json');
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(Schema.decodeUnknownSync(ProblemSchema)(answer.text)).toMatchObject({
    code,
    correlationId: 'd24-composed',
    status,
  });
});

/** token -> edge -> Registry -> Customer Context -> Market Catalog -> allowlisted answer. */
const answersContext = Effect.fn(function* answersContext(world: World) {
  const token = yield* world.accessToken(world.storefront);
  const answer = yield* world.context(token);
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(answer.headers.get('x-correlation-id')).toBe('d24-composed');
  const choice = { channel: 'B2C', marketId: world.marketId, sellingLegalEntityId: world.companyA };
  expect(Schema.decodeUnknownSync(ContextSchema)(answer.text)).toStrictEqual({
    channel: 'B2C',
    choices: [choice],
    market: { marketId: world.marketId, selectionSource: 'SOLE_ELIGIBLE', sellingLegalEntityId: world.companyA },
    status: 'RESOLVED',
  });

  const selected = yield* world.context(token, {
    query: `?marketId=${world.marketId}&sellingLegalEntityId=${world.companyA}`,
  });
  expect(selected.status, selected.text).toBe(200);
  expect(Schema.decodeUnknownSync(ContextSchema)(selected.text).market?.selectionSource).toBe('EXPLICIT');

  yield* expectProblem(
    world,
    yield* world.context(token, { query: `?marketId=${world.marketId}` }),
    400,
    'REQUEST_INVALID',
  );
  yield* expectProblem(world, yield* world.context(token, { query: '?profileId=other' }), 400, 'REQUEST_INVALID');
  yield* expectProblem(
    world,
    yield* world.context(token, {
      query: `?marketId=${world.marketId}&sellingLegalEntityId=${yield* uuid}`,
    }),
    422,
    'MARKET_UNAVAILABLE_FOR_SELECTION',
  );
  yield* expectProblem(
    world,
    yield* world.context(token, { headers: { 'ontos-customer-session': 'commerce-portal.session=forged' } }),
    401,
    'CUSTOMER_SESSION_INVALID',
  );
});

/** Only an actor-less storefront access token identifies a request; nothing else reaches an owner. */
const refusesOtherCredentials = Effect.fn(function* refusesOtherCredentials(world: World) {
  const token = yield* world.accessToken(world.storefront);
  const missing = yield* world.context(null);
  yield* expectProblem(world, missing, 401, 'STOREFRONT_AUTHENTICATION_FAILED');
  expect(missing.headers.get('www-authenticate')).toBe('Bearer');
  yield* expectProblem(world, yield* world.context(world.storefront.secret), 401, 'STOREFRONT_AUTHENTICATION_FAILED');

  const claims = decodeJwt(token);
  const { tokenUse: _tokenUse, ...ordinary } = claims;
  yield* expectProblem(
    world,
    yield* world.context(yield* world.signed({ ...ordinary, jti: yield* uuid })),
    401,
    'STOREFRONT_AUTHENTICATION_FAILED',
  );
  const delegated = yield* world.signed({
    ...ordinary,
    act: {
      appId: customerContext,
      buildMarker: world.markerOf(customerContext),
      principalId: world.customerModule.principalId,
    },
    jti: yield* uuid,
    ver: 3,
  });
  yield* expectProblem(world, yield* world.context(delegated), 401, 'STOREFRONT_AUTHENTICATION_FAILED');
});

/** The wrong Channel, application or Tenant gets nothing, and the Registry's Current state decides each request. */
const refusesOtherContexts = Effect.fn(function* refusesOtherContexts(world: World) {
  const token = yield* world.accessToken(world.storefront);
  yield* expectProblem(world, yield* world.context(token, { channel: 'B2B' }), 403, 'STOREFRONT_CHANNEL_FORBIDDEN');
  yield* expectProblem(
    world,
    yield* world.context(yield* world.accessToken(world.unregistered)),
    403,
    'STOREFRONT_NOT_CURRENT',
  );
  // The other Tenant has the same application id and no registration: nothing of Tenant A is answered.
  const foreign = yield* world.context(yield* world.accessToken(world.foreignStorefront));
  yield* expectProblem(world, foreign, 403, 'STOREFRONT_NOT_CURRENT');
  expect(foreign.text).not.toContain(world.marketId);

  const lifecycle = (state: string, revisionNumber: number) =>
    Effect.gen(function* revise() {
      yield* world.sql(
        `insert into storefront_registry.storefront_application_revisions
           (tenant_id, storefront_application_id, revision_number, allowed_channels, lifecycle, effective_from, reason,
            action_invocation_id, acting_principal_id)
         values ('${world.tenantA}', '${world.applicationId}', ${revisionNumber}, '["B2C"]'::jsonb, '${state}',
                 now() - interval '1 hour', 'D24 fixture', '${yield* uuid}', '${yield* uuid}')`,
      );
      yield* world.sql(
        `update storefront_registry.storefront_applications set current_revision = ${revisionNumber}
         where storefront_application_id = '${world.applicationId}'`,
      );
    });
  yield* lifecycle('SUSPENDED', 2);
  yield* expectProblem(world, yield* world.context(token), 403, 'STOREFRONT_NOT_CURRENT');
  yield* lifecycle('ACTIVE', 3);
  expect((yield* world.context(token)).status).toBe(200);

  const moduleState = (state: string) =>
    world.sql(
      `update core.tenant_module_states set state = '${state}'
       where tenant_id = '${world.tenantA}' and module_key = 'commerce.storefront-api'`,
    );
  yield* moduleState('inactive');
  yield* expectProblem(world, yield* world.context(token), 403, 'STOREFRONT_NOT_PERMITTED');
  yield* moduleState('active');
});

/** A revoked credential stops the next request of an unexpired token; an owner outage is never an empty answer. */
const failsClosed = Effect.fn(function* failsClosed(world: World) {
  const token = yield* world.accessToken(world.storefront);
  const enabled = (value: boolean) =>
    world.sql(`update auth.apikey set enabled = ${value} where id = '${world.storefront.providerKeyId}'`);
  yield* enabled(false);
  yield* expectProblem(world, yield* world.context(token), 401, 'STOREFRONT_AUTHENTICATION_FAILED');
  yield* enabled(true);
  expect((yield* world.context(token)).status).toBe(200);

  for (const unit of [marketCatalog, customerContext, registry] as const) {
    yield* world.processes.get(unit)?.child.kill().pipe(Effect.orDie) ?? Effect.void;
    yield* expectProblem(world, yield* world.context(token), 503, 'AUTHORIZATION_UNAVAILABLE');
  }
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'the Commerce Storefront API context route',
  (suite) => {
    suite.effect(
      'token -> edge -> owners: the Current Market context of a storefront, and every refusal fails closed',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* composedStorefrontContext() {
              const world = yield* makeWorld(accessCase);
              yield* answersContext(world);
              yield* refusesOtherCredentials(world);
              yield* refusesOtherContexts(world);
              // The last one stops owner processes for good.
              yield* failsClosed(world);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      600_000,
    );
  },
);
