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
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime/modules/active-application-composition';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { betterAuth } from 'better-auth';
import {
  Array as EffectArray,
  Clock,
  ConfigProvider,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Order,
  Schema,
} from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpRouter, HttpServer } from 'effect/http';
import { ChildProcess } from 'effect/process';
import { SignJWT, decodeJwt, exportJWK, generateKeyPair, importJWK } from 'jose';
import type { JWTPayload } from 'jose';

import { StorefrontContextResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/context.ts';
import { StorefrontProblemSchema } from '../../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  StorefrontProductsDetailResponseSchema,
  StorefrontProductsListResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/products.ts';
import { StorefrontRetailAddressBookAddResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/retail-address-book.ts';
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
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { ModuleApiTransportLive } from '../../src/module-api/transport.ts';
import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import {
  PORTAL_PASSWORD,
  PORTAL_TRUSTED_ORIGIN,
  externalIdentityDeployment,
  grantCustomerRuntimePrivileges,
  openRetailReconciliation,
  portalRealmEnvironment,
  revokeRetailBinding,
  revokeRetailPermission,
  seedPortalAccount,
  seedPortalCustomer,
  seedRetailProfile,
  sqlOf,
} from '../support/commerce-storefront-customer.ts';
import { assortmentPolicyOf, seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import { startNativeHttpServer } from '../support/native-http-server.ts';

/*
 * The Commerce Storefront API end to end (#1414, #1417-#1420, #1422, #1423): a token of the production Shell token
 * endpoint, the real edge process, the real Storefront Registry, Customer Context, Market Catalog, Catalog and
 * Assortment processes over one isolated case database, with every module-to-module call delegated and relayed through
 * the Shell on loopback. A signed-in customer is a real Commerce Portal session of the Customer Context process, proven
 * again by the Shell before each customer assertion. The storefront learns its profile selectors from `/me` alone. An
 * anonymous visitor browses Products with the storefront's own token and nothing else (#700, #701).
 */

const edge = 'commerce-storefront-api';
const registry = 'storefront-registry';
const customerContext = 'commerce-customer-context';
const marketCatalog = 'commerce-market-catalog';
const catalog = 'catalog';
const assortment = 'assortment';
const owners = [registry, customerContext, marketCatalog, catalog, assortment, edge] as const;
type Unit = (typeof owners)[number];
const prefixes = {
  [assortment]: '/assortment-api',
  [catalog]: '/catalog-api',
  [customerContext]: '/commerce-customer-context-api',
  [edge]: '/commerce-storefront-api-api',
  [marketCatalog]: '/commerce-market-catalog-api',
  [registry]: '/storefront-registry-api',
} as const;
const moduleKeys = [
  'commerce.assortment',
  'commerce.catalog',
  'commerce.customer-context',
  'commerce.market-catalog',
  'commerce.storefront-api',
  'commerce.storefront-registry',
];
const gatewayIssuer = 'https://shell.example.test';
const authSecret = 'commerce-storefront-api-context-integration-secret';
const { apiPrefix } = shellAuthenticationApiContract;
const storefrontAppId = 'shop-cz';
const foreignAppId = 'shop-sk';
const storefrontBase = '/commerce-storefront-api-api/storefront/v1';
const contextPath = `${storefrontBase}/context`;

const TokenSchema = Schema.fromJsonString(Schema.Struct({ access_token: Schema.String }));
const ContextSchema = Schema.fromJsonString(StorefrontContextResponseSchema);
const ProblemSchema = Schema.fromJsonString(StorefrontProblemSchema);
const ProductListSchema = Schema.fromJsonString(StorefrontProductsListResponseSchema);
const ProductDetailSchema = Schema.fromJsonString(StorefrontProductsDetailResponseSchema);

const uuid = Effect.sync(() => globalThis.crypto.randomUUID());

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
    [catalog, 'catalog'],
    [assortment, 'assortment'],
  ] as const) {
    const directory = `${c14AppRoot}/verticals/${vertical}/drizzle`;
    for (const name of (yield* fileSystem.readDirectory(directory)).toSorted()) {
      const migration = `${directory}/${name}/migration.sql`;
      if (yield* fileSystem.exists(migration)) {
        yield* applyMigration(accessCase.databases.admin.connectionString, migration);
      }
    }
    // Assortment keeps exactly the grants of its own migrations: its anonymous reads must work without any privilege
    // on its policy tables.
    if (vertical !== assortment) {
      yield* sql(`grant usage on schema ${schema} to ontos_runtime`);
      yield* sql(`grant select, insert, update, delete on all tables in schema ${schema} to ontos_runtime`);
      yield* sql(`grant usage, select on all sequences in schema ${schema} to ontos_runtime`);
      yield* sql(`grant execute on all functions in schema ${schema} to ontos_runtime`);
    }
  }
  const portal = `${c14AppRoot}/verticals/${customerContext}/drizzle-portal-auth`;
  for (const name of (yield* fileSystem.readDirectory(portal)).toSorted()) {
    const migration = `${portal}/${name}/migration.sql`;
    if (yield* fileSystem.exists(migration)) {
      yield* applyMigration(accessCase.databases.admin.connectionString, migration);
    }
  }
  yield* grantCustomerRuntimePrivileges(accessCase);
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
      // The second key lets Shell read the customer's Principal Auth Binding while it admits that customer.
      for (const key of ['commerce.storefront-client', 'core.identity-provider']) {
        yield* sql(
          `insert into core.access_workload_bindings (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
           values ('${yield* uuid}', '${yield* uuid}', '${tenantId}', '${principalId}', '${key}', 'active')`,
        );
      }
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
  const [companyA = '', siblingCompany = ''] = accessCase.companies;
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
  const assortmentModule = yield* principal(tenantA, 'module');

  const applicationId = yield* seedStorefront(accessCase, {
    allowedChannels: '["B2C"]',
    appId: storefrontAppId,
    tenantId: tenantA,
  });
  const marketId = yield* seedMarket(accessCase, { sellingLegalEntityId: companyA, tenantId: tenantA });
  // A second Tenant with its own Current storefront: the customer of Tenant A has no Principal there.
  const foreignShop = yield* principal(tenantB, 'storefront');
  yield* seedStorefront(accessCase, { allowedChannels: '["B2C"]', appId: foreignAppId, tenantId: tenantB });
  const customer = yield* seedPortalCustomer(accessCase, { legalEntityId: companyA, tenantId: tenantA });
  const otherProfile = yield* seedRetailProfile(
    accessCase,
    { legalEntityId: companyA, tenantId: tenantA },
    customer.principalId,
  );
  const otherCompanyProfile = yield* seedRetailProfile(
    accessCase,
    { legalEntityId: siblingCompany, tenantId: tenantA },
    customer.principalId,
  );
  const customerWorkloads = [storefront, foreignShop].map(({ principalId, tenantId }) => ({ principalId, tenantId }));

  const ports = yield* nativePorts(owners);
  const customerContextOrigin = `http://127.0.0.1:${ports.get(customerContext) ?? 0}`;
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
      moduleBinding(assortmentModule, assortment),
    ]),
    ONTOS_GATEWAY_PUBLIC_JWKS: publicJwks,
    ONTOS_STOREFRONT_CLIENT_BINDINGS: JSON.stringify([
      clientBinding(storefront, storefrontAppId, companyA),
      clientBinding(unregistered, 'shop-unknown', companyA),
      clientBinding(foreignStorefront, storefrontAppId, companyB),
      clientBinding(foreignShop, foreignAppId, companyB),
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
  // The production Commerce external-identity deployment, asking the real Customer Context process about sessions.
  const commerceIdentity = makeCommerceExternalIdentityDeployment(
    externalIdentityDeployment({ providerOrigin: customerContextOrigin, workloads: customerWorkloads }),
  );
  const runtime = makeShellAuthenticationApiRuntime(
    Layer.succeed(AuthenticationService, makeAuthenticationServiceDouble()),
    issuerLayer,
    undefined,
    Effect.succeed(installed),
    false,
    commerceIdentity.contextAccessLayer,
    undefined,
    undefined,
    commerceIdentity.externalIdentityDeploymentLayer,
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
  const { ONTOS_STOREFRONT_CURSOR_KEY: cursorKey = '', ONTOS_STOREFRONT_ROUTE_LIMITS: localLimits = '' } =
    localStorefrontValues([]);
  // The local limits, with a Product list deadline so long that only the page budget can end a scan here.
  const routeLimits = localLimits.replace(
    /(?<listDeadline>"products\.list":\{"deadlineMillis":)\d+/u,
    '$<listDeadline>60000',
  );
  expect(routeLimits).not.toBe(localLimits);
  /** Only the three modules that call other modules hold a module credential. */
  const environmentOf = (unit: Unit) => {
    if (unit === edge) {
      return {
        ...ownerEnvironment,
        ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: `${customerContextOrigin}${prefixes[customerContext]}`,
        ONTOS_GATEWAY_MODULE_API_KEY: edgeModule.secret,
        ONTOS_STOREFRONT_CURSOR_KEY: cursorKey,
        ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits,
      };
    }
    if (unit === assortment) {
      return { ...ownerEnvironment, ONTOS_GATEWAY_MODULE_API_KEY: assortmentModule.secret };
    }
    return unit === customerContext
      ? {
          ...ownerEnvironment,
          ...portalRealmEnvironment({
            databaseUrl: accessCase.databases.runtime.connectionString,
            origin: customerContextOrigin,
            workloads: customerWorkloads,
          }),
          ONTOS_GATEWAY_MODULE_API_KEY: customerModule.secret,
        }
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
        portalAuthRealm: unit === customerContext,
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

  const portal = (path: string, init: { readonly body: Schema.JsonObject; readonly cookie?: string }) => {
    const headers = new Headers({ 'content-type': 'application/json', origin: PORTAL_TRUSTED_ORIGIN });
    if (init.cookie !== undefined) {
      headers.set('cookie', init.cookie);
    }
    return send(`${customerContextOrigin}${prefixes[customerContext]}/api/portal-auth/${path}`, {
      body: JSON.stringify(init.body),
      headers,
      method: 'POST',
    });
  };
  /** One storefront-backend call about the signed-in customer, exactly as a storefront sends it. */
  const storefrontCall = (call: {
    readonly bearer: string;
    readonly body?: Schema.JsonObject;
    readonly channel?: 'B2B';
    readonly cookie?: string;
    /** A cookie of the visitor's own technical session at the storefront; the edge knows no such session. */
    readonly guestCookie?: string;
    readonly idempotencyKey?: string;
    readonly method?: string;
    readonly path: string;
  }) => {
    const headers = new Headers({
      authorization: `Bearer ${call.bearer}`,
      'ontos-channel': call.channel ?? 'B2C',
      'x-correlation-id': 'd24-composed',
    });
    if (call.cookie !== undefined) {
      headers.set('ontos-customer-session', call.cookie);
    }
    if (call.idempotencyKey !== undefined) {
      headers.set('idempotency-key', call.idempotencyKey);
    }
    if (call.guestCookie !== undefined) {
      headers.set('cookie', call.guestCookie);
    }
    const init: RequestInit = { headers, method: call.method ?? (call.body === undefined ? 'GET' : 'POST') };
    if (call.body !== undefined) {
      headers.set('content-type', 'application/json');
      init.body = JSON.stringify(call.body);
    }
    return send(`${edgeOrigin}${storefrontBase}/${call.path}`, init);
  };
  /** How many Actions Core has recorded for the customer: an unpublished or refused request adds none. */
  const customerInvocations = accessCase.admin
    .unsafe<{ readonly total: number }>(
      `select count(*)::int as total from core.action_invocations where principal_id = '${customer.principalId}'`,
    )
    .pipe(
      Effect.map(([row]) => row?.total ?? 0),
      Effect.orDie,
    );

  return {
    accessCase,
    accessToken,
    applicationId,
    companyA,
    context,
    customer,
    customerInvocations,
    customerModule,
    foreignShop,
    foreignStorefront,
    markerOf,
    marketId,
    otherCompanyProfile,
    otherProfile,
    portal,
    processes,
    siblingCompany,
    signed,
    sql,
    storefront,
    storefrontCall,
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

const AddedSchema = Schema.fromJsonString(StorefrontRetailAddressBookAddResponseSchema);
const JsonSchema = Schema.fromJsonString(Schema.Unknown);
const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };

/** Sign-in at the realm's own route; the storefront backend keeps the session cookie it answers. */
const signIn = Effect.fn(function* signIn(world: World, email: string = world.customer.email) {
  const answer = yield* world.portal('sign-in/email', { body: { email, password: PORTAL_PASSWORD } });
  expect(answer.status, answer.text).toBe(200);
  return answer.headers
    .getSetCookie()
    .map((header) => header.split(';')[0] ?? '')
    .filter((pair) => pair.includes('session_token'))
    .join('; ');
});

const expectJson = Effect.fn(function* expectJson(world: World, answer: Answer, status: number, body: Schema.Json) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(Schema.decodeUnknownSync(JsonSchema)(answer.text)).toStrictEqual(body);
});

interface CustomerRequests {
  readonly bearer: string;
  readonly cookie: string;
  readonly profile: string;
  readonly world: World;
}

const customerRequests = ({ bearer, cookie, profile, world }: CustomerRequests) => ({
  change: (path: string, body: Schema.JsonObject, idempotencyKey: string, method = 'POST') =>
    world.storefrontCall({ bearer, body, cookie, idempotencyKey, method, path: `${profile}/${path}` }),
  read: (path: string) => world.storefrontCall({ bearer, cookie, path: `${profile}${path}` }),
});

const activeProfiles = (...profiles: readonly { readonly profileId: string }[]) => ({
  retailProfiles: EffectArray.sort(
    profiles.map(({ profileId }) => profileId),
    Order.String,
  ).map((profileId) => ({ profileId, state: 'ACTIVE' })),
});

/**
 * The first call of a signed-in storefront: only the customer's own session, no profile selector. The answer follows
 * the owner's Current bindings and Permissions request by request, and every refusal tells nothing about profiles.
 */
const namesTheCustomersProfiles = Effect.fn(function* namesTheCustomersProfiles(world: World) {
  const { accessCase, tenantA } = world;
  const scope = { legalEntityId: world.companyA, tenantId: tenantA };
  const sibling = { legalEntityId: world.siblingCompany, tenantId: tenantA };
  const bearer = yield* world.accessToken(world.storefront);
  const mine = (cookie: string) => world.storefrontCall({ bearer, cookie, path: 'me' });

  // Exactly the world customer's own binding: neither the unbound profile nor the sibling company's one.
  const cookie = yield* signIn(world);
  const own = yield* mine(cookie);
  yield* expectJson(world, own, 200, activeProfiles(world.customer));
  expect(own.text).not.toContain(world.customer.partyId);
  // The listed selector is what opens the profile routes.
  const opened = yield* world.storefrontCall({ bearer, cookie, path: `retail-profiles/${world.customer.profileId}` });
  expect(opened.status, opened.text).toBe(200);

  // Another person of the same company: admitted, but bound to nothing yet.
  const shopper = yield* seedPortalAccount(accessCase, scope);
  const shopperCookie = yield* signIn(world, shopper.email);
  yield* expectJson(world, yield* mine(shopperCookie), 200, { retailProfiles: [] });

  // Several profiles, none chosen for the storefront; a binding in another company belongs to that company's token.
  const first = yield* seedRetailProfile(accessCase, scope, shopper.principalId, shopper);
  const second = yield* seedRetailProfile(accessCase, scope, shopper.principalId, shopper);
  yield* seedRetailProfile(accessCase, sibling, shopper.principalId, shopper);
  const several = yield* mine(shopperCookie);
  yield* expectJson(world, several, 200, activeProfiles(first, second));
  for (const hidden of [first.partyId, second.partyId, world.customer.profileId]) {
    expect(several.text).not.toContain(hidden);
  }
  yield* expectJson(world, yield* mine(cookie), 200, activeProfiles(world.customer));

  // A revoked Permission or binding removes its profile from the next answer of the unchanged session.
  yield* revokeRetailPermission(accessCase, {
    actorPrincipalId: shopper.principalId,
    bindingId: first.bindingId,
    legalEntityId: world.companyA,
    permissionCode: 'retail.profile.read',
    tenantId: tenantA,
  });
  yield* expectJson(world, yield* mine(shopperCookie), 200, activeProfiles(second));
  expect(yield* revokeRetailBinding(accessCase, scope, second.profileId, shopper)).toBe('BINDING_REVOKED');
  yield* expectJson(world, yield* mine(shopperCookie), 200, { retailProfiles: [] });

  // While two of the person's profiles await reconciliation, no profile is offered in their place.
  const third = yield* seedRetailProfile(accessCase, scope, shopper.principalId, shopper);
  const fourth = yield* seedRetailProfile(accessCase, scope, shopper.principalId, shopper);
  yield* expectJson(world, yield* mine(shopperCookie), 200, activeProfiles(third, fourth));
  expect(yield* openRetailReconciliation(accessCase, scope, [third, fourth], shopper.principalId)).toBe(
    'RECONCILIATION_OPENED',
  );
  const ambiguous = yield* mine(shopperCookie);
  yield* expectProblem(world, ambiguous, 409, 'PROFILE_RECONCILIATION_REQUIRED');
  expect(ambiguous.text).not.toContain(third.profileId);
  expect(ambiguous.text).not.toContain(fourth.profileId);

  // No access to the token's company and no Principal in the token's Tenant answer alike.
  const outsider = yield* seedPortalAccount(accessCase, sibling, [world.siblingCompany]);
  yield* seedRetailProfile(accessCase, sibling, outsider.principalId, outsider);
  const otherSeller = yield* mine(yield* signIn(world, outsider.email));
  yield* expectProblem(world, otherSeller, 403, 'PROFILE_ACCESS_DENIED');
  const otherTenant = yield* world.storefrontCall({
    bearer: yield* world.accessToken(world.foreignShop),
    cookie,
    path: 'me',
  });
  yield* expectProblem(world, otherTenant, 403, 'PROFILE_ACCESS_DENIED');
  expect(otherTenant.text).toBe(otherSeller.text);

  yield* expectProblem(world, yield* world.storefrontCall({ bearer, path: 'me' }), 401, 'CUSTOMER_SESSION_REQUIRED');
  yield* expectProblem(world, yield* mine('commerce-portal.session_token=forged'), 401, 'CUSTOMER_SESSION_INVALID');
  const b2b = yield* world.storefrontCall({ bearer, channel: 'B2B', cookie, path: 'me' });
  yield* expectProblem(world, b2b, 403, 'STOREFRONT_CHANNEL_FORBIDDEN');
  const signedOut = yield* world.portal('sign-out', { body: {}, cookie: shopperCookie });
  expect(signedOut.status, signedOut.text).toBe(200);
  yield* expectProblem(world, yield* mine(shopperCookie), 401, 'CUSTOMER_SESSION_INVALID');
});

/** token -> sign in -> profile -> address list -> add, with the replay and changed-payload answers. */
const servesSignedInCustomer = Effect.fn(function* servesSignedInCustomer(world: World) {
  const bearer = yield* world.accessToken(world.storefront);
  const cookie = yield* signIn(world);
  const profile = `retail-profiles/${world.customer.profileId}`;
  const { change, read } = customerRequests({ bearer, cookie, profile, world });

  const profileAnswer = yield* read('');
  yield* expectJson(world, profileAnswer, 200, {
    completeness: 'PARTIAL',
    profileId: world.customer.profileId,
    revision: 1,
    state: 'ACTIVE',
    unavailableSections: ['PARTY_IDENTITY', 'AUTHORIZATION', 'COMMERCE_SETTINGS'],
  });
  expect(profileAnswer.text).not.toContain(world.customer.partyId);
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [] });

  const add = { label: 'Doma', postalAddress, purposes: ['BILLING', 'DELIVERY'] };
  const added = yield* change('addresses', add, 'composed-add');
  const log = added.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: added.status, text: added.text }, log).toMatchObject({ status: 200 });
  const { address, outcome } = Schema.decodeUnknownSync(AddedSchema)(added.text);
  expect(outcome).toBe('ADDED');
  expect(address).toMatchObject({ label: 'Doma', postalAddress, revision: 1, source: 'COMMERCE' });
  const { addressId } = address;
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [address] });
  yield* expectJson(world, yield* read(`/addresses/${addressId}`), 200, { address });

  // The same intent again answers what the owner committed for its key; the same key for another change is a
  // conflict. Neither adds.
  const replayed = yield* change('addresses', add, 'composed-add');
  expect({ status: replayed.status, text: replayed.text }).toStrictEqual({ status: 200, text: added.text });
  yield* expectProblem(
    world,
    yield* change('addresses', { ...add, label: 'Jinam' }, 'composed-add'),
    409,
    'ACTION_IDEMPOTENCY_CONFLICT',
  );
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [address] });
  return { addressId, bearer, cookie, profile };
});

