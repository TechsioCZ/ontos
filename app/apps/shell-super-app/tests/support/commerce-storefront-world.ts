import { MIGRATION_EQUIVALENCES } from '../../../../scripts/migration-equivalence.mts';
import { verifyStorefrontExchange } from './storefront-operation.ts';
import { createHash } from 'node:crypto';
import { apiKey } from '@better-auth/api-key';
import {
  ASSORTMENT_REQUEST_IDENTITY,
  ActiveApplicationCompositionSnapshotSchema,
  DatabaseConfig,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  applicationCompositionContentRevision,
  loadDatabaseConnectionPair,
  validateActiveApplicationCompositionSnapshot,
  DATABASE_POOLS,
  CoreDatabasePool,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionSnapshot } from '@app/core-runtime';
import { CoreDatabase, CoreDatabaseLive } from '@app/core-runtime/db/client';
import { makeGatewayScopeGrantRegistrar, provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { loadSpiceDbConfig } from '@app/core-runtime/access/spicedb-config';
import {
  ActiveApplicationCompositionService,
  ActiveApplicationCompositionServiceContract,
} from '@app/core-runtime/modules/active-application-composition';
import { COMMERCE_PORTAL_AUTH_VERIFY_PATH } from '@app/commerce-customer-context/portal-auth/verification';
import { PARTY_REGISTRY_REQUEST_IDENTITY } from '@app/party-registry-identity-contracts';
import { STOREFRONT_CLIENT_WORKLOAD_KEY } from '@app/shared-contracts';
import { createEffectBffTestHandler, defineEffectBff } from '@modern-js/bff-effect/effect-edge';
import { betterAuth } from 'better-auth';
import {
  Clock,
  Config,
  ConfigProvider,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Redacted,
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
import { manifestEntryForRole } from '../../../../scripts/postgres/database-role-manifest.mts';
import {
  explicitEntries,
  grantExplicitRole,
  grantTrustAuthority,
} from '../../../../scripts/postgres/runtime-role-bootstrap.mts';
import type { makeAuthDatabase } from '../../api/auth/db/client.ts';
import type { makeExternalIdentityProviderDeployment } from '../../api/auth/external-identity-provider-deployment.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import type { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { AuthenticationService } from '../../api/auth/service.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import type { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { ShellInstalledModuleCatalog } from '../../api/modules/installed-module-catalog.ts';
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
import { openPgPool, replacedDatabase } from '../support/access-admin-real-gate-fixture.ts';
import type { AccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { scopeGrantRegistrarLayer } from '../support/gateway-issuer-layer.ts';
import { startNativeHttpServer } from '../support/native-http-server.ts';
import { provisionPlatformModuleCredentials } from '../support/platform-module-credentials.ts';
import type { PlatformModuleCredential } from '../support/platform-module-credentials.ts';

/*
 * The composed world of the Commerce Storefront API proofs: the production Shell API, the real edge and owner
 * processes over one isolated case database, a Current storefront with its Market, and the storefront's requests.
 * Every authorization answer is the engine's.
 */

/** What a suite, as the composition root of its world, supplies: the constructors only a test file may import. */
export interface WorldComposition {
  readonly makeAuthDatabase: typeof makeAuthDatabase;
  readonly makeAuthenticationServiceDouble: typeof makeAuthenticationServiceDouble;
  readonly makeCompositionSnapshot: typeof makeCompositionSnapshot;
  readonly makeExternalIdentityProviderDeployment: typeof makeExternalIdentityProviderDeployment;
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
export const inventory = 'inventory';
export const availability = 'availability';
export const pricing = 'pricing';
export const promotion = 'promotion';
export const content = 'content';
export const partyRegistry = 'party-registry';
export const privacy = 'privacy';
export const owners = [registry, customerContext, marketCatalog, catalog, assortment, edge] as const;
export type Unit =
  | (typeof owners)[number]
  | typeof availability
  | typeof inventory
  | typeof content
  | typeof partyRegistry
  | typeof paymentTermCatalog
  | typeof pricing
  | typeof privacy
  | typeof promotion;
const prefixes = {
  [assortment]: '/assortment-api',
  [availability]: '/availability-api',
  [catalog]: '/catalog-api',
  [content]: '/content-api',
  [customerContext]: '/commerce-customer-context-api',
  [edge]: '/commerce-storefront-api-api',
  [inventory]: '/inventory-api',
  [marketCatalog]: '/commerce-market-catalog-api',
  [partyRegistry]: '/party-registry-api',
  [paymentTermCatalog]: '/payment-term-catalog-api',
  [pricing]: '/pricing-api',
  [privacy]: '/privacy-api',
  [promotion]: '/promotion-api',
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
    const request = new Request(url, init);
    const response = await fetch(request);
    const text = await response.text();
    verifyStorefrontExchange(request, response, text);
    return { headers: response.headers, status: response.status, text };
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

/*
 * The app-host migrator applies exactly one lineage of each reviewed equivalent pair, and a database without a journal
 * starts on the `main` lineage; these case databases are built from raw committed SQL with no journal, so the demo twin
 * (a byte-identical copy) is never applied, exactly as `access-admin-real-gate-fixture.ts` does for Core.
 */
const retiredMigrationDirectories: ReadonlySet<string> = new Set(MIGRATION_EQUIVALENCES.map((pair) => pair.demo));

const applyMigrations = Effect.fn(function* applyMigrations(accessCase: AccessAdminCase, directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  for (const name of (yield* fileSystem.readDirectory(directory)).toSorted()) {
    const migration = `${directory}/${name}/migration.sql`;
    if (!retiredMigrationDirectories.has(name) && (yield* fileSystem.exists(migration))) {
      yield* applyMigration(accessCase.databases.admin.connectionString, migration);
    }
  }
});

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
      if (!retiredMigrationDirectories.has(name) && (yield* fileSystem.exists(migration))) {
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
    if (!retiredMigrationDirectories.has(name) && (yield* fileSystem.exists(migration))) {
      yield* applyMigration(accessCase.databases.admin.connectionString, migration);
    }
  }
  yield* grantCustomerRuntimePrivileges(accessCase);
});

/** The dedicated logins of the world's hosts: the Shell issuer's and the Assortment request login. */
const dedicatedIdentities = [SHELL_GATEWAY_ISSUER_IDENTITY, ASSORTMENT_REQUEST_IDENTITY] as const;

/**
 * Grants the dedicated logins exactly what the deployment's role bootstrap grants them, over the migrated case
 * database: their manifest grants, then the trust routines and the gateway audiences they are enrolled for. The
 * shared runtime login keeps the grants the world gave it.
 */
const grantDedicatedIdentities = Effect.fn(function* grantDedicatedIdentities(accessCase: AccessAdminCase) {
  yield* Effect.forEach(
    dedicatedIdentities,
    (identity) => {
      const entry = manifestEntryForRole(identity.role);
      return entry?.kind === 'explicit'
        ? grantExplicitRole(accessCase.admin, entry).pipe(Effect.orDie)
        : Effect.fail(new ComposedFixtureFailure({ reason: `No explicit grant manifest of ${identity.role}` }));
    },
    { concurrency: 1, discard: true },
  );
  // The bootstrap's trust authority of every enrolled login, as the deployment's role bootstrap grants it.
  yield* grantTrustAuthority(accessCase.admin).pipe(Effect.orDie);
});

/** Availability and Inventory as real processes. */
export interface AvailabilityOption {
  /** The Inventory Customer Configuration the deployment setting names for Tenant A. */
  readonly customerConfigurationId: string;
  /** Customer Context's purchasing context key: 32 bytes in base64. */
  readonly purchasingContextKey: string;
}

/** Pricing as a real process, with the operator's setup for the display price (ADR-0036). */
export interface PricingOption {
  /**
   * Promotion installed beside Pricing as a real process, so Pricing asks it on every price calculation (#1808). With
   * `relay` its pair from Pricing is opted in too.
   */
  readonly promotion?: boolean;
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
  /** Content as a real process, which the edge asks as the storefront workload for the Tenant context. */
  readonly content?: boolean;
  /**
   * Party Registry as a real process, and the operator's opt-in that lets the Shell relay a signed-in customer from
   * Customer Context to it (ADR-0035, amendment of 8 December 2026): the contact check of an invitation.
   */
  readonly invitations?: boolean;
  /**
   * Payment Term Catalog as a real process, which the edge asks as the storefront workload, and the operator's grant
   * that lets the Shell relay a signed-in customer from Customer Context to it (the payment term preference).
   */
  readonly paymentTerms?: boolean;
  readonly pricing?: PricingOption;
  /**
   * Privacy as a real process, the storefront's customer context for it, and the operator's opt-in that lets the Shell
   * relay that customer from Privacy to Customer Context by name.
   */
  readonly privacy?: boolean;
  /** The deadline of every route, for a suite whose proof is not about time and must hold on a loaded machine. */
  readonly routeDeadlineMillis?: number;
  /** A suite's own fault or limit setting of one process, applied over the environment the world gives it. */
  readonly unitEnvironment?: (
    unit: Unit,
    environment: Readonly<Record<string, string>>,
  ) => Readonly<Record<string, string>>;
  /** Processes whose host hands over no module credential, as a deployment that never received its key. */
  readonly withheldModuleKeys?: readonly Unit[];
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

/** What one process is given: the world's environment, with the suite's own settings applied over it. */
const processEnvironment = (options: WorldOptions, unit: Unit, environment: Readonly<Record<string, string>>) =>
  options.unitEnvironment?.(unit, environment) ?? environment;

interface ConfiguredStorefront {
  readonly sellingLegalEntityIds: readonly string[];
  readonly storefrontAppId: string;
}

const revalidation = 'delegation-revalidate';

interface DelegationSetup {
  /** An opt-in for a customer relay names its source module in `sourceAudience` (ADR-0035). */
  readonly grants: readonly (ReturnType<typeof externalIdentityGrant> & { readonly sourceAudience?: string })[];
  readonly installedApps: readonly string[];
  readonly moduleKeys: readonly string[];
  /** Further modules that call other modules, each under the module credential the platform provisions for it. */
  readonly relayingModules: readonly Unit[];
  readonly verifiers: readonly { readonly principalId: string; readonly tenantId: string }[];
}

/** The releases the Shell relays between need no process; with no relay configured there is no grant either. */
const delegationSetupOf = (): DelegationSetup => ({
  grants: [],
  installedApps: [...owners],
  moduleKeys: [...moduleKeys],
  relayingModules: [],
  verifiers: [],
});

/** The same setup with Payment Term Catalog installed and the customer's relay to it from Customer Context granted. */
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
    grants: [
      ...setup.grants,
      // Customer Context's own opt-in names it as the source, as Pricing's names Pricing.
      {
        ...externalIdentityGrant(revalidation, principalId, tenantId, paymentTermCatalog),
        sourceAudience: customerContext,
      },
    ],
    installedApps: [...setup.installedApps, paymentTermCatalog],
    moduleKeys: [...setup.moduleKeys, 'payment.term-catalog'],
    units: withCatalog,
    verifiers: [revalidator],
  };
};

/** The same setup with Content installed. */
const withContent = (
  setup: ReturnType<typeof withPaymentTerms>,
  options: WorldOptions,
): ReturnType<typeof withPaymentTerms> =>
  options.content === true
    ? {
        ...setup,
        installedApps: [...setup.installedApps, content],
        moduleKeys: [...setup.moduleKeys, 'commerce.content'],
        // Content confirms the Storefront of a Channel or Storefront selection with Storefront Registry as the staff
        // requester, relayed under Content's own module credential.
        relayingModules: [...setup.relayingModules, content],
        units: [...setup.units, content],
      }
    : setup;

/** Content's own migrations and the runtime role's grants, when a suite runs Content. */
const prepareContent = Effect.fn(function* prepareContent(accessCase: AccessAdminCase, options: WorldOptions) {
  if (options.content !== true) {
    return yield* Effect.void;
  }
  const sql = sqlOf(accessCase);
  yield* applyMigrations(accessCase, `${c14AppRoot}/verticals/${content}/drizzle`);
  yield* sql('grant usage on schema content to ontos_runtime');
  yield* sql('grant select, insert, update, delete on all tables in schema content to ontos_runtime');
  yield* sql('grant usage, select on all sequences in schema content to ontos_runtime');
  yield* sql('grant execute on all functions in schema content to ontos_runtime');
  return yield* Effect.void;
});

/** The seal secret of invitation proofs, which only a world that creates invitations sets. */
const invitationSealOf = (options: WorldOptions): Readonly<Record<string, string>> =>
  options.invitations === true
    ? { COMMERCE_INVITATION_PROOF_SEAL_KEY: `composed-seal-${globalThis.crypto.randomUUID()}` }
    : {};

/** Pricing calls other owners, so a world that runs it provisions its module credential. */
const pricingCallers = (options: WorldOptions): readonly Unit[] => (options.pricing === undefined ? [] : [pricing]);

/** One calling module's provisioned key with the module Principal that holds it; a world without it cannot run. */
const provisionedModule = (credentials: ReadonlyMap<string, PlatformModuleCredential>, unit: Unit) => {
  const credential = credentials.get(unit);
  return credential === undefined
    ? Effect.fail(new ComposedFixtureFailure({ reason: `No ${unit} module key` }))
    : Effect.succeed({ ...credential.key, principalId: credential.principalId });
};

const purchasingContextKeyOf = ({ availability: stock, pricing: prices }: WorldOptions) =>
  prices?.purchasingContextKey ?? stock?.purchasingContextKey ?? '';

/** Pricing installed, the storefront's customer context for it, and the destinations its relay would reach. */
const withPricing = (
  setup: ReturnType<typeof withPaymentTerms>,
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
  const promoted = options.pricing.promotion === true;
  const promotionUnits: readonly Unit[] = promoted ? [promotion] : [];
  const units: readonly Unit[] = [...setup.units, pricing, ...promotionUnits];
  return {
    ...setup,
    grants: [
      ...setup.grants,
      externalIdentityGrant(storefrontContext, input.storefrontPrincipalId, tenantId, pricing),
      ...[customerContext, catalog, marketCatalog, ...promotionUnits].map((destination) => ({
        ...externalIdentityGrant(revalidation, principalId, tenantId, destination),
        ...named,
      })),
    ],
    installedApps: [...setup.installedApps, pricing, ...(promoted ? [promotion] : [])],
    moduleKeys: [...setup.moduleKeys, 'commerce.pricing', ...(promoted ? ['commerce.promotion'] : [])],
    units,
    verifiers: [input.revalidator],
  };
};

/** A list with the given entries appended once, so that worlds which each install a module may be combined. */
const adding = (list: readonly string[], ...entries: readonly string[]): readonly string[] => [
  ...list,
  ...entries.filter((entry) => !list.includes(entry)),
];

/**
 * Party Registry installed, with the opt-in for the one pair that reaches it: Customer Context asks it, as the inviting
 * customer, whether a contact belongs to the Counterparty's company. The opt-in names Customer Context as its source.
 */
const withInvitations = (
  setup: ReturnType<typeof withPaymentTerms>,
  options: WorldOptions,
  revalidator: { readonly principalId: string; readonly tenantId: string },
): ReturnType<typeof withPaymentTerms> =>
  options.invitations === true
    ? {
        ...setup,
        grants: [
          ...setup.grants,
          {
            ...externalIdentityGrant(revalidation, revalidator.principalId, revalidator.tenantId, partyRegistry),
            sourceAudience: customerContext,
          },
        ],
        // Privacy is installed beside Party Registry, whose release names it as a provider.
        installedApps: adding(setup.installedApps, partyRegistry, privacy),
        moduleKeys: adding(setup.moduleKeys, 'party.registry'),
        units: [...setup.units, partyRegistry],
        verifiers: [revalidator],
      }
    : setup;

/**
 * Party Registry's own migrations, in the order its deployment applies them, and the least-privilege grants of its
 * request identity as the production bootstrap gives them. Its process connects as that identity, to the case database.
 */
const preparePartyRegistry = Effect.fn(function* preparePartyRegistry(
  accessCase: AccessAdminCase,
  options: WorldOptions,
) {
  if (options.invitations !== true) {
    return {};
  }
  const sql = sqlOf(accessCase);
  yield* applyMigrations(accessCase, `${c14AppRoot}/verticals/${partyRegistry}/drizzle-contacts`);
  yield* applyMigrations(accessCase, `${c14AppRoot}/verticals/${partyRegistry}/drizzle`);
  const request = explicitEntries.find(({ identity }) => identity.id === PARTY_REGISTRY_REQUEST_IDENTITY.id);
  if (request === undefined) {
    return yield* new ComposedFixtureFailure({ reason: 'No grants of the Party Registry request identity' });
  }
  const { gatewayScopeAudiences, role } = request.identity;
  yield* grantExplicitRole(accessCase.admin, request).pipe(Effect.orDie);
  // The bootstrap's trust authority for this one identity, without its revokes from the shared runtime role.
  yield* sql(`grant usage on schema trust to ${role}`);
  for (const { executableBy, signature } of SHELL_DATABASE_IDENTITY_ENROLLMENT.trustRoutines) {
    if (executableBy.includes(role)) {
      yield* sql(`grant execute on function ${signature} to ${role}`);
    }
  }
  for (const audience of gatewayScopeAudiences) {
    yield* sql(
      `insert into trust.gateway_audience_roles (audience, role_name) values ('${audience}', '${role}')
       on conflict (audience) do update set role_name = excluded.role_name`,
    );
  }
  const url = new URL(Redacted.value(yield* Config.Redacted(request.identity.urlKey)));
  url.pathname = new URL(accessCase.databases.admin.connectionString).pathname;
  return { [request.identity.urlKey]: url.href };
});

/** Privacy installed, the storefront's customer context for it, and the one destination its relay reaches. */
const withPrivacy = (
  setup: ReturnType<typeof withPaymentTerms>,
  options: WorldOptions,
  input: {
    readonly revalidator: { readonly principalId: string; readonly tenantId: string };
    readonly storefrontPrincipalId: string;
  },
): ReturnType<typeof withPaymentTerms> => {
  if (options.privacy !== true) {
    return setup;
  }
  const { principalId, tenantId } = input.revalidator;
  return {
    ...setup,
    grants: [
      ...setup.grants,
      externalIdentityGrant(storefrontContext, input.storefrontPrincipalId, tenantId, privacy),
      { ...externalIdentityGrant(revalidation, principalId, tenantId, customerContext), sourceAudience: privacy },
    ],
    // Party Registry is installed beside Privacy, whose Subject Actions require it.
    installedApps: adding(setup.installedApps, privacy, partyRegistry),
    moduleKeys: adding(setup.moduleKeys, 'privacy.core', 'party.registry'),
    relayingModules: [...setup.relayingModules, privacy],
    units: [...setup.units, privacy],
    verifiers: [...setup.verifiers.filter((verifier) => verifier.principalId !== principalId), input.revalidator],
  };
};

/** Privacy's own migrations and the runtime role's grants, when a suite runs Privacy. */
const preparePrivacy = Effect.fn(function* preparePrivacy(accessCase: AccessAdminCase, options: WorldOptions) {
  if (options.privacy !== true) {
    return yield* Effect.void;
  }
  const sql = sqlOf(accessCase);
  yield* applyMigrations(accessCase, `${c14AppRoot}/verticals/${privacy}/drizzle`);
  yield* sql('grant usage on schema privacy to ontos_runtime');
  yield* sql('grant select, insert, update, delete on all tables in schema privacy to ontos_runtime');
  yield* sql('grant usage, select on all sequences in schema privacy to ontos_runtime');
  yield* sql('grant execute on all functions in schema privacy to ontos_runtime');
  return yield* Effect.void;
});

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

/** Promotion's own migrations, which grant the runtime role what its owner needs. */
const preparePromotion = Effect.fn(function* preparePromotion(accessCase: AccessAdminCase, options: WorldOptions) {
  if (options.pricing?.promotion !== true) {
    return yield* Effect.void;
  }
  return yield* applyMigrations(accessCase, `${c14AppRoot}/verticals/${promotion}/drizzle`);
});

/** Inventory's and Availability's own migrations and what the release adds when a suite serves Availability. */
const prepareStockOwners = Effect.fn(function* prepareStockOwners(accessCase: AccessAdminCase, options: WorldOptions) {
  const none = { installedApps: [], moduleKeys: [], relayingModules: [], units: [] };
  if (options.availability === undefined) {
    return none satisfies StockOwners;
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
    relayingModules: [availability],
    units: [inventory, availability],
  } satisfies StockOwners;
});

interface StockOwners {
  readonly installedApps: readonly string[];
  readonly moduleKeys: readonly string[];
  /** Availability calls Inventory under its own module credential. */
  readonly relayingModules: readonly Unit[];
  readonly units: readonly Unit[];
}

/**
 * The Shell's own owner reads: the Registry read while it mints (a client's binding), and its session verification at
 * the external identity provider the Customer Context release declares. Neither is a module call.
 */
const SHELL_OWN_OWNER_READS: ReadonlySet<string> = new Set([
  '/storefront-registry-api/reads/resolve-storefront-client-binding',
  `${prefixes[customerContext]}${COMMERCE_PORTAL_AUTH_VERIFY_PATH}`,
]);

/** The placement of one owner release: its module calls pass the suite's faults and interceptors, then the owner. */
const ownerFront =
  (
    appId: string,
    ownerPort: number,
    shellFault: { readonly matches: (pathname: string) => boolean },
    shellTraffic: ShellTraffic,
  ) =>
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const forward = async () => {
      // The front is the transport hop to the owner: its own framing headers stay here.
      const headers = new Headers(request.headers);
      for (const name of ['connection', 'content-length', 'host', 'keep-alive', 'transfer-encoding']) {
        headers.delete(name);
      }
      return await fetch(`http://127.0.0.1:${String(ownerPort)}${url.pathname}${url.search}`, {
        body: request.body === null ? null : await request.arrayBuffer(),
        headers,
        method: request.method,
        redirect: 'manual',
      });
    };
    if (SHELL_OWN_OWNER_READS.has(url.pathname)) {
      return await forward();
    }
    const pathname = `/module-api/${appId}${url.pathname}`;
    if (shellFault.matches(pathname)) {
      return new Response(null, { status: 503 });
    }
    const { interceptor } = shellTraffic;
    if (interceptor === null) {
      return await forward();
    }
    const answer = interceptor(
      { headers: request.headers, method: request.method, pathname },
      Effect.promise(forward),
    ).pipe(Effect.map(HttpServerResponse.fromWeb));
    return await HttpEffect.toWebHandler(answer)(new Request(request.url));
  };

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
    CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
      Layer.provide(Layer.succeed(DatabaseConfig, accessCase.databases.admin)),
    ),
  );
  yield* Context.get(context, CoreDatabase).executor.transaction(
    Effect.fn(function* publishInTransaction(transaction) {
      yield* lockApplicationCompositionPublication(transaction);
      return yield* publishApplicationCompositionAuthority(transaction, snapshot);
    }),
  );
});

