import { apiKey } from '@better-auth/api-key';
import {
  ActiveApplicationCompositionSnapshotSchema,
  DatabaseConfig,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  PARTY_REGISTRY_REQUEST_IDENTITY,
  SHARED_RUNTIME_IDENTITY,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  applicationCompositionContentRevision,
  loadDatabaseConfig,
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
import { makeGatewayScopeGrantRegistrar } from '@app/core-runtime/testing/actions';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { betterAuth } from 'better-auth';
import {
  Clock,
  ConfigProvider,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Schema,
  Scope,
} from 'effect';
import { expect } from 'effect-rstest';
import { HttpEffect, HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';
import { ChildProcess } from 'effect/process';
import { SignJWT, exportJWK, generateKeyPair, importJWK } from 'jose';
import type { JWTPayload } from 'jose';
import { StorefrontContextResponseSchema } from '../../../../packages/commerce-storefront-api-contracts/src/context.ts';
import { StorefrontProblemSchema } from '../../../../packages/commerce-storefront-api-contracts/src/problems.ts';
import {
  StorefrontProductsDetailResponseSchema,
  StorefrontProductsListResponseSchema,
} from '../../../../packages/commerce-storefront-api-contracts/src/products.ts';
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
import {
  explicitEntries,
  grantExplicitRole,
  grantTrustAuthority,
} from '../../../../scripts/postgres/runtime-role-bootstrap.mts';
import type { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import type { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import type { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import type { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import type { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import { ModuleApiTransportLive } from '../../src/module-api/transport.ts';
import { ultramodernDeliveryUnit } from '../../shared/ultramodern-build.ts';
import type { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import type { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';
import {
  PORTAL_PASSWORD,
  PORTAL_TRUSTED_ORIGIN,
  externalIdentityDeployment,
  externalIdentityGrant,
  grantCustomerRuntimePrivileges,
  portalRealmEnvironment,
  seedPortalCustomer,
  seedRetailProfile,
  sqlOf,
} from '../support/commerce-storefront-customer.ts';
import { openPgPool } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { noopScopeGrantRegistrar, scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { startNativeHttpServer } from '../support/native-http-server.ts';

/*
 * The composed world of the Commerce Storefront API proofs: the production Shell API, the real edge and owner
 * processes over one isolated case database, a Current storefront with its Market, and the storefront's requests.
 * Every authorization answer is the engine's.
 */

/** What a suite, as the composition root of its world, supplies: the constructors only a test file may import. */
export interface WorldComposition {
  readonly makeAuthDatabase: typeof makeAuthDatabase;
  readonly makeAuthenticationServiceDouble: typeof makeAuthenticationServiceDouble;
  readonly makeCommerceExternalIdentityDeployment: typeof makeCommerceExternalIdentityDeployment;
  readonly makeCompositionSnapshot: typeof makeCompositionSnapshot;
  readonly makeGatewayIssuerLayer: typeof makeGatewayIssuerLayer;
  readonly makeInstalledModuleCatalogLoader: typeof makeInstalledModuleCatalogLoader;
  readonly makeShellAuthenticationApiRuntime: typeof makeShellAuthenticationApiRuntime;
}

export const edge = 'commerce-storefront-api';
export const registry = 'storefront-registry';
export const customerContext = 'commerce-customer-context';
export const marketCatalog = 'commerce-market-catalog';
export const catalog = 'catalog';
export const assortment = 'assortment';
export const paymentTermCatalog = 'payment-term-catalog';
export const privacy = 'privacy';
export const partyRegistry = 'party-registry';
export const inventory = 'inventory';
export const availability = 'availability';
export const pricing = 'pricing';
export const owners = [registry, customerContext, marketCatalog, catalog, assortment, edge] as const;
export type Unit =
  | (typeof owners)[number]
  | typeof availability
  | typeof inventory
  | typeof partyRegistry
  | typeof paymentTermCatalog
  | typeof pricing
  | typeof privacy;
const prefixes = {
  [assortment]: '/assortment-api',
  [availability]: '/availability-api',
  [catalog]: '/catalog-api',
  [customerContext]: '/commerce-customer-context-api',
  [edge]: '/commerce-storefront-api-api',
  [inventory]: '/inventory-api',
  [marketCatalog]: '/commerce-market-catalog-api',
  [partyRegistry]: '/party-registry-api',
  [paymentTermCatalog]: '/payment-term-catalog-api',
  [pricing]: '/pricing-api',
  [privacy]: '/privacy-api',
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
/** The correlation id every storefront request of this world carries, and every answer must repeat. */
export const storefrontCorrelationId = 'd24-composed';
const authSecret = 'commerce-storefront-api-context-integration-secret';
const { apiPrefix } = shellAuthenticationApiContract;
const storefrontAppId = 'shop-cz';
const foreignAppId = 'shop-sk';
const storefrontBase = '/commerce-storefront-api-api/storefront/v1';
const contextPath = `${storefrontBase}/context`;

const TokenSchema = Schema.fromJsonString(Schema.Struct({ access_token: Schema.String }));
export const ContextSchema = Schema.fromJsonString(StorefrontContextResponseSchema);
const ProblemSchema = Schema.fromJsonString(StorefrontProblemSchema);
const ProductListSchema = Schema.fromJsonString(StorefrontProductsListResponseSchema);
export const ProductDetailSchema = Schema.fromJsonString(StorefrontProductsDetailResponseSchema);

export const uuid = Effect.sync(() => globalThis.crypto.randomUUID());

export const send = (url: string, init: RequestInit) =>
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

export class ComposedFixtureFailure extends Schema.TaggedError<ComposedFixtureFailure>()('ComposedFixtureFailure', {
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

const applyMigrations = Effect.fn(function* applyMigrations(accessCase: AccessAdminCase, directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  for (const name of (yield* fileSystem.readDirectory(directory)).toSorted()) {
    const migration = `${directory}/${name}/migration.sql`;
    if (yield* fileSystem.exists(migration)) {
      yield* applyMigration(accessCase.databases.admin.connectionString, migration);
    }
  }
});

/** The same login on the case database instead of the configured one. */
const onCaseDatabase = (connectionString: string, accessCase: AccessAdminCase) => {
  const url = new URL(connectionString);
  url.pathname = `/${new URL(accessCase.databases.admin.connectionString).pathname.slice(1)}`;
  return url.toString();
};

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
    [paymentTermCatalog, 'payment_term_catalog'],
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

/** Availability and Inventory as real processes. */
export interface AvailabilityOption {
  /** A module bundled in place of the Availability API entry; absent, the production entry runs. */
  readonly apiModule?: string;
  /** The Inventory Customer Configuration the deployment setting names for Tenant A. */
  readonly customerConfigurationId: string;
  /** Further settings of the Availability process, for a substituted entry. */
  readonly environment?: Readonly<Record<string, string>>;
  /** Customer Context's purchasing context key: 32 bytes in base64. */
  readonly purchasingContextKey: string;
}

/** Pricing as a real process, with the operator's setup for the display price (ADR-0035). */
export interface PricingOption {
  /** Customer Context's purchasing context key: 32 bytes in base64. */
  readonly purchasingContextKey: string;
  /**
   * Whether the operator switched Pricing's relay of a signed-in customer on by name. Without it the same destinations
   * hold only the opt-ins made for other sources.
   */
  readonly relay: boolean;
}

export interface WorldOptions {
  /**
   * Further storefront Principals of Tenant A the Shell is configured for, with the application each is bound to and
   * the companies it may sell for. Their registrations and Markets are the suite's to seed.
   */
  readonly additionalStorefronts?: readonly ConfiguredStorefront[];
  readonly availability?: AvailabilityOption;
  /**
   * Privacy and Party Registry as real processes, so that the relayed customer reaches them. Needs
   * `customerDelegation`.
   */
  readonly consentOwners?: boolean;
  /** The operator's setup for relaying a signed-in customer from Privacy: its release, enrolment and grants. */
  readonly customerDelegation?: boolean;
  /**
   * Payment Term Catalog as a real process, and the operator's grant that lets the Shell relay a signed-in customer
   * from Customer Context to it.
   */
  readonly paymentTerms?: boolean;
  readonly pricing?: PricingOption;
  /** The deadline of every route, for a suite whose proof is not about time and must hold on a loaded machine. */
  readonly routeDeadlineMillis?: number;
  /** A suite's own fault or limit setting of one process, applied over the environment the world gives it. */
  readonly unitEnvironment?: (
    unit: Unit,
    environment: Readonly<Record<string, string>>,
  ) => Readonly<Record<string, string>>;
}

/**
 * A fault a suite places on the Shell as the edge and the owners reach it: every delegation, assertion and relayed owner
 * call passes through. `forward` serves the request as the Shell would; it may be called at most once.
 */
export type ShellInterceptor = (
  request: { readonly headers: Headers; readonly method: string; readonly pathname: string },
  forward: Effect.Effect<Response>,
) => Effect.Effect<Response>;

interface ShellTraffic {
  interceptor: ShellInterceptor | null;
}

const storefrontContext = 'gateway-context';

/**
 * The setup with Privacy and Party Registry running, and a workload the operator lets obtain a customer context for
 * Privacy as itself, without a storefront. It is not the revalidation Principal, which holds no other grant.
 */
const withConsentOwners = (
  setup: ReturnType<typeof withPaymentTerms>,
  options: WorldOptions,
  direct: { readonly principalId: string; readonly tenantId: string },
) => {
  if (options.consentOwners !== true) {
    return setup;
  }
  const units: readonly Unit[] = [...setup.units, partyRegistry, privacy];
  const { principalId, tenantId } = direct;
  return {
    ...setup,
    grants: [...setup.grants, externalIdentityGrant(storefrontContext, principalId, tenantId, privacy)],
    units,
    verifiers: [...setup.verifiers, direct],
  };
};

/** What one process is given: the world's environment, with the suite's own settings applied over it. */
const processEnvironment = (options: WorldOptions, unit: Unit, environment: Readonly<Record<string, string>>) =>
  options.unitEnvironment?.(unit, environment) ?? environment;

interface ConfiguredStorefront {
  readonly sellingLegalEntityIds: readonly string[];
  readonly storefrontAppId: string;
}

const revalidation = 'delegation-revalidate';

/**
 * Privacy under the shared runtime role, and Party Registry under its own request role: the grants and the trust
 * enrollment of the deployment's role bootstrap, for these identities and this case database only. No role or password
 * of the server changes. Party Registry reads its scope from grants the Shell's issuer registers.
 */
const prepareConsentOwners = Effect.fn(function* prepareConsentOwners(
  accessCase: AccessAdminCase,
  options: WorldOptions,
  direct: { readonly principalId: string; readonly tenantId: string },
) {
  if (options.consentOwners !== true) {
    return { partyDatabaseUrl: '', registrar: noopScopeGrantRegistrar };
  }
  const sql = sqlOf(accessCase);
  // What lets the Shell read a customer's Principal Auth Binding while it admits them for the direct workload.
  yield* sql(
    `insert into core.access_workload_bindings (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
     values (gen_random_uuid(), gen_random_uuid(), '${direct.tenantId}', '${direct.principalId}',
             'core.identity-provider', 'active')`,
  );
  for (const directory of [
    `${c14AppRoot}/verticals/${partyRegistry}/drizzle-contacts`,
    `${c14AppRoot}/verticals/${partyRegistry}/drizzle`,
    `${c14AppRoot}/verticals/${privacy}/drizzle`,
  ]) {
    yield* applyMigrations(accessCase, directory);
  }
  yield* sql('grant usage on schema privacy to ontos_runtime');
  yield* sql('grant select, insert, update, delete on all tables in schema privacy to ontos_runtime');
  yield* sql('grant usage, select on all sequences in schema privacy to ontos_runtime');
  yield* sql('grant execute on all functions in schema privacy to ontos_runtime');
  const identities = [PARTY_REGISTRY_REQUEST_IDENTITY, SHELL_GATEWAY_ISSUER_IDENTITY];
  for (const { id } of identities) {
    const entry = explicitEntries.find(({ identity }) => identity.id === id);
    if (entry === undefined) {
      return yield* new ComposedFixtureFailure({ reason: `No role grants of ${id}` });
    }
    yield* grantExplicitRole(accessCase.admin, entry).pipe(Effect.orDie);
  }
  yield* grantTrustAuthority(accessCase.admin, [SHARED_RUNTIME_IDENTITY.id, ...identities.map(({ id }) => id)]).pipe(
    Effect.orDie,
  );
  const [party, issuer] = yield* Effect.forEach(
    identities,
    (identity) =>
      loadDatabaseConfig({ identity }).pipe(
        Effect.map(({ connectionString }) => onCaseDatabase(connectionString, accessCase)),
        Effect.orDie,
      ),
    { concurrency: 1 },
  );
  return {
    partyDatabaseUrl: party ?? '',
    registrar: makeGatewayScopeGrantRegistrar(yield* openPgPool(issuer ?? '', 2)),
  };
});

/** What differs with that setup: the releases the Shell relays between, which need no process, and their grants. */
const delegationSetupOf = (input: {
  readonly privacyModule: { readonly providerKeyId: string };
  readonly relays: boolean;
  readonly revalidator: { readonly principalId: string; readonly tenantId: string };
  readonly storefrontPrincipalId: string;
}) => {
  const { privacyModule, relays, revalidator, storefrontPrincipalId } = input;
  if (!relays) {
    return { grants: [], installedApps: [...owners], moduleKeys, relayingModules: [], verifiers: [] };
  }
  const { principalId, tenantId } = revalidator;
  return {
    grants: [
      externalIdentityGrant(storefrontContext, storefrontPrincipalId, tenantId, 'privacy'),
      externalIdentityGrant(revalidation, principalId, tenantId, customerContext),
      externalIdentityGrant(revalidation, principalId, tenantId, partyRegistry),
    ],
    installedApps: [...owners, privacy, partyRegistry],
    moduleKeys: [...moduleKeys, 'privacy.core', 'party.registry'],
    relayingModules: [{ appId: 'privacy' as const, key: privacyModule }],
    verifiers: [revalidator],
  };
};

/** The same setup with Payment Term Catalog installed and the customer's relay to it granted. */
const withPaymentTerms = (
  setup: ReturnType<typeof delegationSetupOf>,
  options: WorldOptions,
  revalidator: { readonly principalId: string; readonly tenantId: string },
) => {
  const units: readonly Unit[] = owners;
  if (options.paymentTerms !== true) {
    return { ...setup, units };
  }
  const { principalId, tenantId } = revalidator;
  const withCatalog: readonly Unit[] = [...units, paymentTermCatalog];
  return {
    ...setup,
    grants: [...setup.grants, externalIdentityGrant(revalidation, principalId, tenantId, paymentTermCatalog)],
    installedApps: [...setup.installedApps, paymentTermCatalog],
    moduleKeys: [...setup.moduleKeys, 'payment.term-catalog'],
    units: withCatalog,
    verifiers: [revalidator],
  };
};

/** Pricing calls other owners, so a world that runs it binds its module credential. */
const pricingCallers = <Key>(options: WorldOptions, key: Key): readonly Key[] =>
  options.pricing === undefined ? [] : [key];

const purchasingContextKeyOf = ({ availability: stock, pricing: prices }: WorldOptions) =>
  prices?.purchasingContextKey ?? stock?.purchasingContextKey ?? '';

/** Pricing installed, the storefront's customer context for it, and the destinations its relay would reach. */
const withPricing = (
  setup: ReturnType<typeof withConsentOwners>,
  options: WorldOptions,
  input: {
    readonly revalidator: { readonly principalId: string; readonly tenantId: string };
    readonly storefrontPrincipalId: string;
  },
) => {
  if (options.pricing === undefined) {
    return setup;
  }
  const { principalId, tenantId } = input.revalidator;
  const named = options.pricing.relay ? { sourceAudience: pricing } : {};
  const units: readonly Unit[] = [...setup.units, pricing];
  return {
    ...setup,
    grants: [
      ...setup.grants,
      externalIdentityGrant(storefrontContext, input.storefrontPrincipalId, tenantId, pricing),
      ...[customerContext, catalog, marketCatalog].map((destination) => ({
        ...externalIdentityGrant(revalidation, principalId, tenantId, destination),
        ...named,
      })),
    ],
    installedApps: [...setup.installedApps, pricing],
    moduleKeys: [...setup.moduleKeys, 'commerce.pricing'],
    units,
    verifiers: [input.revalidator],
  };
};

const preparePricing = Effect.fn(function* preparePricing(accessCase: AccessAdminCase, options: WorldOptions) {
  if (options.pricing === undefined) {
    return yield* Effect.void;
  }
  const sql = sqlOf(accessCase);
  yield* applyMigrations(accessCase, `${c14AppRoot}/verticals/${pricing}/drizzle`);
  yield* sql('grant usage on schema pricing to ontos_runtime');
  yield* sql('grant select, insert, update, delete on all tables in schema pricing to ontos_runtime');
  yield* sql('grant usage, select on all sequences in schema pricing to ontos_runtime');
  yield* sql('grant execute on all functions in schema pricing to ontos_runtime');
  return yield* Effect.void;
});

/** Inventory's and Availability's own migrations and what the release adds when a suite serves Availability. */
const prepareStockOwners = Effect.fn(function* prepareStockOwners<Key extends { readonly providerKeyId: string }>(
  accessCase: AccessAdminCase,
  options: WorldOptions,
  availabilityModule: Key,
) {
  const none = { installedApps: [], moduleKeys: [], relayingModules: [], units: [] };
  if (options.availability === undefined) {
    return none satisfies StockOwners<Key>;
  }
  const sql = sqlOf(accessCase);
  yield* applyMigrations(accessCase, `${c14AppRoot}/verticals/${inventory}/drizzle`);
  yield* applyMigrations(accessCase, `${c14AppRoot}/verticals/${availability}/drizzle`);
  yield* sql('grant usage on schema inventory to ontos_runtime');
  yield* sql('grant select, insert, update, delete on all tables in schema inventory to ontos_runtime');
  yield* sql('grant usage, select on all sequences in schema inventory to ontos_runtime');
  yield* sql('grant execute on all functions in schema inventory to ontos_runtime');
  return {
    installedApps: [inventory, availability],
    moduleKeys: ['commerce.inventory', 'commerce.availability'],
    relayingModules: [availabilityModule],
    units: [inventory, availability],
  } satisfies StockOwners<Key>;
});

interface StockOwners<Key> {
  readonly installedApps: readonly string[];
  readonly moduleKeys: readonly string[];
  readonly relayingModules: readonly Key[];
  readonly units: readonly Unit[];
}

const makeCompositionFor = Effect.fn(function* makeComposition(
  ports: ReadonlyMap<string, number>,
  makeSnapshot: WorldComposition['makeCompositionSnapshot'],
  installedApps: readonly string[],
) {
  const contracts = yield* Effect.forEach(
    installedApps,
    (vertical) => deriveOntosModuleDeploymentContract({ vertical, workspaceRoot: c14AppRoot }),
    { concurrency: 2 },
  );
  // The fixture Shell offers exactly the Core capabilities the composed releases require.
  const shellDeployment = { appId: 'shell-super-app' as const, buildMarker: ultramodernDeliveryUnit.buildMarker };
  const base = yield* makeSnapshot(contracts, Duration.toMillis(Duration.minutes(30)), {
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
const makePrincipals = Effect.fn(function* makePrincipals(
  accessCase: AccessAdminCase,
  openAuthDatabase: WorldComposition['makeAuthDatabase'],
) {
  const database = yield* openAuthDatabase({ connectionString: accessCase.databases.admin.connectionString });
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
  /** A new managed key of one existing principal. */
  const bindKey = Effect.fn(function* bindKey(principalId: string, tenantId: string) {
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
  const principal = Effect.fn(function* principal(tenantId: string, workload: 'module' | 'storefront') {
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
    return yield* bindKey(principalId, tenantId);
  });
  return { bindKey, principal };
});

export const seedStorefront = Effect.fn(function* seedStorefront(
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

/** One ACTIVE Market of the company, associated with one Storefront for one Channel: by default the world's, B2C. */
export const seedMarket = Effect.fn(function* seedMarket(
  accessCase: AccessAdminCase,
  input: {
    readonly appId?: string;
    /** Unique per company: a suite that seeds several Markets names each. */
    readonly businessCode?: string;
    readonly channel?: 'B2B' | 'B2C';
    readonly sellingLegalEntityId: string;
    readonly tenantId: string;
  },
) {
  const sql = sqlOf(accessCase);
  const marketId = yield* uuid;
  const definitionId = yield* uuid;
  const associationId = yield* uuid;
  const actor = yield* uuid;
  const { sellingLegalEntityId: seller, tenantId } = input;
  const { appId = storefrontAppId, businessCode = 'D24_CZ', channel = 'B2C' } = input;
  // One instant for the Market's definition and lifecycle: Pricing compares their effective periods exactly.
  const effectiveFrom = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 2 }));
  yield* sql(
    `insert into commerce_market_catalog.markets
       (market_id, tenant_id, selling_legal_entity_id, business_code, created_by_action_invocation_id,
        created_by_principal_id, recorded_at)
     values ('${marketId}', '${tenantId}', '${seller}', '${businessCode}', '${yield* uuid}', '${actor}',
             now() - interval '2 day')`,
  );
  yield* sql(
    `insert into commerce_market_catalog.market_definition_revisions
       (market_definition_revision_id, tenant_id, market_id, selling_legal_entity_id, revision_number, purpose, channels,
        jurisdictions, supported_locales, effective_from, change_reason, action_invocation_id, acting_principal_id, recorded_at)
     values ('${definitionId}', '${tenantId}', '${marketId}', '${seller}', 1, 'D24 composed proof', '["${channel}"]'::jsonb,
             '[{"code":"CZ","kind":"COUNTRY"}]'::jsonb, '["cs-CZ"]'::jsonb, '${effectiveFrom}', 'D24 fixture',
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
     values ('${tenantId}', '${marketId}', '${seller}', 1, 'ACTIVE', '${effectiveFrom}', 'D24 fixture',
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
     values ('${tenantId}', '${associationId}', 1, '${marketId}', '${definitionId}', '${seller}', '${appId}',
             '${channel}', now() - interval '1 day', 'MIGRATION', 'd24-composed', 'D24 fixture', '${yield* uuid}', '${actor}',
             now() - interval '2 day')`,
  );
  yield* sql(
    `insert into commerce_market_catalog.market_catalog_completeness_generations (tenant_id, generation, last_action_invocation_id)
     values ('${tenantId}', 1, '${yield* uuid}')
     on conflict (tenant_id)
     do update set generation = commerce_market_catalog.market_catalog_completeness_generations.generation + 1`,
  );
  return marketId;
});

/** One Principal of its own for each further configured storefront. */
const makeStorefrontClients = <Client extends object, Failure, Requirements>(
  principal: Effect.Effect<Client, Failure, Requirements>,
  { additionalStorefronts = [] }: WorldOptions,
) =>
  Effect.forEach(
    additionalStorefronts,
    (configured) => principal.pipe(Effect.map((client) => ({ ...client, ...configured }))),
    { concurrency: 1 },
  );

/**
 * The local route limits with a Product list deadline so long that only the page budget can end a scan, or with the
 * suite's one deadline for every route.
 */
const withDeadlines = (limits: string, { routeDeadlineMillis }: WorldOptions) =>
  routeDeadlineMillis === undefined
    ? limits.replace(/(?<listDeadline>"products\.list":\{"deadlineMillis":)\d+/u, '$<listDeadline>60000')
    : limits.replaceAll(/(?<deadline>"deadlineMillis":)\d+/gu, `$<deadline>${routeDeadlineMillis}`);

const RouteLimitsSchema = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Number)),
);

/** The stated route limits with the deadline of the named routes replaced, for a suite that provokes it. */
export const withRouteDeadline = (limits: string, routeKeys: readonly string[], deadlineMillis: number) => {
  const stated = Schema.decodeUnknownSync(RouteLimitsSchema)(limits);
  const replaced = { ...stated };
  for (const routeKey of routeKeys) {
    expect(Object.keys(stated)).toContain(routeKey);
    replaced[routeKey] = { ...stated[routeKey], deadlineMillis };
  }
  return Schema.encodeSync(RouteLimitsSchema)(replaced);
};

export const makeWorld = Effect.fn(function* makeWorld(
  accessCase: AccessAdminCase,
  composed: WorldComposition,
  worldOptions: WorldOptions = {},
) {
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
  const { bindKey, principal } = yield* makePrincipals(accessCase, composed.makeAuthDatabase);
  const storefront = yield* principal(tenantA, 'storefront');
  const unregistered = yield* principal(tenantA, 'storefront');
  const foreignStorefront = yield* principal(tenantB, 'storefront');
  const additionalStorefronts = yield* makeStorefrontClients(principal(tenantA, 'storefront'), worldOptions);
  const edgeModule = yield* principal(tenantA, 'module');
  const customerModule = yield* principal(tenantA, 'module');
  const assortmentModule = yield* principal(tenantA, 'module');
  const privacyModule = yield* principal(tenantA, 'module');
  // A service Principal that exists only so the Shell can ask Commerce about a customer session.
  const revalidator = yield* principal(tenantA, 'module');
  const directWorkload = yield* principal(tenantA, 'module');
  const pricingModule = yield* principal(tenantA, 'module');
  const delegation = withPricing(
    withConsentOwners(
      withPaymentTerms(
        delegationSetupOf({
          privacyModule,
          relays: worldOptions.customerDelegation === true,
          revalidator,
          storefrontPrincipalId: storefront.principalId,
        }),
        worldOptions,
        revalidator,
      ),
      worldOptions,
      directWorkload,
    ),
    worldOptions,
    { revalidator, storefrontPrincipalId: storefront.principalId },
  );
  yield* preparePricing(accessCase, worldOptions);
  const consent = yield* prepareConsentOwners(accessCase, worldOptions, directWorkload);
  const stock = yield* prepareStockOwners(accessCase, worldOptions, yield* principal(tenantA, 'module'));
  for (const tenant of [tenantA, tenantB]) {
    for (const moduleKey of [...delegation.moduleKeys, ...stock.moduleKeys]) {
      yield* sql(
        `insert into core.tenant_module_states (tenant_module_state_id, tenant_id, module_key, state)
         values (gen_random_uuid(), '${tenant}', '${moduleKey}', 'active')
         on conflict (tenant_id, module_key) do update set state = 'active'`,
      );
    }
  }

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
  const customerWorkloads = [storefront, foreignShop, ...additionalStorefronts].map(({ principalId, tenantId }) => ({
    principalId,
    tenantId,
  }));

  const ports = new Map(yield* nativePorts([...delegation.installedApps, ...stock.installedApps]));
  const customerContextOrigin = `http://127.0.0.1:${ports.get(customerContext) ?? 0}`;
  const { contracts, snapshot } = yield* makeCompositionFor(ports, composed.makeCompositionSnapshot, [
    ...delegation.installedApps,
    ...stock.installedApps,
  ]);
  const verificationWorkloads = [...customerWorkloads, ...delegation.verifiers];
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
      ...stock.relayingModules.map((key) => moduleBinding(key, availability)),
      ...pricingCallers(worldOptions, pricingModule).map((key) => moduleBinding(key, pricing)),
      ...delegation.relayingModules.map(({ appId, key }) => moduleBinding(key, appId)),
    ]),
    ONTOS_GATEWAY_PUBLIC_JWKS: publicJwks,
    ONTOS_STOREFRONT_CLIENT_BINDINGS: JSON.stringify([
      clientBinding(storefront, storefrontAppId, companyA),
      clientBinding(unregistered, 'shop-unknown', companyA),
      clientBinding(foreignStorefront, storefrontAppId, companyB),
      clientBinding(foreignShop, foreignAppId, companyB),
      ...additionalStorefronts.map(({ principalId, sellingLegalEntityIds, storefrontAppId: appId, tenantId }) => ({
        principalId,
        sellingLegalEntityIds,
        storefrontAppId: appId,
        tenantId,
      })),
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
  const issuerLayer = composed
    .makeGatewayIssuerLayer({
      currentTimeSeconds: clock.currentTimeMillis.pipe(Effect.map((milliseconds) => Math.floor(milliseconds / 1000))),
      generateJti: uuid,
      loadAdmission: Effect.succeed({
        audiences: new Map(
          snapshot.composition.modules.map(
            (module) => [module.deployment.appId, module.deployment.buildMarker] as const,
          ),
        ),
        revision,
      }),
      loadConfig: Effect.succeed(issuerConfiguration),
    })
    .pipe(Layer.provide(scopeGrantRegistrarLayer(consent.registrar)));
  const installed = yield* composed.makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const composition = makeActiveApplicationCompositionService(Effect.succeed(snapshot));
  // The production Commerce external-identity deployment, asking the real Customer Context process about sessions.
  const commerceIdentity = composed.makeCommerceExternalIdentityDeployment(
    externalIdentityDeployment({
      additionalGrants: delegation.grants,
      providerOrigin: customerContextOrigin,
      workloads: customerWorkloads,
    }),
  );
  const runtime = composed.makeShellAuthenticationApiRuntime(
    Layer.succeed(AuthenticationService, composed.makeAuthenticationServiceDouble()),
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
  // The Shell has a scope of its own, so that a suite can take it down while the owners and the edge stay up.
  const shellScope = yield* Scope.fork(yield* Effect.scope);
  const shellFault = { matches: (_pathname: string) => false };
  const shellTraffic: ShellTraffic = { interceptor: null };
  const serveShell = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === '/composition') {
      return new Response(encodedSnapshot, { headers: { 'content-type': 'application/json' } });
    }
    if (url.pathname.startsWith(`${apiPrefix}/module-api/`)) {
      url.pathname = url.pathname.slice(apiPrefix.length);
      return await moduleTransport.handler(new Request(url, request), Context.empty());
    }
    return await handler.handler(request);
  };
  const shell = yield* startNativeHttpServer(async (request) => {
    const { pathname } = new URL(request.url);
    if (shellFault.matches(pathname)) {
      return new Response(null, { status: 503 });
    }
    const { interceptor } = shellTraffic;
    if (interceptor === null) {
      return await serveShell(request);
    }
    const answer = interceptor(
      { headers: request.headers, method: request.method, pathname },
      Effect.promise(async () => await serveShell(request)),
    ).pipe(Effect.map(HttpServerResponse.fromWeb));
    // Effect's own web adapter runs the fault, and interrupts it when the caller gives up on the request.
    return await HttpEffect.toWebHandler(answer)(new Request(request.url));
  }).pipe(Effect.provideService(Scope.Scope, shellScope));
  const intercept = (interceptor: ShellInterceptor) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        shellTraffic.interceptor = interceptor;
      }),
      () =>
        Effect.sync(() => {
          shellTraffic.interceptor = null;
        }),
    );
  /** Outages of the Shell as the edge and the owners see them. */
  const shellOutage = {
    /** Answers 503 to every request whose path matches, until restored. */
    failing: (matches: (pathname: string) => boolean) =>
      Effect.sync(() => {
        shellFault.matches = matches;
      }),
    restored: Effect.sync(() => {
      shellFault.matches = () => false;
    }),
    /** Closes the Shell's listener and connections for good: every later request is refused at the socket. */
    stopped: Scope.close(shellScope, Exit.void),
  };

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
  const routeLimits = withDeadlines(localLimits, worldOptions);
  expect(routeLimits).not.toBe(localLimits);
  /** Only the three modules that call other modules hold a module credential. */
  const environmentOf = (unit: Unit) => {
    if (unit === privacy) {
      return { ...ownerEnvironment, ONTOS_GATEWAY_MODULE_API_KEY: privacyModule.secret };
    }
    if (unit === partyRegistry) {
      return { ...ownerEnvironment, PARTY_REGISTRY_DATABASE_URL: consent.partyDatabaseUrl };
    }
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
    if (unit === pricing) {
      return { ...ownerEnvironment, ONTOS_GATEWAY_MODULE_API_KEY: pricingModule.secret };
    }
    return unit === customerContext
      ? {
          ...ownerEnvironment,
          ...portalRealmEnvironment({
            databaseUrl: accessCase.databases.runtime.connectionString,
            origin: customerContextOrigin,
            workloads: verificationWorkloads,
          }),
          ONTOS_GATEWAY_MODULE_API_KEY: customerModule.secret,
          ONTOS_PURCHASING_CONTEXT_KEY: purchasingContextKeyOf(worldOptions),
        }
      : ownerEnvironment;
  };
  const stockEnvironment = () => ({
    ...ownerEnvironment,
    ...worldOptions.availability?.environment,
    ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS: JSON.stringify([
      { customerConfigurationId: worldOptions.availability?.customerConfigurationId, tenantId: tenantA },
    ]),
    ONTOS_GATEWAY_MODULE_API_KEY: stock.relayingModules[0]?.secret ?? '',
  });
  const processes = new Map<Unit, Effect.Success<ReturnType<typeof startProductOwner>>>();
  const originOf = (unit: Unit) => processes.get(unit)?.origin ?? '';
  const substitutedApiOf = (unit: Unit) => (unit === availability ? worldOptions.availability?.apiModule : undefined);
  const startedEnvironmentOf = (unit: Unit) =>
    processEnvironment(worldOptions, unit, unit === availability ? stockEnvironment() : environmentOf(unit));
  for (const unit of [...delegation.units, ...stock.units]) {
    const contract = contracts.find(({ deployment }) => deployment.appId === unit);
    const port = ports.get(unit);
    if (contract === undefined || port === undefined) {
      return yield* new ComposedFixtureFailure({ reason: `No release contract of ${unit}` });
    }
    processes.set(
      unit,
      yield* startProductOwner({
        artifacts: yield* buildProductOwner(contract, substitutedApiOf(unit)),
        contract,
        environment: startedEnvironmentOf(unit),
        port,
        portalAuthRealm: unit === customerContext,
        prefix: prefixes[unit],
      }),
    );
  }

  /** `legalEntityId` names the company of a client that is configured for more than one. */
  const accessToken = Effect.fn(function* accessToken(
    client: { readonly principalId: string; readonly secret: string },
    legalEntityId?: string,
  ) {
    const company = legalEntityId === undefined ? '' : `&legal_entity_id=${legalEntityId}`;
    const basic = Buffer.from(`${client.principalId}:${client.secret}`).toString('base64');
    const answer = yield* send(`${shell.origin}${apiPrefix}/auth/oauth2/token`, {
      body: `grant_type=client_credentials${company}`,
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
    headers.set('x-correlation-id', storefrontCorrelationId);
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
    /** The storefront's own correlation id and trace context, for a proof that follows one request. */
    readonly correlationId?: string;
    /** A cookie of the visitor's own technical session at the storefront; the edge knows no such session. */
    readonly guestCookie?: string;
    readonly idempotencyKey?: string;
    readonly method?: string;
    readonly path: string;
    readonly traceparent?: string;
  }) => {
    const headers = new Headers({
      authorization: `Bearer ${call.bearer}`,
      'ontos-channel': call.channel ?? 'B2C',
      'x-correlation-id': call.correlationId ?? storefrontCorrelationId,
    });
    if (call.traceparent !== undefined) {
      headers.set('traceparent', call.traceparent);
    }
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
    additionalStorefronts,
    applicationId,
    availabilityOrigin: originOf(availability),
    bindKey,
    companyA,
    compositionRevision: revision,
    context,
    customer,
    customerInvocations,
    customerModule,
    directWorkload,
    edgeModule,
    edgeOrigin,
    foreignShop,
    foreignStorefront,
    intercept,
    markerOf,
    marketId,
    otherCompanyProfile,
    otherProfile,
    portal,
    privacyModule,
    processes,
    revalidator,
    shellOrigin: shell.origin,
    shellOutage,
    siblingCompany,
    signed,
    sql,
    storefront,
    storefrontCall,
    tenantA,
    unregistered,
  };
});

export type World = Effect.Success<ReturnType<typeof makeWorld>>;

/** Sign-in at the realm's own route; the storefront backend keeps the session cookie it answers. */
export const signIn = Effect.fn(function* signIn(world: World, email: string = world.customer.email) {
  const answer = yield* world.portal('sign-in/email', { body: { email, password: PORTAL_PASSWORD } });
  expect(answer.status, answer.text).toBe(200);
  return answer.headers
    .getSetCookie()
    .map((header) => header.split(';')[0] ?? '')
    .filter((pair) => pair.includes('session_token'))
    .join('; ');
});
export type Answer = Effect.Success<ReturnType<World['context']>>;

export const diagnostics = (world: World) =>
  Effect.forEach([...world.processes], ([unit, process]) =>
    process.diagnostic.pipe(Effect.map((text) => `--- ${unit}\n${text}`)),
  ).pipe(Effect.map((lines) => lines.join('\n')));

export const expectProblem = Effect.fn(function* expectProblem(
  world: World,
  answer: Answer,
  status: number,
  code: string,
) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
  expect(answer.headers.get('content-type')).toContain('application/problem+json');
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(Schema.decodeUnknownSync(ProblemSchema)(answer.text)).toMatchObject({
    code,
    correlationId: storefrontCorrelationId,
    status,
  });
});

/** One anonymous Product request: the storefront's own token and no customer account, cookie or session. */
export const productRequests = (world: World, bearer: string) => {
  const get = (path: string) => world.storefrontCall({ bearer, path });
  return {
    detail: (productId: string, query = 'locale=en') => get(`products/${productId}?${query}`),
    list: (query = 'locale=en') => get(`products?${query}`),
  };
};

export const expectProducts = Effect.fn(function* expectProducts(world: World, answer: Answer) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(answer.headers.get('set-cookie')).toBeNull();
  return Schema.decodeUnknownSync(ProductListSchema)(answer.text);
});