/** The other six changes reach their own owner Actions and answer the owner's current facts. */
const changesTheAddressBook = Effect.fn(function* changesTheAddressBook(
  world: World,
  session: Effect.Success<ReturnType<typeof servesSignedInCustomer>>,
) {
  const { addressId } = session;
  const { change, read } = customerRequests({ ...session, world });
  const answered = Effect.fn(function* answered(answer: Answer, expected: Schema.JsonObject) {
    const log = answer.status === 200 ? '' : yield* diagnostics(world);
    expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
    expect(Schema.decodeUnknownSync(JsonSchema)(answer.text)).toMatchObject(expected);
  });

  const select = (revision: number) => ({ addressId, expectedDefaultsRevision: revision });
  yield* answered(yield* change('address-defaults/billing', select(0), 'composed-billing', 'PUT'), {
    defaults: { billingAddressId: addressId, revision: 1 },
    outcome: 'SET',
  });
  yield* answered(yield* change('address-defaults/delivery', select(1), 'composed-delivery', 'PUT'), {
    defaults: { billingAddressId: addressId, deliveryAddressId: addressId, revision: 2 },
    outcome: 'SET',
  });
  yield* answered(yield* read('/address-defaults'), {
    defaults: { billingAddressId: addressId, deliveryAddressId: addressId, revision: 2 },
  });
  yield* answered(
    yield* change('address-defaults/billing/removal', { expectedDefaultsRevision: 2 }, 'composed-clear-billing'),
    { defaults: { deliveryAddressId: addressId, revision: 3 }, outcome: 'CLEARED' },
  );
  yield* answered(
    yield* change('address-defaults/delivery/removal', { expectedDefaultsRevision: 3 }, 'composed-clear-delivery'),
    { defaults: { revision: 4 }, outcome: 'CLEARED' },
  );
  yield* answered(
    yield* change(`addresses/${addressId}`, { expectedRevision: 1, label: 'Práce' }, 'composed-update', 'PUT'),
    { address: { addressId, label: 'Práce', revision: 2 }, outcome: 'UPDATED' },
  );
  yield* expectProblem(
    world,
    yield* change(`addresses/${addressId}`, { expectedRevision: 1, label: 'Staré' }, 'composed-stale', 'PUT'),
    409,
    'ACTION_REVISION_CONFLICT',
  );
  yield* answered(yield* change(`addresses/${addressId}/removal`, { expectedRevision: 2 }, 'composed-remove'), {
    address: { addressId },
    outcome: 'REMOVED',
  });
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [] });
});