/** Both Tenants' modules are active, so their staff corpora are provisioned as an activation leaves them. */
const provisionStaffSearch = Effect.fn(function* provisionStaffSearch(
  accessCase: AccessAdminCase,
  snapshot: ActiveApplicationCompositionSnapshot,
  holders: readonly { readonly principalId: string; readonly tenantId: string }[],
) {
  for (const { principalId, tenantId } of holders) {
    yield* provisionFixtureStaffSearch({
      principalId,
      runtimeConnectionString: Redacted.make(accessCase.databases.runtime.connectionString),
      snapshot,
      tenantId,
    });
  }
});

/** Real managed API keys, hashed and stored by the same provider the Shell verifies them with. */
const makePrincipals = Effect.fn(function* makePrincipals(
  accessCase: AccessAdminCase,
  openAuthDatabase: WorldComposition['makeAuthDatabase'],
) {
  const database = yield* openAuthDatabase(accessCase.databases.admin);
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
  const runtime = yield* openPgPool(accessCase.databases.runtime.connectionString, 1);
  /** A new managed key of one existing principal. */
  const bindKey = Effect.fn(function* bindKey(principalId: string, tenantId: string) {
    const created = yield* Effect.promise(async () => await auth.api.createApiKey({ body: { name: 'd24', userId } }));
    /**
     * The Shell verifies a key by one read of its stored hash over its runtime login; a key it cannot read so would
     * refuse every client of the world as invalid_client.
     */
    const expected = createHash('sha256').update(created.key).digest('base64url');
    const [stored] = yield* runtime<{
      readonly enabled: boolean;
      readonly expires_at: Date | null;
      readonly hash_matches: boolean;
    }>`select key = ${expected} as hash_matches, enabled, expires_at from auth.apikey where id = ${created.id}`.pipe(
      Effect.orDie,
    );
    if (!stored) {
      return yield* new ComposedFixtureFailure({
        reason: 'The Shell runtime login cannot read the key the world just stored',
      });
    }
    if (!stored.hash_matches) {
      return yield* new ComposedFixtureFailure({
        reason: 'The stored key is not the SHA-256 base64url form the Shell looks up',
      });
    }
    if (!stored.enabled || stored.expires_at !== null) {
      return yield* new ComposedFixtureFailure({ reason: 'The stored key is disabled or expires' });
    }
    yield* sql(
      `insert into core.principal_auth_bindings
         (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider,
          subject_type, provider_subject_id, status)
       values ('${yield* uuid}', '${tenantId}', '${principalId}', '${STAFF_AUTHENTICATION_NAMESPACE_ID}',
               'better_auth', 'api_key', '${created.id}', 'active')`,
    );
    return { principalId, providerKeyId: created.id, secret: created.key, tenantId };
  });
  /**
   * A service Principal: a module's, or a Storefront Client selling for one company. Demo admits a workload as a module
   * call's subject only in the company registered for its active binding (D6, O73), so the client's Storefront Client
   * binding is registered for its selling company together with the binding, as an operator's register-stage-workloads
   * and the local initialization register it.
   */
  const principal = Effect.fn(function* principal(
    tenantId: string,
    workload: 'module' | { readonly sellingLegalEntityId: string },
  ) {
    const principalId = yield* uuid;
    yield* sql(
      `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
       values ('${principalId}', '${tenantId}', 'service', 'D24 fixture', 'active')`,
    );
    if (workload !== 'module') {
      // The second key lets Shell read the customer's Principal Auth Binding while it admits that customer; the
      // third lets the client read its own binding at Storefront Registry.
      for (const key of [
        STOREFRONT_CLIENT_WORKLOAD_KEY,
        'commerce.storefront-registry.storefront-client',
        'core.identity-provider',
      ]) {
        const bindingId = yield* uuid;
        yield* sql(
          `insert into core.access_workload_bindings (binding_id, incarnation, tenant_id, principal_id, workload_key, status)
           values ('${bindingId}', '${yield* uuid}', '${tenantId}', '${principalId}', '${key}', 'active')`,
        );
        if (key === STOREFRONT_CLIENT_WORKLOAD_KEY) {
          yield* sql(
            `insert into core.access_workload_company_bindings
               (company_binding_id, incarnation, tenant_id, workload_binding_id, legal_entity_id, status)
             values ('${yield* uuid}', '${yield* uuid}', '${tenantId}', '${bindingId}',
                     '${workload.sellingLegalEntityId}', 'active')`,
          );
        }
      }
    }
    return yield* bindKey(principalId, tenantId);
  });
  return { authDatabase: database, bindKey, principal };
});

/** A storefront application and, when a client is named, that client's binding to it, as its owner records them. */
export const seedStorefront = Effect.fn(function* seedStorefront(
  accessCase: AccessAdminCase,
  input: {
    readonly allowedChannels: string;
    readonly appId: string;
    readonly client?: { readonly principalId: string; readonly sellingLegalEntityIds: readonly string[] } | undefined;
    readonly lifecycle?: 'ACTIVE' | 'DRAFT';
    readonly tenantId: string;
  },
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
     values ('${input.tenantId}', '${applicationId}', 1, '${input.allowedChannels}'::jsonb,
             '${input.lifecycle ?? 'ACTIVE'}', now() - interval '1 day', 'D24 fixture', '${yield* uuid}', '${yield* uuid}')`,
  );
  if (input.client !== undefined) {
    const bindingId = yield* uuid;
    yield* sql(
      `insert into storefront_registry.storefront_client_bindings
         (storefront_client_binding_id, tenant_id, principal_id, storefront_application_id, lifecycle, current_revision)
       values ('${bindingId}', '${input.tenantId}', '${input.client.principalId}', '${applicationId}', 'ACTIVE', 1)`,
    );
    yield* sql(
      `insert into storefront_registry.storefront_client_binding_revisions
         (tenant_id, storefront_client_binding_id, revision_number, lifecycle, selling_legal_entity_ids, reason,
          action_invocation_id, acting_principal_id)
       values ('${input.tenantId}', '${bindingId}', 1, 'ACTIVE',
               '${JSON.stringify(input.client.sellingLegalEntityIds)}'::jsonb, 'D24 fixture', '${yield* uuid}',
               '${yield* uuid}')`,
    );
  }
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

/**
 * One Principal of its own for each further configured storefront, registered for the company it sells for. Demo
 * registers one company per Storefront Client binding (D6): a storefront configured for several sells as its first.
 */
const makeStorefrontClients = <Client extends object, Failure, Requirements>(
  principal: (sellingLegalEntityId: string) => Effect.Effect<Client, Failure, Requirements>,
  { additionalStorefronts = [] }: WorldOptions,
) =>
  Effect.forEach(
    additionalStorefronts,
    (configured) => {
      const [seller] = configured.sellingLegalEntityIds;
      return seller === undefined
        ? Effect.die(new ComposedFixtureFailure({ reason: `${configured.storefrontAppId} sells for no company` }))
        : principal(seller).pipe(Effect.map((client) => ({ ...client, ...configured })));
    },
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
  yield* grantDedicatedIdentities(accessCase);
  const tenantA = accessCase.tenantId;
  const [foreign] = yield* accessCase.admin
    .unsafe<{ readonly legal_entity_id: string; readonly tenant_id: string }>(
      `select tenant_id, legal_entity_id from core.legal_entities where tenant_id <> '${tenantA}' limit 1`,
    )
    .pipe(Effect.orDie);
  const tenantB = foreign?.tenant_id ?? '';
  const companyB = foreign?.legal_entity_id ?? '';
  const [companyA = '', siblingCompany = ''] = accessCase.companies;
  const { authDatabase, bindKey, principal } = yield* makePrincipals(accessCase, composed.makeAuthDatabase);
  // Each client is registered for the company seedStorefront binds it to at the Registry below.
  const storefront = yield* principal(tenantA, { sellingLegalEntityId: companyA });
  const unregistered = yield* principal(tenantA, { sellingLegalEntityId: companyA });
  const foreignStorefront = yield* principal(tenantB, { sellingLegalEntityId: companyB });
  const additionalStorefronts = yield* makeStorefrontClients(
    (sellingLegalEntityId) => principal(tenantA, { sellingLegalEntityId }),
    worldOptions,
  );
  // A service Principal that exists only so the Shell can ask Commerce about a customer session.
  const revalidator = yield* principal(tenantA, 'module');
  const delegation = withInvitations(
    withPricing(
      withPrivacy(
        withContent(withPaymentTerms(delegationSetupOf(), worldOptions, revalidator), worldOptions),
        worldOptions,
        {
          revalidator,
          storefrontPrincipalId: storefront.principalId,
        },
      ),
      worldOptions,
      {
        revalidator,
        storefrontPrincipalId: storefront.principalId,
      },
    ),
    worldOptions,
    revalidator,
  );
  yield* preparePricing(accessCase, worldOptions);
  yield* preparePromotion(accessCase, worldOptions);
  const partyDatabase = yield* preparePartyRegistry(accessCase, worldOptions);
  yield* preparePrivacy(accessCase, worldOptions);
  yield* prepareContent(accessCase, worldOptions);
  const stock = yield* prepareStockOwners(accessCase, worldOptions);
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
    client: { principalId: storefront.principalId, sellingLegalEntityIds: [companyA] },
    tenantId: tenantA,
  });
  // Registry binds a client only to an application it holds, so these two are held but never Current: a Draft.
  yield* seedStorefront(accessCase, {
    allowedChannels: '["B2C"]',
    appId: 'shop-unknown',
    client: { principalId: unregistered.principalId, sellingLegalEntityIds: [companyA] },
    lifecycle: 'DRAFT',
    tenantId: tenantA,
  });
  yield* seedStorefront(accessCase, {
    allowedChannels: '["B2C"]',
    appId: storefrontAppId,
    client: { principalId: foreignStorefront.principalId, sellingLegalEntityIds: [companyB] },
    lifecycle: 'DRAFT',
    tenantId: tenantB,
  });
  const marketId = yield* seedMarket(accessCase, { sellingLegalEntityId: companyA, tenantId: tenantA });
  // A second Tenant with its own Current storefront: the customer of Tenant A has no Principal there.
  const foreignShop = yield* principal(tenantB, { sellingLegalEntityId: companyB });
  yield* seedStorefront(accessCase, {
    allowedChannels: '["B2C"]',
    appId: foreignAppId,
    client: { principalId: foreignShop.principalId, sellingLegalEntityIds: [companyB] },
    tenantId: tenantB,
  });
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
  // A module caller calls the owner release the composition places, never through the Shell. Each owner's placement is
  // a front that applies the faults and interceptors a suite installs to the module calls that reach the owner, named
  // as the relay named them (`/module-api/<appId>/…`), so the suites see every owner call as before.
  const shellFault = { matches: (_pathname: string) => false };
  const shellTraffic: ShellTraffic = { interceptor: null };
  const fronts = new Map(
    yield* Effect.forEach(
      [...delegation.installedApps, ...stock.installedApps],
      (appId) =>
        startNativeHttpServer(ownerFront(appId, ports.get(appId) ?? 0, shellFault, shellTraffic)).pipe(
          Effect.map(({ origin }) => [appId, Number(new URL(origin).port)] as const),
        ),
      { concurrency: 1 },
    ),
  );
  const { contracts, snapshot } = yield* makeCompositionFor(fronts, composed.makeCompositionSnapshot, [
    ...delegation.installedApps,
    ...stock.installedApps,
  ]);
  const verificationWorkloads = [...customerWorkloads, ...delegation.verifiers];
  yield* publish(accessCase, snapshot);
  yield* provisionStaffSearch(accessCase, snapshot, [storefront, foreignStorefront]);
  const { revision } = snapshot.composition;
  const markerOf = (appId: string) =>
    snapshot.composition.modules.find((module) => module.deployment.appId === appId)?.deployment.buildMarker ?? '';
  // Only the modules that call other modules hold a module credential; the Shell derives each one's binding from the
  // platform's enrolment, attested for this release.
  const moduleCredentials = yield* provisionPlatformModuleCredentials({
    appIds: [
      edge,
      customerContext,
      assortment,
      ...stock.relayingModules,
      ...pricingCallers(worldOptions),
      ...delegation.relayingModules,
    ],
    authDatabase,
    authSecret,
    authUrl: gatewayIssuer,
    databases: accessCase.databases,
    hostId: 'commerce-storefront-world',
    snapshot,
  });
  const moduleKeyOf = (unit: Unit) => moduleCredentials.get(unit)?.key;
  /** The key the host hands over to one owner process; an owner that calls no module holds none. */
  const handedKeyOf = (unit: Unit) => {
    const key = worldOptions.withheldModuleKeys?.includes(unit) === true ? undefined : moduleKeyOf(unit);
    return key === undefined ? undefined : Redacted.make(key.secret);
  };
  const edgeModule = yield* provisionedModule(moduleCredentials, edge);
  const customerModule = yield* provisionedModule(moduleCredentials, customerContext);

  const { privateKey, publicKey } = yield* Effect.promise(
    async () => await generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
  );
  const [privateJwk, publicJwk] = yield* Effect.promise(
    async () => await Promise.all([exportJWK(privateKey), exportJWK(publicKey)]),
  );
  const jwk = { alg: 'EdDSA', crv: 'Ed25519', kid: 'd24', kty: 'OKP', use: 'sig', x: publicJwk.x ?? '' } as const;
  const publicJwks = JSON.stringify({ keys: [jwk] });
  const shellEnvironment = {
    BETTER_AUTH_SECRET: authSecret,
    BETTER_AUTH_URL: gatewayIssuer,
    DATABASE_URL: accessCase.databases.runtime.connectionString,
    ONTOS_GATEWAY_ISSUER: gatewayIssuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: publicJwks,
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
  // The issuer's own login on the case database: it persists the scope grant of a gateway audience, as in production.
  const issuerConnection = yield* loadDatabaseConnectionPair({ identity: SHELL_GATEWAY_ISSUER_IDENTITY }).pipe(
    Effect.orDie,
  );
  const issuerClient = yield* openPgPool(
    replacedDatabase(issuerConnection.runtime.connectionString, accessCase.databases.runtime.database),
    2,
  );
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
    .pipe(
      Layer.provide(
        scopeGrantRegistrarLayer(makeGatewayScopeGrantRegistrar(issuerClient, SHELL_DATABASE_IDENTITY_ENROLLMENT)),
      ),
    );
  const installedCatalog = composed.makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const installed = yield* installedCatalog;
  const encodedSnapshot = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    snapshot,
  );
  // Serve and admit the same immutable release as the owners. Reuse its checked catalog, not
  // authorization decisions: the production reader still verifies the lease on every read.
  const composition = yield* ActiveApplicationCompositionServiceContract.admittingText(Effect.succeed(encodedSnapshot));
  // The production external identity provider deployment: the Shell resolves the module that declares the Portal
  // namespace in this composition and asks the real Customer Context process, at its placement, about sessions.
  const commerceIdentity = composed.makeExternalIdentityProviderDeployment(
    externalIdentityDeployment({
      additionalGrants: delegation.grants,
      workloads: customerWorkloads,
    }),
  );
  const installedCatalogLayer = Layer.succeed(ShellInstalledModuleCatalog, { load: installedCatalog });
  const runtime = composed.makeShellAuthenticationApiRuntime(
    Layer.succeed(AuthenticationService, composed.makeAuthenticationServiceDouble()),
    issuerLayer,
    undefined,
    Effect.succeed(installed),
    false,
    commerceIdentity.contextAccessLayer.pipe(Layer.provide(installedCatalogLayer)),
    undefined,
    undefined,
    commerceIdentity.externalIdentityDeploymentLayer.pipe(Layer.provide(installedCatalogLayer)),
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
    // A call relayed through the Shell reaches the owner's front, which applies the suite's faults to it once.
    if (pathname.startsWith(`${apiPrefix}/module-api/`)) {
      return await serveShell(request);
    }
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
  /** A module credential reaches its owner process only through the host handover, never the environment. */
  const environmentOf = (unit: Unit) => {
    if (unit === edge) {
      return {
        ...ownerEnvironment,
        ONTOS_COMMERCE_CUSTOMER_CONTEXT_API_BASE_URL: `${customerContextOrigin}${prefixes[customerContext]}`,
        ONTOS_STOREFRONT_CURSOR_KEY: cursorKey,
        ONTOS_STOREFRONT_ROUTE_LIMITS: routeLimits,
      };
    }
    if (unit === partyRegistry) {
      return { ...ownerEnvironment, ...partyDatabase };
    }
    return unit === customerContext
      ? {
          ...ownerEnvironment,
          ...portalRealmEnvironment({
            databaseUrl: accessCase.databases.runtime.connectionString,
            origin: customerContextOrigin,
            workloads: verificationWorkloads,
          }),
          ONTOS_GUEST_SESSION_LIFETIME: '24 hours',
          ONTOS_PURCHASING_CONTEXT_KEY: purchasingContextKeyOf(worldOptions),
          ...invitationSealOf(worldOptions),
        }
      : ownerEnvironment;
  };
  const stockEnvironment = () => ({
    ...ownerEnvironment,
    ONTOS_AVAILABILITY_CUSTOMER_CONFIGURATIONS: JSON.stringify([
      { customerConfigurationId: worldOptions.availability?.customerConfigurationId, tenantId: tenantA },
    ]),
  });
  const processes = new Map<Unit, Effect.Success<ReturnType<typeof startProductOwner>>>();
  const originOf = (unit: Unit) => processes.get(unit)?.origin ?? '';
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
        artifacts: yield* buildProductOwner(contract),
        contract,
        environment: startedEnvironmentOf(unit),
        moduleKey: handedKeyOf(unit),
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
    readonly body?: Schema.JsonObject | undefined;
    readonly channel?: 'B2B';
    readonly cookie?: string;
    /** The storefront's own correlation id and trace context, for a proof that follows one request. */
    readonly correlationId?: string;
    /** A cookie of the visitor's own technical session at the storefront; the edge knows no such session. */
    readonly guestCookie?: string;
    /** The Guest session Customer Context issued, presented on the price and availability of a purchase. */
    readonly guestSession?: string | undefined;
    readonly idempotencyKey?: string;
    /** The revision a change of a versioned resource applies to: the `ETag` of the storefront's last read of it. */
    readonly ifMatch?: string | undefined;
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
    if (call.guestSession !== undefined) {
      headers.set('ontos-guest-session', call.guestSession);
    }
    if (call.idempotencyKey !== undefined) {
      headers.set('idempotency-key', call.idempotencyKey);
    }
    if (call.ifMatch !== undefined) {
      headers.set('if-match', call.ifMatch);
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
    processes,
    revalidator,
    shellOrigin: shell.origin,
    shellOutage,
    siblingCompany,
    signed,
    /** The approved Application Composition the world runs in, for a suite that asks an owner in process. */
    snapshot,
    sql,
    storefront,
    storefrontAppId,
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

const DatabaseInstantSchema = Schema.Struct({ instant: Schema.DateTimeUtcFromString });

/**
 * The instant `interval` after now by the database's clock: the owner bounds an invitation's expiry by its own clock,
 * not the test's. A request states it with `DateTime.formatIso`, the canonical form the API takes.
 */
export const instantAhead = Effect.fn(function* instantAhead(world: World, interval: string) {
  const rows = yield* world.accessCase.admin
    .unsafe(
      `select to_char((statement_timestamp() + interval '${interval}') at time zone 'UTC',
         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "instant"`,
    )
    .pipe(Effect.orDie);
  const [row] = yield* Schema.decodeUnknownEffect(Schema.Array(DatabaseInstantSchema))(rows).pipe(Effect.orDie);
  return row?.instant ?? (yield* Effect.die('The database answered no instant'));
});

export const diagnostics = (world: World) =>
  Effect.forEach([...world.processes], ([unit, process]) =>
    process.diagnostic.pipe(Effect.map((text) => `--- ${unit}\n${text}`)),
  ).pipe(Effect.map((lines) => lines.join('\n')));

export const expectProblem = Effect.fn(function* expectProblem(
  world: World,
  answer: Answer,
  status: number,
  code: string,
  correlationId: string = storefrontCorrelationId,
) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
  expect(answer.headers.get('content-type')).toContain('application/problem+json');
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(Schema.decodeUnknownSync(ProblemSchema)(answer.text)).toMatchObject({
    code,
    correlationId,
    status,
  });
});

/** One anonymous Product request: the storefront's own token and no customer account, cookie or session. */
const variant = (productId: string, variantId: string) => `products/${productId}/variants/${variantId}`;

export const productRequests = (world: World, bearer: string) => {
  const get = (path: string, guestSession?: string) => world.storefrontCall({ bearer, guestSession, path });
  return {
    /** The informational availability of one Variant, for the quantity and Unit the query states. */
    availability: (productId: string, variantId: string, query: string, guestSession?: string) =>
      get(`${variant(productId, variantId)}/availability?${query}`, guestSession),
    detail: (productId: string, query = 'locale=en') => get(`products/${productId}?${query}`),
    list: (query = 'locale=en') => get(`products?${query}`),
    /** The display price of one Variant, for the quantity and Unit the query states. */
    price: (productId: string, variantId: string, query: string, guestSession?: string) =>
      get(`${variant(productId, variantId)}/price?${query}`, guestSession),
  };
};

export const expectProducts = Effect.fn(function* expectProducts(world: World, answer: Answer) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  expect(answer.headers.get('cache-control')).toBe('no-store');
  expect(answer.headers.get('set-cookie')).toBeNull();
  return Schema.decodeUnknownSync(ProductListSchema)(answer.text);
});

/** A relayed owner call of the Shell's module transport; delegations and assertions are not owner calls. */
export const isOwnerCall = (pathname: string, owner?: Unit) =>
  pathname.includes('/module-api/') && (owner === undefined || pathname.includes(`/${owner}`));

/** The Shell with a fault for the length of one step. */
export const during = <Value, Failure, Requirements>(
  world: World,
  interceptor: ShellInterceptor,
  step: Effect.Effect<Value, Failure, Requirements>,
) => Effect.scoped(world.intercept(interceptor).pipe(Effect.andThen(step)));

/** The named owner answers nothing but unavailability. */
export const unavailableOwner =
  (owner: Unit): ShellInterceptor =>
  (call, forward) =>
    isOwnerCall(call.pathname, owner) ? Effect.succeed(new Response(null, { status: 503 })) : forward;