/** A wrong profile, Tenant, application, session or route answers nothing of the customer and changes nothing. */
const refusesTheCustomerElsewhere = Effect.fn(function* refusesTheCustomerElsewhere(
  world: World,
  session: Effect.Success<ReturnType<typeof servesSignedInCustomer>>,
) {
  const { bearer, cookie, profile } = session;
  const secrets = [world.customer.partyId, world.customer.profileId, world.otherProfile.partyId, 'Dlouhá'];
  const nothingLeaks = (answer: Answer, ...allowed: readonly string[]) => {
    const expected = new Set(allowed);
    for (const secret of secrets.filter((value) => !expected.has(value))) {
      expect(answer.text).not.toContain(secret);
    }
  };

  // Another customer's profile, an id nobody holds and another company's profile answer alike: no existence is told.
  const unreachable = [world.otherProfile.profileId, yield* uuid, world.otherCompanyProfile.profileId];
  const refusedAlike = Effect.fn(function* refusedAlike(
    code: string,
    call: (profileId: string) => ReturnType<World['storefrontCall']>,
  ) {
    const bodies = new Set<string>();
    for (const profileId of unreachable) {
      const answer = yield* call(profileId);
      yield* expectProblem(world, answer, 403, code);
      nothingLeaks(answer);
      bodies.add(answer.text);
    }
    expect([...bodies]).toHaveLength(1);
  });
  for (const suffix of ['', '/addresses']) {
    yield* refusedAlike('PROFILE_ACCESS_DENIED', (profileId) =>
      world.storefrontCall({ bearer, cookie, path: `retail-profiles/${profileId}${suffix}` }),
    );
  }
  yield* refusedAlike('ACTION_PERMISSION_DENIED', (profileId) =>
    world.storefrontCall({
      bearer,
      body: { label: 'Cizí', postalAddress, purposes: ['DELIVERY'] },
      cookie,
      idempotencyKey: `composed-other-profile-${profileId}`,
      path: `retail-profiles/${profileId}/addresses`,
    }),
  );

  // The other Tenant's Current storefront holds the same session: no Principal there, no data, no Guest.
  const foreign = yield* world.storefrontCall({
    bearer: yield* world.accessToken(world.foreignShop),
    cookie,
    path: profile,
  });
  yield* expectProblem(world, foreign, 403, 'PROFILE_ACCESS_DENIED');
  nothingLeaks(foreign);
  const otherApplication = yield* world.storefrontCall({
    bearer: yield* world.accessToken(world.unregistered),
    cookie,
    path: profile,
  });
  yield* expectProblem(world, otherApplication, 403, 'STOREFRONT_NOT_CURRENT');
  nothingLeaks(otherApplication);

  yield* expectProblem(world, yield* world.storefrontCall({ bearer, path: profile }), 401, 'CUSTOMER_SESSION_REQUIRED');
  const forged = yield* world.storefrontCall({
    bearer,
    cookie: 'commerce-portal.session_token=forged',
    path: profile,
  });
  yield* expectProblem(world, forged, 401, 'CUSTOMER_SESSION_INVALID');
  expect(forged.headers.get('www-authenticate')).toBe('OntosCustomerSession');
  const add = { postalAddress, purposes: ['DELIVERY'] };
  yield* expectProblem(
    world,
    yield* world.storefrontCall({ bearer, body: add, cookie, path: `${profile}/addresses` }),
    428,
    'ACTION_IDEMPOTENCY_KEY_REQUIRED',
  );

  // Nothing generic is published: an unknown path or method reaches no owner and records no Action.
  const before = yield* world.customerInvocations;
  for (const [method, path] of [
    ['POST', `${profile}/actions/add-saved-address`],
    ['POST', 'actions/add-saved-address'],
    ['DELETE', `${profile}/addresses/${session.addressId}`],
  ] as const) {
    const answer = yield* world.storefrontCall({
      bearer,
      body: add,
      cookie,
      idempotencyKey: 'composed-unknown',
      method,
      path,
    });
    expect(answer.status, answer.text).toBe(404);
  }
  expect(yield* world.customerInvocations).toBe(before);
});

/** One revoked atomic Permission stops the next request of the unchanged session; the others stay. */
const deniesRevokedPermissions = Effect.fn(function* deniesRevokedPermissions(
  world: World,
  session: Effect.Success<ReturnType<typeof servesSignedInCustomer>>,
) {
  const { change, read } = customerRequests({ ...session, world });
  const revoke = (permissionCode: 'retail.address_book.manage' | 'retail.profile.read') =>
    revokeRetailPermission(world.accessCase, {
      actorPrincipalId: world.customer.principalId,
      bindingId: world.customer.bindingId,
      legalEntityId: world.companyA,
      permissionCode,
      tenantId: world.tenantA,
    });
  const add = { postalAddress, purposes: ['DELIVERY'] };

  yield* revoke('retail.address_book.manage');
  yield* expectProblem(
    world,
    yield* change('addresses', add, 'composed-after-revoke'),
    403,
    'ACTION_PERMISSION_DENIED',
  );
  yield* expectJson(world, yield* read('/addresses'), 200, { addresses: [] });

  expect((yield* read('')).status).toBe(200);
  yield* revoke('retail.profile.read');
  yield* expectProblem(world, yield* read(''), 403, 'PROFILE_ACCESS_DENIED');
  expect((yield* read('/addresses')).status).toBe(200);

  // Sign-out ends the session at its realm: the next request is refused, never answered as a Guest.
  const signedOut = yield* world.portal('sign-out', { body: {}, cookie: session.cookie });
  expect(signedOut.status, signedOut.text).toBe(200);
  yield* expectProblem(world, yield* read('/addresses'), 401, 'CUSTOMER_SESSION_INVALID');
});

/** One anonymous Product request: the storefront's own token and no customer account, cookie or session. */
const productRequests = (world: World, bearer: string) => {
  const get = (path: string) => world.storefrontCall({ bearer, path });
  return {
    detail: (productId: string, query = 'locale=en') => get(`products/${productId}?${query}`),
    list: (query = 'locale=en') => get(`products?${query}`),
  };
};

const expectProducts = Effect.fn(function* expectProducts(world: World, answer: Answer) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(answer.headers.get('set-cookie')).toBeNull();
  return Schema.decodeUnknownSync(ProductListSchema)(answer.text);
});

/** Neither a hidden Product's identifier nor its undashed spelling is readable in an answer or inside its cursor. */
const expectNoTrace = (text: string, hidden: readonly string[]) => {
  const cursor = /"nextCursor":"(?<sealed>[\w-]+)"/u.exec(text)?.groups?.['sealed'];
  const readable = cursor === undefined ? text : `${text} ${Buffer.from(cursor, 'base64url').toString('latin1')}`;
  for (const productId of hidden) {
    expect(readable).not.toContain(productId);
    expect(readable).not.toContain(productId.replaceAll('-', ''));
  }
};

/** Every page of one traversal: the Products it lists and whether it continues. No hidden identity is readable. */
const walkProducts = Effect.fn(function* walkProducts(
  world: World,
  products: ReturnType<typeof productRequests>,
  options: { readonly hidden: readonly string[]; readonly limit: number },
) {
  const pages: { readonly continues: boolean; readonly productIds: readonly string[] }[] = [];
  let cursor: string | undefined;
  do {
    const position = cursor === undefined ? '' : `&cursor=${cursor}`;
    const page = yield* products.list(`locale=en&limit=${options.limit}${position}`);
    const decoded = yield* expectProducts(world, page);
    expectNoTrace(page.text, options.hidden);
    cursor = decoded.nextCursor;
    pages.push({ continues: cursor !== undefined, productIds: decoded.items.map(({ productId }) => productId) });
  } while (cursor !== undefined && pages.length < 20);
  return pages;
});

/*
 * Before any Product or rule exists: without a visibility baseline nothing is answered, and with one an empty page is
 * still decided for a Market.
 */
const answersAnEmptyCatalog = Effect.fn(function* answersAnEmptyCatalog(
  world: World,
  bind: Effect.Success<ReturnType<typeof assortmentPolicyOf>>,
) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  yield* expectProblem(world, yield* products.list(), 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
  yield* expectProblem(world, yield* products.detail(yield* uuid), 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');

  const baseline = yield* bind({ effect: 'ALLOW' }).pipe(Effect.orDie);
  expect(yield* expectProducts(world, yield* products.list())).toStrictEqual({
    channel: 'B2C',
    items: [],
    listing: 'NOT_EXHAUSTIVE',
    visibilityContext: 'PUBLIC',
  });
  yield* expectProblem(
    world,
    yield* products.list(`locale=en&marketId=${yield* uuid}`),
    422,
    'MARKET_UNAVAILABLE_FOR_SELECTION',
  );
  return baseline;
});

/** Without an applicable rule existing Products are not answered either: neither as visible nor as hidden. */
const refusesWithoutBaseline = Effect.fn(function* refusesWithoutBaseline(world: World, productIds: readonly string[]) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  for (const answer of [yield* products.list(), yield* products.detail(productIds[0] ?? '')]) {
    yield* expectProblem(world, answer, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
    expect(answer.text).not.toContain('Observed sample');
    expectNoTrace(answer.text, productIds);
  }
});

/**
 * One of the shown Product's two ACTIVE Variants is retired and an unreleased one is added, so only the other one is a
 * Variant a visitor may be told about.
 */
const shopVariants = Effect.fn(function* shopVariants(world: World, productId: string) {
  const active = yield* world.accessCase.admin
    .unsafe<{ readonly variant_id: string }>(
      `select variant_id from catalog.product_variants
       where product_id = '${productId}' and lifecycle_state = 'ACTIVE' order by variant_id`,
    )
    .pipe(Effect.orDie);
  const [retired, remaining] = active.map((row) => row.variant_id);
  if (retired === undefined || remaining === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce two ACTIVE Variants' });
  }
  yield* world.sql(
    `update catalog.product_variants
     set lifecycle_state = 'RETIRED', combination_key = null, combination_axis_revision = null
     where variant_id = '${retired}'`,
  );
  yield* world.sql(
    `insert into catalog.product_variants
       (variant_id, tenant_id, product_id, created_by_action_invocation_id, created_by_principal_id)
     values ('${yield* uuid}', '${world.tenantA}', '${productId}', '${yield* uuid}', '${yield* uuid}')`,
  );
  return [remaining];
});

/**
 * The company's own catalogue and rules: two Products an anonymous visitor may see, one hidden by each kind of DENY,
 * and a retired and a draft one that the ALLOW baseline covers but Catalog may not show.
 */
const seedShopWindow = Effect.fn(function* seedShopWindow(world: World) {
  const bind = yield* assortmentPolicyOf(world.accessCase, {
    legalEntityId: world.companyA,
    marketId: world.marketId,
    storefrontApplicationId: world.applicationId,
    tenantId: world.tenantA,
  });
  const emptyCatalogBaseline = yield* answersAnEmptyCatalog(world, bind);
  yield* emptyCatalogBaseline.end().pipe(Effect.orDie);
  const seeded = yield* seedCatalogProducts(world.accessCase, { count: 8, tenantId: world.tenantA });
  // In id order, the order Catalog examines candidates in: hidden ones lie before, between and after the visible two.
  const [deniedProduct, shown, deniedCategory, retired, deniedStorefront, narrowedElsewhere, deniedMarket, draft] =
    seeded;
  if (
    shown === undefined ||
    deniedProduct === undefined ||
    deniedCategory === undefined ||
    deniedMarket === undefined ||
    deniedStorefront === undefined ||
    narrowedElsewhere === undefined ||
    retired === undefined ||
    draft === undefined
  ) {
    return yield* new ComposedFixtureFailure({ reason: 'Catalog did not produce the Products' });
  }
  yield* refusesWithoutBaseline(
    world,
    seeded.map(({ productId }) => productId),
  );
  yield* Effect.all(
    [
      bind({ effect: 'ALLOW' }),
      bind({ effect: 'DENY', selector: { productId: deniedProduct.productId } }),
      bind({ effect: 'DENY', selector: { categoryId: deniedCategory.categoryId } }),
      bind({ effect: 'DENY', market: world.marketId, selector: { productId: deniedMarket.productId } }),
      bind({ effect: 'DENY', selector: { productId: deniedStorefront.productId }, storefront: world.applicationId }),
      // A DENY narrowed to another Market and another storefront does not reach this one.
      bind({ effect: 'DENY', market: yield* uuid, selector: { productId: narrowedElsewhere.productId } }),
      bind({ effect: 'DENY', selector: { productId: narrowedElsewhere.productId }, storefront: yield* uuid }),
    ],
    { concurrency: 1 },
  ).pipe(Effect.orDie);
  yield* world.sql(
    `update catalog.products set lifecycle_state = 'RETIRED', retired_effective_at = now(), retired_reason = 'D24 fixture'
     where product_id = '${retired.productId}'`,
  );
  yield* world.sql(`update catalog.products set lifecycle_state = 'DRAFT' where product_id = '${draft.productId}'`);
  const variantIds = yield* shopVariants(world, shown.productId);
  const visible = [shown.productId, narrowedElsewhere.productId];
  const activeHidden = [deniedProduct, deniedCategory, deniedMarket, deniedStorefront].map(
    ({ productId }) => productId,
  );
  const hidden = [...activeHidden, retired.productId, draft.productId];
  return { activeHidden, hidden, shown: shown.productId, variantIds, visible };
});

type ShopWindow = Effect.Success<ReturnType<typeof seedShopWindow>>;

/** Anonymous list and detail (#700, #701): only an ALLOWed, publicly fit Product exists for the visitor. */
const browsesProductsAnonymously = Effect.fn(function* browsesProductsAnonymously(world: World, window: ShopWindow) {
  const { hidden, shown, variantIds, visible } = window;
  const token = yield* world.accessToken(world.storefront);
  const products = productRequests(world, token);

  const answer = yield* products.list();
  const listed = yield* expectProducts(world, answer);
  expect(listed.items).toStrictEqual(
    visible.map((productId) => ({ locale: 'en', name: 'Observed sample', notices: [], productId })),
  );
  expect(listed.nextCursor).toBeUndefined();
  expectNoTrace(answer.text, hidden);
  const withGuestSession = yield* world.storefrontCall({
    bearer: token,
    guestCookie: 'storefront-guest=anonymous-visitor',
    path: 'products?locale=en',
  });
  expect(yield* expectProducts(world, withGuestSession)).toStrictEqual(listed);
  const explicit = yield* expectProducts(world, yield* products.list(`locale=en&marketId=${world.marketId}`));
  expect(explicit).toStrictEqual(listed);

  // One Product per page: every page holds a visible one and none follows the last, whatever lies hidden between.
  expect(yield* walkProducts(world, products, { hidden, limit: 1 })).toStrictEqual(
    visible.map((productId, index) => ({ continues: index < visible.length - 1, productIds: [productId] })),
  );

  const detail = yield* products.detail(shown);
  expect(detail.status, detail.text).toBe(200);
  expect(detail.headers.get('cache-control')).toBe('no-store');
  expect(detail.headers.get('set-cookie')).toBeNull();
  const detailWithGuestSession = yield* world.storefrontCall({
    bearer: token,
    guestCookie: 'storefront-guest=anonymous-visitor',
    path: `products/${shown}?locale=en`,
  });
  expect(detailWithGuestSession.status, detailWithGuestSession.text).toBe(200);
  expect(detailWithGuestSession.headers.get('set-cookie')).toBeNull();
  expect(detailWithGuestSession.text).toBe(detail.text);
  const product = Schema.decodeUnknownSync(ProductDetailSchema)(detail.text);
  expect(product).toMatchObject({
    channel: 'B2C',
    locale: 'en',
    name: 'Observed sample',
    notices: [],
    productId: shown,
    visibilityContext: 'PUBLIC',
  });
  expect(product.variants).toStrictEqual(variantIds.map((variantId) => ({ variantId })));
  const untranslated = yield* products.detail(shown, 'locale=cs-CZ');
  expect(Schema.decodeUnknownSync(ProductDetailSchema)(untranslated.text)).toMatchObject({
    notices: [{ code: 'PRODUCT_TRANSLATION_MISSING' }],
    productId: shown,
  });

  // A hidden, retired, draft and never existing Product are one answer.
  const absent = yield* products.detail(yield* uuid);
  yield* expectProblem(world, absent, 404, 'PRODUCT_NOT_FOUND_OR_VISIBLE');
  for (const productId of hidden) {
    const refused = yield* products.detail(productId);
    yield* expectProblem(world, refused, 404, 'PRODUCT_NOT_FOUND_OR_VISIBLE');
    expect(refused.text).toBe(absent.text);
    expect(refused.headers.get('content-type')).toBe(absent.headers.get('content-type'));
  }

  // The same decision facts, as the real owners prove them again, add no Decision Evidence.
  const recorded = world.accessCase.admin
    .unsafe<{ readonly total: number }>(
      `select count(*)::int as total from assortment.assortment_decision_evidence where tenant_id = '${world.tenantA}'`,
    )
    .pipe(
      Effect.map(([row]) => row?.total ?? 0),
      Effect.orDie,
    );
  const beforeRepeats = yield* recorded;
  expect(beforeRepeats).toBeGreaterThan(0);
  expect((yield* products.detail(shown)).status).toBe(200);
  for (const productId of hidden) {
    yield* products.detail(productId);
  }
  expect(yield* recorded).toBe(beforeRepeats);

  const unknownMarket = `locale=en&marketId=${yield* uuid}`;
  yield* expectProblem(world, yield* products.list(unknownMarket), 422, 'MARKET_UNAVAILABLE_FOR_SELECTION');
  yield* expectProblem(world, yield* products.detail(shown, unknownMarket), 422, 'MARKET_UNAVAILABLE_FOR_SELECTION');

  // UUID-shaped text that no owner takes for a UUID is an invalid request, never a retryable owner failure.
  const nonUuid = '11111111-1111-1111-1111-111111111111';
  const nonUuidMarket = `locale=en&marketId=${nonUuid}`;
  for (const invalid of [
    yield* products.detail(nonUuid),
    yield* products.detail(shown, nonUuidMarket),
    yield* products.list(nonUuidMarket),
  ]) {
    yield* expectProblem(world, invalid, 400, 'REQUEST_INVALID');
  }
});

/** The bodies of the first pages and what follows them, each sealed cursor replaced: it differs by its nonce alone. */
const pageBodies = Effect.fn(function* pageBodies(world: World, products: ReturnType<typeof productRequests>) {
  const bodies: string[] = [];
  for (const limit of [1, 2, 50]) {
    const first = yield* products.list(`locale=en&limit=${limit}`);
    const { nextCursor } = yield* expectProducts(world, first);
    if (nextCursor === undefined) {
      bodies.push(first.text);
    } else {
      const next = yield* products.list(`locale=en&limit=${limit}&cursor=${nextCursor}`);
      expect((yield* expectProducts(world, next)).nextCursor).toBeUndefined();
      bodies.push(first.text.replace(nextCursor, 'sealed'), next.text);
    }
  }
  return bodies;
});

const lifecycleOf = (world: World, productIds: readonly string[], state: 'ACTIVE' | 'DRAFT') =>
  world.sql(
    `update catalog.products set lifecycle_state = '${state}'
     where product_id::text = any(string_to_array('${productIds.join(',')}', ','))`,
  );

/** Hidden candidates change no answer: the same pages come from a Catalog that holds only the visible Products. */
const answersAsIfOnlyTheVisibleExisted = Effect.fn(function* answersAsIfOnlyTheVisibleExisted(
  world: World,
  { activeHidden }: ShopWindow,
) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  const withHidden = yield* pageBodies(world, products);
  yield* lifecycleOf(world, activeHidden, 'DRAFT');
  const withoutHidden = yield* pageBodies(world, products);
  yield* lifecycleOf(world, activeHidden, 'ACTIVE');
  // Only `limit=1` has a second page of the two visible Products.
  expect(withHidden).toHaveLength(4);
  expect(withHidden).toStrictEqual(withoutHidden);
});

/** More candidates than one request examines: eight Catalog pages of twenty-five. */
const BEYOND_BUDGET = 210;

/**
 * ACTIVE but not Catalog-ready candidates before and after every seeded Product, more than one request's scan budget on
 * each side. Only then may a page be short or empty and still continue, as the contract documents.
 */
const boundsOneRequestsScan = Effect.fn(function* boundsOneRequestsScan(world: World, { hidden, visible }: ShopWindow) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  const fillers = `catalog.products where tenant_id = '${world.tenantA}'
    and (product_id::text like '00000000-0000-4000-8000-%' or product_id::text like 'ffffffff-ffff-4fff-bfff-%')`;
  for (const prefix of ['00000000-0000-4000-8000-', 'ffffffff-ffff-4fff-bfff-']) {
    yield* world.sql(
      `insert into catalog.products
         (product_id, tenant_id, lifecycle_state, created_by_action_invocation_id, created_by_principal_id)
       select ('${prefix}' || lpad(n::text, 12, '0'))::uuid, '${world.tenantA}', 'ACTIVE',
              gen_random_uuid(), gen_random_uuid()
       from generate_series(1, ${BEYOND_BUDGET}) n`,
    );
  }
  const [first, second] = visible;
  expect(yield* walkProducts(world, products, { hidden, limit: 1 })).toStrictEqual([
    // The budget ended among the candidates before every visible Product.
    { continues: true, productIds: [] },
    // A further visible Product was found, so the next page starts after the listed one.
    { continues: true, productIds: [first] },
    // The budget ended after this one: the page continues although nothing visible follows.
    { continues: true, productIds: [second] },
    { continues: false, productIds: [] },
  ]);
  yield* world.sql(
    `update catalog.products set lifecycle_state = 'DRAFT' where product_id in (select product_id from ${fillers})`,
  );
});

/** Another storefront, Tenant, Channel, credential, session or context gets no Product and no cursor position. */
const refusesOtherProductRequests = Effect.fn(function* refusesOtherProductRequests(
  world: World,
  { shown, visible }: ShopWindow,
) {
  const token = yield* world.accessToken(world.storefront);
  const products = productRequests(world, token);
  const first = yield* expectProducts(world, yield* products.list('locale=en&limit=1'));
  const cursor = first.nextCursor ?? '';
  expect(cursor).not.toBe('');
  const tampered = `${cursor.slice(0, -2)}${cursor.endsWith('AA') ? 'BB' : 'AA'}`;
  for (const query of [
    `locale=en&limit=1&cursor=${tampered}`,
    'locale=en&limit=1&cursor=AAAA',
    `locale=cs-CZ&limit=1&cursor=${cursor}`,
    `locale=en&limit=1&marketId=${world.marketId}&cursor=${cursor}`,
  ]) {
    yield* expectProblem(world, yield* products.list(query), 400, 'REQUEST_INVALID');
  }
  const otherTenant = productRequests(world, yield* world.accessToken(world.foreignShop));
  yield* expectProblem(world, yield* otherTenant.list(`locale=en&limit=1&cursor=${cursor}`), 400, 'REQUEST_INVALID');

  for (const client of [world.unregistered, world.foreignStorefront]) {
    const foreign = productRequests(world, yield* world.accessToken(client));
    yield* expectProblem(world, yield* foreign.list(), 403, 'STOREFRONT_NOT_CURRENT');
    yield* expectProblem(world, yield* foreign.detail(shown), 403, 'STOREFRONT_NOT_CURRENT');
  }
  // A Current storefront of another Tenant has no Market or rules of its own: nothing of Tenant A reaches it.
  for (const answer of [yield* otherTenant.list(), yield* otherTenant.detail(shown)]) {
    yield* expectProblem(world, answer, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
    expectNoTrace(answer.text, visible);
  }

  yield* expectProblem(
    world,
    yield* world.storefrontCall({ bearer: token, channel: 'B2B', path: 'products?locale=en' }),
    403,
    'STOREFRONT_CHANNEL_FORBIDDEN',
  );
  const cookie = yield* signIn(world);
  for (const path of ['products?locale=en', `products/${shown}?locale=en`]) {
    yield* expectProblem(
      world,
      yield* world.storefrontCall({ bearer: token, cookie, path }),
      401,
      'CUSTOMER_SESSION_INVALID',
    );
    const anonymous = yield* world.storefrontCall({ bearer: world.storefront.secret, path });
    yield* expectProblem(world, anonymous, 401, 'STOREFRONT_AUTHENTICATION_FAILED');
  }
});

/** Without Assortment nothing is decided, so no Product is answered, hidden or not. */
const refusesProductsWithoutAssortment = Effect.fn(function* refusesProductsWithoutAssortment(
  world: World,
  { shown, visible }: ShopWindow,
) {
  const products = productRequests(world, yield* world.accessToken(world.storefront));
  expect((yield* products.list()).status).toBe(200);
  yield* world.processes.get(assortment)?.child.kill().pipe(Effect.orDie) ?? Effect.void;
  const list = yield* products.list();
  yield* expectProblem(world, list, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
  expectNoTrace(list.text, visible);
  expect(list.text).not.toContain('Observed sample');
  const detail = yield* products.detail(shown);
  yield* expectProblem(world, detail, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
  expect(detail.text).not.toContain('Observed sample');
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
  'the Commerce Storefront API',
  (suite) => {
    suite.effect(
      'token -> edge -> owners: Market context, anonymous Products, a signed-in customer; refusals fail closed',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* composedStorefrontContext() {
              const world = yield* makeWorld(accessCase);
              yield* answersContext(world);
              yield* namesTheCustomersProfiles(world);
              const session = yield* servesSignedInCustomer(world);
              yield* changesTheAddressBook(world, session);
              yield* refusesTheCustomerElsewhere(world, session);
              yield* deniesRevokedPermissions(world, session);
              yield* refusesOtherCredentials(world);
              yield* refusesOtherContexts(world);
              const window = yield* seedShopWindow(world);
              yield* browsesProductsAnonymously(world, window);
              yield* answersAsIfOnlyTheVisibleExisted(world, window);
              yield* boundsOneRequestsScan(world, window);
              yield* refusesOtherProductRequests(world, window);
              // The last two stop owner processes for good.
              yield* refusesProductsWithoutAssortment(world, window);
              yield* failsClosed(world);
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      600_000,
    );
  },
);
