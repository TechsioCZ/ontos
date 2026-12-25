import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { betterAuth } from 'better-auth';
import { verifyPassword } from 'better-auth/crypto';
import { admin } from 'better-auth/plugins/admin';
import { and, eq, or } from 'drizzle-orm';
import type { SecureRandom } from 'effect/crypto';
import {
  Array as EffectArray,
  Config,
  ConfigProvider,
  Console,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Match,
  Order,
  Path,
  Predicate,
  Redacted,
  Schema,
} from 'effect';
import { isSqlError } from 'effect/sql/SqlError';

import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '../packages/core-runtime/src/auth/staff-authentication-namespace.ts';
import { AuthConfig } from '../apps/shell-super-app/api/auth/config.ts';
import { AuthDatabase, AuthDatabaseLive } from '../apps/shell-super-app/api/auth/db/client.ts';
import { account, user } from '../apps/shell-super-app/api/auth/db/schema.ts';
import {
  CoreDatabase,
  CoreDatabaseLive,
  CoreDatabasePool,
  DATABASE_POOLS,
} from '../packages/core-runtime/src/db/client.ts';
import {
  DatabaseConfig,
  parseDatabaseConfig,
  parseDatabaseConnectionPair,
} from '../packages/core-runtime/src/db/config.ts';
import type { DatabaseConnectionError } from '../packages/core-runtime/src/db/connection-error.ts';
import {
  LegalEntityIdSchema,
  PrincipalIdSchema,
  RoleIdSchema,
  RoleRevisionIdSchema,
  TenantIdSchema,
} from '../packages/core-runtime/src/access/ids.ts';
import {
  legalEntities,
  principalAuthBindings,
  principals,
  tenantModuleStates,
  tenants,
} from '../packages/core-runtime/src/db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../packages/core-runtime/src/db/types.ts';
import {
  bootstrapPrincipalRecord,
  selectBootstrapLegalEntities,
  selectBootstrapPrincipals,
  selectBootstrapAuthBindings,
} from '../packages/core-runtime/src/install/context-bootstrap-shared.ts';
import { parseSpiceDbConfig } from '../packages/core-runtime/src/permissions/config.ts';
import type { SpiceDbConfigValue } from '../packages/core-runtime/src/permissions/config.ts';
import { TenantAccessBootstrap, TenantAccessBootstrapLive } from '@app/core-runtime/access/bootstrap';
import { AccessChangesStoreLive } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { AccessCatalogSnapshotWriterLive } from '@app/core-runtime/access/intent/catalog-snapshot-writer';
import { AccessMembershipStoreLive } from '@app/core-runtime/access/intent/memberships';
import { AccessProjectionCompiler } from '@app/core-runtime/access/intent/projection-compiler';
import { AccessProjectionWriterLive } from '@app/core-runtime/access/intent/projection-writer';
import { TenantIntentLoaderLive } from '@app/core-runtime/access/intent/tenant-intent-loader';
import { AccessWriteJournalStoreLive } from '@app/core-runtime/access/lifecycle/persistence/journal-store';
import { installedModuleKeysOf } from '@app/core-runtime/install/stage-context-bootstrap';
import type { InstallationRuntime } from '@app/core-runtime/install/stage-context-bootstrap';
import { AccessWorkloadBindingIdSchema } from '../packages/core-runtime/src/access/workloads/store.ts';
import { writeWorkloadBindings } from '../packages/core-runtime/src/access/workloads/binding-store.ts';
import { WorkloadKeySchema } from '../packages/core-runtime/src/authorization/access-declaration.ts';
import { stableUuid } from '../packages/core-runtime/src/access/catalog/stable-id.ts';
import type { BootstrapTenantAccessResult } from '../packages/core-runtime/src/access/bootstrap/bootstrap-tenant-access.ts';
import type { BootstrapScope } from '../packages/core-runtime/src/access/bootstrap/persistence.ts';
import { AccessChangesStore } from '../packages/core-runtime/src/access/changes/persistence/store.ts';
import { findRole } from '../packages/core-runtime/src/access/changes/role-edits.ts';
import { writeRoleCreation } from '../packages/core-runtime/src/access/changes/role-revision.ts';
import { AccessMembershipStore } from '../packages/core-runtime/src/access/intent/memberships.ts';
import { writeGrantIncarnations } from '../packages/core-runtime/src/access/intent/grant-incarnations.ts';
import { runScoped } from '../packages/core-runtime/src/access/intent/persistence.ts';
import type { AccessIntentDatabase } from '../packages/core-runtime/src/access/intent/persistence.ts';
import { AccessProjectionWriter } from '../packages/core-runtime/src/access/intent/projection-writer.ts';
import {
  recordStageHolderMemberships,
  stageHolderOf,
  writeStageAssignments,
} from '../packages/core-runtime/src/install/stage-access-holders.ts';
import { stageScopeOf } from '../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import { installOperationalScope } from '../packages/core-runtime/src/db/scoped-transaction.ts';
import { reconcileTenantStaffSearch } from '../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import type { TenantStaffSearchComposition } from '../packages/core-runtime/src/modules/tenant-module-state-service.ts';
import type { OperationalScope } from '../packages/core-runtime/src/operations/context.ts';
import {
  accessCatalogOwnerPin,
  approvedCatalogPins,
  readApprovedAccessCatalog,
} from '../packages/core-runtime/src/access/catalog/approval.ts';
import { deriveOntosModuleDeploymentContract } from './generate-ontos-module-contract.mts';

export interface LocalDevelopmentEnvironment {
  readonly BETTER_AUTH_SECRET?: unknown;
  readonly BETTER_AUTH_URL?: string;
  readonly DATABASE_ADMIN_URL?: string;
  readonly DATABASE_URL?: string;
  readonly SPICEDB_CA_CERT?: string;
  readonly SPICEDB_ENDPOINT?: string;
  readonly SPICEDB_PRESHARED_KEY?: string;
  readonly ULTRAMODERN_DEPLOYMENT_ENVIRONMENT?: string;
}
type Comparable = boolean | null | number | string;
type ExactRecord = Readonly<Record<string, Comparable>>;

const localDevelopmentPassword = Redacted.make(['password', '1234'].join(''));

export const LOCAL_DEVELOPMENT_CONTEXT = Object.freeze({
  authBindingId: '73000000-0000-4000-8000-000000000010',
  defaultLocale: 'cs',
  email: 'demo@test.com',
  legalEntityId: '71000000-0000-4000-8000-000000000010',
  legalName: 'Local Legal Entity',
  password: localDevelopmentPassword,
  principalDisplayName: 'Local User',
  principalId: '72000000-0000-4000-8000-000000000010',
  registrationCountry: 'CZ',
  registrationNumber: 'LOCAL-0001',
  tenantId: '70000000-0000-4000-8000-000000000010',
  tenantName: 'Local Tenant',
  tenantSlug: 'local',
});

/**
 * The trusted machine workload local development registers (O73). The shared Storefront client starts
 * and claims portal enrollments on a visitor's behalf before any human session exists, so a local
 * tenant needs its principal bound for that key: `commerce.customer-context.{start,claim}-portal-enrollment`
 * name `commerce.storefront-client`, and without the binding the local gate refuses every enrollment.
 */
export const LOCAL_DEVELOPMENT_STOREFRONT_CLIENT = Object.freeze({
  principalDisplayName: 'Local Storefront Client',
  principalId: '72000000-0000-4000-8000-000000000011',
  workloadKey: 'commerce.storefront-client',
});

/** The second company of the Local Tenant: what a company-restricted person must not be able to select. */
export const LOCAL_DEVELOPMENT_SECOND_LEGAL_ENTITY = Object.freeze({
  legalEntityId: '71000000-0000-4000-8000-000000000011',
  legalName: 'Local Second Legal Entity',
  registrationCountry: 'CZ',
  registrationNumber: 'LOCAL-0002',
});

/**
 * The further local staff people of the Local Tenant, beside its owner, signing in with the local password.
 * They take part through the stage account holders (member of the tenant context and of their companies) and
 * hold the tenant's "Plný přístup" role where their access says: `tenant` in every scope, `company` in the
 * Local Legal Entity only (and a member of no other company), `none` nowhere, so no search contributor's list
 * read admits them.
 */
export const LOCAL_DEVELOPMENT_STAFF_ACCOUNTS = Object.freeze([
  {
    access: 'tenant',
    authBindingId: '73000000-0000-4000-8000-000000000020',
    email: 'tenant@test.com',
    principalDisplayName: 'Local Tenant Staff',
    principalId: '72000000-0000-4000-8000-000000000020',
  },
  {
    access: 'company',
    authBindingId: '73000000-0000-4000-8000-000000000021',
    email: 'company@test.com',
    principalDisplayName: 'Local Company Staff',
    principalId: '72000000-0000-4000-8000-000000000021',
  },
  {
    access: 'none',
    authBindingId: '73000000-0000-4000-8000-000000000022',
    email: 'nolist@test.com',
    principalDisplayName: 'Local Staff Without Lists',
    principalId: '72000000-0000-4000-8000-000000000022',
  },
] as const);

export type LocalDevelopmentStaffAccount = (typeof LOCAL_DEVELOPMENT_STAFF_ACCOUNTS)[number];

/** One human account of the Local Tenant as its Core identity rows name it. */
export interface LocalDevelopmentHumanAccount {
  readonly authBindingId: string;
  readonly authUserId: string;
  readonly principalDisplayName: string;
  readonly principalId: string;
}

/**
 * The MicroVerticals active for the Local Tenant: every owner of the local commerce launch and every
 * contributor of the OntOS Search staff corpus, so a fresh sandbox provisions each module's staff units
 * exactly as an activation would and its owners' writes are accepted.
 */
export const LOCAL_DEVELOPMENT_VERTICALS = Object.freeze([
  'party-registry',
  'commerce-market-catalog',
  'commerce-customer-context',
  'catalog',
  'pricing',
  'payment-term-catalog',
  'price-group-catalog',
  'storefront-registry',
  'assortment',
  'tax',
  'projects',
  'content',
  'commerce-search',
  'commerce-cart',
  'delivery',
  'channel-publication',
  'commerce-storefront-api',
] as const);

export interface LocalDevelopmentConfiguration {
  readonly authBaseUrl: string;
  readonly authSecret: Redacted.Redacted;
  readonly databaseAdminUrl: string;
  readonly email: string;
  readonly password: Redacted.Redacted;
  readonly principalDisplayName: string;
  readonly spiceDb: SpiceDbConfigValue;
  readonly spiceDbCaCertificate: string;
  readonly spiceDbEndpoint: string;
  readonly spiceDbPreSharedKey: Redacted.Redacted;
}

export interface LocalDevelopmentInitializationResult {
  readonly authUser: 'created' | 'existing';
  readonly email: string;
  readonly legalEntityId: string;
  readonly moduleIds: readonly string[];
  readonly principalId: string;
  readonly tenantId: string;
}

export class LocalDevelopmentInitializationError extends Schema.TaggedError<LocalDevelopmentInitializationError>()(
  'LocalDevelopmentInitializationError',
  {
    code: Schema.Literals([
      'local_configuration_invalid',
      'local_contract_invalid',
      'local_conflict',
      'local_owner_dependency_missing',
      'local_persistence_failed',
    ]),
    reason: Schema.String,
  },
) {}

const failure = (
  code: LocalDevelopmentInitializationError['code'],
  reason: string,
): LocalDevelopmentInitializationError => new LocalDevelopmentInitializationError({ code, reason });

export const LOCAL_DEVELOPMENT_OWNER_INITIALIZATION_ORDER = Object.freeze([
  'storefront-registry',
  'commerce-market-catalog',
  'catalog',
  'pricing-currency-support',
  'payment-term-catalog',
  'market-subject-restrictions',
  'customer-commerce-policy',
] as const);

export type LocalDevelopmentOwnerInitializationStep = (typeof LOCAL_DEVELOPMENT_OWNER_INITIALIZATION_ORDER)[number];

export interface LocalDevelopmentOwnerInitializationRequest {
  readonly idempotencyKey: string;
  readonly legalEntityId: string;
  readonly owner: LocalDevelopmentOwnerInitializationStep;
  readonly tenantId: string;
}

export type LocalDevelopmentOwnerReconciler = (
  request: LocalDevelopmentOwnerInitializationRequest,
) => Effect.Effect<void, LocalDevelopmentInitializationError>;

export type LocalDevelopmentOwnerReconcilers = Readonly<
  Partial<Record<LocalDevelopmentOwnerInitializationStep, LocalDevelopmentOwnerReconciler>>
>;

const ownerInitializationRequest = (
  owner: LocalDevelopmentOwnerInitializationStep,
): LocalDevelopmentOwnerInitializationRequest => ({
  idempotencyKey: `ontos-local-owner:${LOCAL_DEVELOPMENT_CONTEXT.tenantId}:${owner}:v1`,
  legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
  owner,
  tenantId: LOCAL_DEVELOPMENT_CONTEXT.tenantId,
});

/**
 * Reconciles local owner facts in dependency order through owner-provided entrypoints.
 *
 * Each owner receives a stable idempotency key, so a complete reconciliation can be
 * retried without inventing new facts. Missing entrypoints fail before any dependent
 * owner is invoked; owner-specific adapters remain responsible for mapping their
 * typed failure into LocalDevelopmentInitializationError.
 */
export const initializeLocalDevelopmentOwners = Effect.fn('LocalDevelopment.initializeOwners')(
  function* initializeOwners(
    reconcilers: LocalDevelopmentOwnerReconcilers,
  ): Effect.fn.Return<void, LocalDevelopmentInitializationError> {
    for (const owner of LOCAL_DEVELOPMENT_OWNER_INITIALIZATION_ORDER) {
      const reconcile = reconcilers[owner];
      yield* reconcile === undefined
        ? failure('local_owner_dependency_missing', `The ${owner} local owner reconciler is unavailable`)
        : reconcile(ownerInitializationRequest(owner));
    }
  },
);

const loopbackHosts = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

const validateLoopbackHttpOrigin = (value: string): Effect.Effect<string, LocalDevelopmentInitializationError> => {
  const parsed = URL.parse(value);
  if (
    parsed === null ||
    parsed.protocol !== 'http:' ||
    parsed.origin !== value ||
    !loopbackHosts.has(parsed.hostname)
  ) {
    return Effect.fail(failure('local_configuration_invalid', 'BETTER_AUTH_URL must be an exact local HTTP origin'));
  }
  return Effect.succeed(value);
};

const TrimmedNonEmptyString = Schema.Trim.check(Schema.isNonEmpty());

const localDevelopmentConfigSource = Config.all({
  authBaseUrl: Config.schema(TrimmedNonEmptyString, 'BETTER_AUTH_URL'),
  authSecret: Config.Redacted('BETTER_AUTH_SECRET'),
  databaseAdminUrl: Config.schema(TrimmedNonEmptyString, 'DATABASE_ADMIN_URL'),
  databaseUrl: Config.schema(TrimmedNonEmptyString, 'DATABASE_URL'),
  deploymentEnvironment: Config.schema(Schema.Trim, 'ULTRAMODERN_DEPLOYMENT_ENVIRONMENT').pipe(
    Config.withDefault('development'),
  ),
  spiceDbCaCertificate: Config.schema(TrimmedNonEmptyString, 'SPICEDB_CA_CERT'),
  spiceDbEndpoint: Config.schema(TrimmedNonEmptyString, 'SPICEDB_ENDPOINT'),
  spiceDbPreSharedKey: Config.Redacted('SPICEDB_PRESHARED_KEY'),
});

const environmentProvider = (environment: LocalDevelopmentEnvironment) => ConfigProvider.fromUnknown(environment);

const parseLocalDevelopmentConfigurationFromProvider = (provider: ConfigProvider.ConfigProvider) =>
  Effect.gen(function* parseConfiguration() {
    const source = yield* localDevelopmentConfigSource
      .parse(provider)
      .pipe(
        Effect.mapError(() => failure('local_configuration_invalid', 'The local development configuration is invalid')),
      );
    if (source.deploymentEnvironment !== 'development') {
      return yield* failure(
        'local_configuration_invalid',
        'Local initialization can run only in the development environment',
      );
    }
    const authSecret = Redacted.make(Redacted.value(source.authSecret).trim());
    if (Redacted.value(authSecret).length < 32) {
      return yield* failure('local_configuration_invalid', 'BETTER_AUTH_SECRET must contain at least 32 characters');
    }
    const databasePair = yield* parseDatabaseConnectionPair({
      DATABASE_ADMIN_URL: source.databaseAdminUrl,
      DATABASE_URL: source.databaseUrl,
    }).pipe(Effect.mapError((error) => failure('local_configuration_invalid', error.reason)));
    if (!loopbackHosts.has(databasePair.admin.host) || !loopbackHosts.has(databasePair.runtime.host)) {
      return yield* failure('local_configuration_invalid', 'Both PostgreSQL endpoints must be local');
    }
    const spiceDbPreSharedKey = Redacted.make(Redacted.value(source.spiceDbPreSharedKey).trim());
    const spiceDb = yield* parseSpiceDbConfig({
      SPICEDB_CA_CERT: source.spiceDbCaCertificate,
      SPICEDB_ENDPOINT: source.spiceDbEndpoint,
      SPICEDB_PRESHARED_KEY: Redacted.value(spiceDbPreSharedKey),
      ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: source.deploymentEnvironment,
    }).pipe(Effect.mapError((error) => failure('local_configuration_invalid', error.reason)));
    const parsedSpiceDbEndpoint = URL.parse(`http://${spiceDb.endpoint}`);
    if (parsedSpiceDbEndpoint === null || !loopbackHosts.has(parsedSpiceDbEndpoint.hostname)) {
      return yield* failure('local_configuration_invalid', 'SpiceDB must be a local endpoint');
    }
    const authBaseUrl = yield* validateLoopbackHttpOrigin(source.authBaseUrl);
    return {
      authBaseUrl,
      authSecret,
      databaseAdminUrl: databasePair.admin.connectionString,
      email: LOCAL_DEVELOPMENT_CONTEXT.email,
      password: LOCAL_DEVELOPMENT_CONTEXT.password,
      principalDisplayName: LOCAL_DEVELOPMENT_CONTEXT.principalDisplayName,
      spiceDb,
      spiceDbCaCertificate: source.spiceDbCaCertificate,
      spiceDbEndpoint: spiceDb.endpoint,
      spiceDbPreSharedKey,
    };
  });

export const parseLocalDevelopmentConfiguration = (
  environment: LocalDevelopmentEnvironment,
): Effect.Effect<LocalDevelopmentConfiguration, LocalDevelopmentInitializationError> =>
  parseLocalDevelopmentConfigurationFromProvider(environmentProvider(environment));

export const classifyExactLocalRecord = <Expected extends ExactRecord>(
  label: string,
  existing: ExactRecord | undefined,
  expected: Expected,
): Effect.Effect<'create' | 'existing', LocalDevelopmentInitializationError> =>
  Effect.gen(function* classifyRecord() {
    if (existing === undefined) {
      return 'create' as const;
    }
    const conflictingFields = Object.entries(expected).flatMap(([key, value]) =>
      existing[key] === value ? [] : [key],
    );
    if (conflictingFields.length > 0) {
      return yield* failure(
        'local_conflict',
        `Existing ${label} conflicts with the local development definition (${conflictingFields.join(', ')})`,
      );
    }
    return 'existing' as const;
  });

export const classifyLocalModuleState = (
  label: string,
  existing: ExactRecord | undefined,
  expected: ExactRecord,
): Effect.Effect<'create' | 'existing', LocalDevelopmentInitializationError> =>
  classifyExactLocalRecord(label, existing, {
    moduleKey: expected['moduleKey'] ?? null,
    state: expected['state'] ?? null,
    tenantId: expected['tenantId'] ?? null,
  });

const TopologySchema = Schema.Struct({
  verticals: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
    }),
  ),
});

type DeriveContract = typeof deriveOntosModuleDeploymentContract;

/** The deployment contracts of the activated MicroVerticals, in module ID order. */
export const deriveActivatedContracts = (
  workspaceRoot: string,
  deriveContract: DeriveContract = deriveOntosModuleDeploymentContract,
  activatedVerticals: readonly string[] = LOCAL_DEVELOPMENT_VERTICALS,
) =>
  Effect.gen(function* deriveContracts() {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const topologySource = yield* fileSystem
      .readFileString(pathService.join(workspaceRoot, 'topology/reference-topology.json'))
      .pipe(Effect.mapError(() => failure('local_contract_invalid', 'The authoritative topology could not be read')));
    const topology = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TopologySchema))(topologySource).pipe(
      Effect.mapError(() => failure('local_contract_invalid', 'The authoritative topology is invalid')),
    );
    if (topology.verticals.length === 0) {
      return yield* failure('local_contract_invalid', 'The authoritative topology has no MicroVerticals');
    }
    const verticals = topology.verticals.map(({ id }) => id);
    const knownVerticals = new Set(verticals);
    if (knownVerticals.size !== verticals.length) {
      return yield* failure('local_contract_invalid', 'The authoritative topology has duplicate verticals');
    }
    if (new Set(activatedVerticals).size !== activatedVerticals.length) {
      return yield* failure('local_contract_invalid', 'Local activation contains duplicate MicroVerticals');
    }
    const missingVerticals = activatedVerticals.filter((vertical) => !knownVerticals.has(vertical));
    if (missingVerticals.length > 0) {
      return yield* failure(
        'local_contract_invalid',
        `Configured local MicroVerticals are missing from the topology (${missingVerticals.join(', ')})`,
      );
    }
    const contracts = yield* Effect.forEach(
      activatedVerticals,
      (vertical) =>
        deriveContract({ vertical, workspaceRoot }).pipe(
          Effect.mapError(() =>
            failure('local_contract_invalid', `The ${vertical} deployment contract could not be derived`),
          ),
        ),
      { concurrency: 'unbounded' },
    );
    const moduleIds = contracts.map((contract) => contract.manifest.module.id);
    if (new Set(moduleIds).size !== moduleIds.length) {
      return yield* failure('local_contract_invalid', 'Generated contracts contain duplicate module IDs');
    }
    return EffectArray.sort(
      contracts,
      Order.mapInput(Order.String, (contract: (typeof contracts)[number]) => contract.manifest.module.id),
    );
  });

export const deriveActivatedModuleIds = (
  workspaceRoot: string,
  deriveContract: DeriveContract = deriveOntosModuleDeploymentContract,
  activatedVerticals: readonly string[] = LOCAL_DEVELOPMENT_VERTICALS,
) =>
  deriveActivatedContracts(workspaceRoot, deriveContract, activatedVerticals).pipe(
    Effect.map((contracts) => contracts.map((contract) => contract.manifest.module.id)),
  );

export const moduleStateIdFor = (moduleId: string): string => {
  const hexadecimal = createHash('sha256')
    .update(`ontos-local-module-state:${moduleId}`, 'utf-8')
    .digest('hex')
    .slice(0, 32);
  const variantNibble = Number.parseInt(hexadecimal.charAt(16), 16);
  const value = `${hexadecimal.slice(0, 12)}4${hexadecimal.slice(13, 16)}${((variantNibble % 4) + 8).toString(16)}${hexadecimal.slice(17)}`;
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
};

interface LocalAuthCredentials {
  readonly email: string;
  readonly name: string;
  readonly password: Redacted.Redacted;
}

const ensureAuthUser = Effect.fn('LocalDevelopment.ensureAuthUser')(function* ensureAuthUserEffect(
  configuration: LocalDevelopmentConfiguration,
  credentials: LocalAuthCredentials,
) {
  const { adapter, executor: database } = yield* AuthDatabase;
  const existingUsers = yield* database
    .select({ email: user.email, id: user.id, name: user.name })
    .from(user)
    .where(eq(user.email, credentials.email))
    .limit(2)
    .pipe(Effect.mapError(() => failure('local_persistence_failed', 'The local Better Auth user could not be loaded')));
  if (existingUsers.length > 1) {
    return yield* failure('local_conflict', `Multiple Better Auth users use ${credentials.email}`);
  }
  const [existingUser] = existingUsers;
  if (existingUser !== undefined) {
    yield* classifyExactLocalRecord('Better Auth user', existingUser, {
      email: credentials.email,
      name: credentials.name,
    });
    const credentialRows = yield* database
      .select({ password: account.password })
      .from(account)
      .where(and(eq(account.userId, existingUser.id), eq(account.providerId, 'credential')))
      .limit(2)
      .pipe(
        Effect.mapError(() =>
          failure('local_persistence_failed', 'The local Better Auth credentials could not be loaded'),
        ),
      );
    const [credential] = credentialRows.length === 1 ? credentialRows : [];
    if (credential?.password === null || credential?.password === undefined) {
      return yield* failure(
        'local_conflict',
        `The existing local user ${credentials.email} has conflicting credentials`,
      );
    }
    const storedPassword = credential.password;
    const validPassword = yield* Effect.tryPromise({
      catch: () => failure('local_persistence_failed', 'The local Better Auth password could not be verified'),
      try: async () =>
        await verifyPassword({
          hash: storedPassword,
          password: Redacted.value(credentials.password),
        }),
    });
    if (!validPassword) {
      return yield* failure(
        'local_conflict',
        `The existing local user ${credentials.email} has conflicting credentials`,
      );
    }
    return { status: 'existing' as const, userId: existingUser.id };
  }
  const created = yield* Effect.tryPromise({
    catch: () => failure('local_persistence_failed', 'The local Better Auth user could not be created'),
    try: async () => {
      const authentication = betterAuth({
        baseURL: configuration.authBaseUrl,
        database: adapter,
        emailAndPassword: {
          autoSignIn: false,
          disableSignUp: true,
          enabled: true,
        },
        logger: { disabled: true },
        plugins: [admin()],
        secret: Redacted.value(configuration.authSecret),
      });
      return await authentication.api.createUser({
        body: {
          email: credentials.email,
          name: credentials.name,
          password: Redacted.value(credentials.password),
        },
      });
    },
  });
  return { status: 'created' as const, userId: created.user.id };
});

const reconcileLocalModules = Effect.fn('LocalDevelopment.reconcileLocalModules')(function* reconcileModuleStates(
  transaction: CoreTransaction,
  installedModuleKeys: readonly string[],
) {
  const context = LOCAL_DEVELOPMENT_CONTEXT;
  for (const moduleId of installedModuleKeys) {
    const moduleStateId = moduleStateIdFor(moduleId);
    const moduleCandidates = yield* transaction
      .select({
        moduleKey: tenantModuleStates.moduleKey,
        state: tenantModuleStates.state,
        tenantId: tenantModuleStates.tenantId,
        tenantModuleStateId: tenantModuleStates.tenantModuleStateId,
      })
      .from(tenantModuleStates)
      .where(
        or(
          eq(tenantModuleStates.tenantModuleStateId, moduleStateId),
          and(eq(tenantModuleStates.tenantId, context.tenantId), eq(tenantModuleStates.moduleKey, moduleId)),
        ),
      )
      .limit(2);
    if (moduleCandidates.length > 1) {
      return yield* failure('local_conflict', `The ${moduleId} module-state identity conflicts`);
    }
    const expectedModuleState = {
      moduleKey: moduleId,
      state: 'active',
      tenantId: context.tenantId,
      tenantModuleStateId: moduleStateId,
    } as const;
    if (
      (yield* classifyLocalModuleState(`${moduleId} module state`, moduleCandidates[0], expectedModuleState)) ===
      'create'
    ) {
      yield* transaction.insert(tenantModuleStates).values(expectedModuleState);
    }
  }
  return yield* Effect.void;
});

export const reconcileCoreContext = (
  database: CoreDatabaseExecutor,
  accounts: readonly LocalDevelopmentHumanAccount[],
  installedModuleKeys: readonly string[],
  staffSearch?: { readonly composition: TenantStaffSearchComposition; readonly scope: OperationalScope },
): Effect.Effect<void, LocalDevelopmentInitializationError> =>
  database
    .transaction(
      Effect.fn('LocalDevelopment.reconcileCoreContext')(function* reconcileContext(transaction) {
        const context = LOCAL_DEVELOPMENT_CONTEXT;
        const tenantCandidates = yield* transaction
          .select({
            defaultLocale: tenants.defaultLocale,
            name: tenants.name,
            slug: tenants.slug,
            status: tenants.status,
            tenantId: tenants.tenantId,
          })
          .from(tenants)
          .where(or(eq(tenants.tenantId, context.tenantId), eq(tenants.slug, context.tenantSlug)))
          .limit(2);
        if (tenantCandidates.length > 1) {
          return yield* failure('local_conflict', 'The local tenant identity conflicts');
        }
        const expectedTenant = {
          defaultLocale: context.defaultLocale,
          name: context.tenantName,
          slug: context.tenantSlug,
          status: 'active',
          tenantId: context.tenantId,
        } as const;
        if ((yield* classifyExactLocalRecord('tenant', tenantCandidates[0], expectedTenant)) === 'create') {
          yield* transaction.insert(tenants).values(expectedTenant);
        }

        for (const legalEntity of [context, LOCAL_DEVELOPMENT_SECOND_LEGAL_ENTITY]) {
          const legalCandidates = yield* selectBootstrapLegalEntities(transaction, { ...context, ...legalEntity });
          if (legalCandidates.length > 1) {
            return yield* failure('local_conflict', `The ${legalEntity.legalName} identity conflicts`);
          }
          const expectedLegalEntity = {
            legalEntityId: legalEntity.legalEntityId,
            legalName: legalEntity.legalName,
            registrationCountry: legalEntity.registrationCountry,
            registrationNumber: legalEntity.registrationNumber,
            status: 'active',
            tenantId: context.tenantId,
          } as const;
          if ((yield* classifyExactLocalRecord('Legal Entity', legalCandidates[0], expectedLegalEntity)) === 'create') {
            yield* transaction.insert(legalEntities).values(expectedLegalEntity);
          }
        }

        // The local storefront-client workload principal (O73): a service identity of this tenant whose
        // registered workload the gate admits on the portal-enrollment carriers.
        const storefrontClient = LOCAL_DEVELOPMENT_STOREFRONT_CLIENT;
        const workloadCandidates = yield* transaction
          .select({ kind: principals.kind, status: principals.status, tenantId: principals.tenantId })
          .from(principals)
          .where(eq(principals.principalId, storefrontClient.principalId))
          .limit(1);
        const expectedWorkloadPrincipal = {
          kind: 'service' as const,
          status: 'active' as const,
          tenantId: context.tenantId,
        };
        if (
          (yield* classifyExactLocalRecord('workload principal', workloadCandidates[0], expectedWorkloadPrincipal)) ===
          'create'
        ) {
          yield* transaction.insert(principals).values({
            displayName: storefrontClient.principalDisplayName,
            kind: 'service',
            principalId: storefrontClient.principalId,
            status: 'active',
            tenantId: context.tenantId,
          });
        }

        // Every human of the Local Tenant: its principal and its Better Auth binding in the staff namespace.
        for (const humanAccount of accounts) {
          const identity = {
            ...context,
            authBindingId: humanAccount.authBindingId,
            principalDisplayName: humanAccount.principalDisplayName,
            principalId: humanAccount.principalId,
          };
          const expectedPrincipal = bootstrapPrincipalRecord(identity);
          const principalCandidates = yield* selectBootstrapPrincipals(transaction, identity);
          if ((yield* classifyExactLocalRecord('principal', principalCandidates[0], expectedPrincipal)) === 'create') {
            yield* transaction.insert(principals).values(expectedPrincipal);
          }
          const bindingCandidates = yield* selectBootstrapAuthBindings(
            transaction,
            identity,
            humanAccount.authUserId,
            STAFF_AUTHENTICATION_NAMESPACE_ID,
          );
          if (bindingCandidates.length > 1) {
            return yield* failure('local_conflict', 'The local authentication binding conflicts');
          }
          const expectedBinding = {
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            principalAuthBindingId: humanAccount.authBindingId,
            principalId: humanAccount.principalId,
            provider: 'better_auth',
            providerSubjectId: humanAccount.authUserId,
            status: 'active',
            subjectType: 'user',
            tenantId: context.tenantId,
          } as const;
          if (
            (yield* classifyExactLocalRecord('authentication binding', bindingCandidates[0], expectedBinding)) ===
            'create'
          ) {
            yield* transaction.insert(principalAuthBindings).values(expectedBinding);
          }
        }

        yield* reconcileLocalModules(transaction, installedModuleKeys);
        if (staffSearch !== undefined) {
          // The module states are active, so in this same transaction the tenant's OntOS Search staff corpus
          // becomes exactly the activated composition's admitted units, as an activation leaves it; a re-run
          // keeps every unchanged unit with its epochs. Owners refuse staff writes for an unprovisioned unit.
          const scoped = yield* installOperationalScope(transaction, staffSearch.scope).pipe(
            Effect.mapError(() => failure('local_persistence_failed', 'The local tenant scope could not be installed')),
          );
          yield* reconcileTenantStaffSearch(scoped, {
            composition: staffSearch.composition,
            tenantId: context.tenantId,
          }).pipe(
            Effect.mapError(() =>
              failure('local_persistence_failed', 'The local OntOS Search staff corpus could not be reconciled'),
            ),
          );
        }
        return yield* Effect.void;
      }),
    )
    .pipe(
      // Native SQL commit/rollback errors are defects; preserve unrelated defects.
      Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
      Effect.catchTag('EffectDrizzleQueryError', () =>
        failure('local_persistence_failed', 'The local Core context could not be reconciled'),
      ),
      Effect.catchTag('SqlError', () =>
        failure('local_persistence_failed', 'The local Core context could not be reconciled'),
      ),
    );

/** `app/.env` under the process environment, accepted only as a local development setup (loopback, development). */
export const loadRootConfiguration = () =>
  Effect.gen(function* loadConfiguration() {
    const fileProvider = yield* ConfigProvider.fromDotEnv({
      path: path.join(import.meta.dirname, '..', '.env'),
    }).pipe(Effect.mapError(() => failure('local_configuration_invalid', 'Unable to load app/.env')));
    const provider = ConfigProvider.orElse(ConfigProvider.fromEnv(), fileProvider);
    return yield* parseLocalDevelopmentConfigurationFromProvider(provider);
  });

/**
 * The installation runtime of this root: the engine transport of the local SpiceDB and the six access
 * writers over the local Core database. `apps/shell-super-app/scripts/bootstrap-stage-accounts.mts`
 * composes the same layer for stage, because each process root owns its own transport and pool.
 */
const localInstallationRuntime = (
  databaseLayers: Layer.Layer<CoreDatabase, DatabaseConnectionError>,
  spiceDb: SpiceDbConfigValue,
): Layer.Layer<InstallationRuntime | AccessChangesStore, DatabaseConnectionError, SecureRandom.SecureRandom> => {
  // The engine transport belongs to this run: it is opened with the layer and closed when the run ends.
  const engine = Layer.effect(
    AccessProjectionCompiler,
    Effect.acquireRelease(
      Effect.sync(() => makeAccessProjectionTransport(spiceDb)),
      (transport) => Effect.sync(() => transport.close()),
    ).pipe(Effect.map((transport) => makeAccessProjectionCompiler(transport))),
  );
  const memberships = AccessMembershipStoreLive;
  // A database that cannot be opened is a defect of this seed run, not a decision of the bootstrap.
  const platform = Layer.mergeAll(databaseLayers, engine);
  const stores = Layer.mergeAll(
    TenantIntentLoaderLive,
    AccessWriteJournalStoreLive,
    AccessChangesStoreLive,
    memberships,
  ).pipe(Layer.provide(platform));
  const catalog = AccessCatalogSnapshotWriterLive.pipe(Layer.provide(stores));
  const writer = AccessProjectionWriterLive.pipe(Layer.provide(Layer.mergeAll(stores, platform)));
  const bootstrap = TenantAccessBootstrapLive.pipe(Layer.provide(Layer.mergeAll(stores, platform, catalog, writer)));
  return Layer.mergeAll(bootstrap, writer, catalog, stores, platform) satisfies Layer.Layer<
    InstallationRuntime | AccessChangesStore,
    DatabaseConnectionError,
    SecureRandom.SecureRandom
  >;
};

const FULL_ACCESS = 'full-access';
const SHELL_ONLY = 'shell-only';
export type LocalStaffRole = typeof FULL_ACCESS | typeof SHELL_ONLY;

/** The stable identity of the local role that holds the Shell's own reads and nothing of any module. */
const localRoleIds = (tenantId: string, key: string = SHELL_ONLY) => ({
  roleId: RoleIdSchema.make(stableUuid(['ontos.local.role', tenantId, key].join(':'))),
  roleRevisionId: RoleRevisionIdSchema.make(stableUuid(['ontos.local.role-revision', tenantId, key].join(':'))),
});

/** The Shell's own capabilities: signing in to a company, the composition and the search box itself. */
const SHELL_CAPABILITY_PREFIX = 'core.shell.';

/** One role a local staff person holds and the scopes it is assigned in. */
export interface LocalStaffAssignment {
  readonly role: LocalStaffRole;
  readonly scopes: readonly BootstrapScope[];
}

/** Where one local staff person is a member and which roles they hold where. */
export interface LocalStaffGrant {
  readonly assignments: readonly LocalStaffAssignment[];
  readonly member: readonly BootstrapScope[];
}

const isTenantContext = (entry: BootstrapScope): boolean =>
  Match.value(entry).pipe(
    Match.tag('TenantContext', () => true),
    Match.tag('LegalEntity', () => false),
    Match.exhaustive,
  );

const isLocalCompany = (entry: BootstrapScope): boolean =>
  Match.value(entry).pipe(
    Match.tag('TenantContext', () => false),
    Match.tag('LegalEntity', ({ legalEntityId }) => legalEntityId === LOCAL_DEVELOPMENT_CONTEXT.legalEntityId),
    Match.exhaustive,
  );

/**
 * `tenant` holds "Plný přístup" everywhere. `company` is a member of the tenant context and the Local Legal
 * Entity only (it cannot select the second company) and holds "Plný přístup" only in its company; in the tenant
 * context, where the Shell's tenant and optional reads are decided, it holds only the Shell's own reads. `none`
 * holds only the Shell's own reads everywhere, so no search contributor's list read admits it.
 */
export const localStaffGrant = (
  access: LocalDevelopmentStaffAccount['access'],
  scopes: readonly BootstrapScope[],
): LocalStaffGrant =>
  Match.value(access).pipe(
    Match.when('tenant', (): LocalStaffGrant => ({ assignments: [{ role: FULL_ACCESS, scopes }], member: scopes })),
    Match.when('company', (): LocalStaffGrant => {
      const tenantContext = scopes.filter(isTenantContext);
      const ownCompany = scopes.filter(isLocalCompany);
      return {
        assignments: [
          { role: SHELL_ONLY, scopes: tenantContext },
          { role: FULL_ACCESS, scopes: ownCompany },
        ],
        member: [...tenantContext, ...ownCompany],
      };
    }),
    Match.when('none', (): LocalStaffGrant => ({ assignments: [{ role: SHELL_ONLY, scopes }], member: scopes })),
    Match.exhaustive,
  );

/** The grant incarnation writes of the Shell-only role keep live rows, so no unique index can collide. */
const NO_UNIQUE_CONSTRAINTS: ReadonlySet<string> = new Set();

const intentFailure = (error: { readonly code: string; readonly reason: string }) =>
  failure('local_persistence_failed', `${error.code}: ${error.reason}`);

/**
 * The further local staff people through the stage account holders: the Shell-only role (created once), their
 * memberships, their assignments where `localStaffGrant` says, then one projection of that intent. A re-run
 * writes nothing new and revives nothing an administrator ended.
 */
interface LocalCompanyRole {
  readonly capabilities: readonly string[];
  readonly legalEntityId: string;
  readonly name: string;
}

const grantLocalStaffAccess = Effect.fn('LocalDevelopment.grantLocalStaffAccess')(function* grantStaffAccess(
  database: AccessIntentDatabase,
  scope: OperationalScope,
  bootstrapped: BootstrapTenantAccessResult,
  companyRoles: readonly LocalCompanyRole[],
) {
  const changes = yield* AccessChangesStore;
  const memberships = yield* AccessMembershipStore;
  const writer = yield* AccessProjectionWriter;
  const validFrom = yield* DateTime.nowAsDate;
  const loaded = yield* changes.loadTenantChanges(scope).pipe(Effect.mapError(intentFailure));
  const provision = Effect.fn('LocalDevelopment.provisionRole')(function* provisionRole(
    role: ReturnType<typeof localRoleIds>,
    name: string,
    selected: BootstrapTenantAccessResult['cells'],
    scopes: readonly BootstrapScope[],
  ) {
    const pinned = findRole(loaded.roles, role.roleId);
    const cells = pinned?.revision.cells ?? selected;
    if (pinned === undefined) {
      yield* writeRoleCreation({
        catalogSnapshotId: bootstrapped.catalogSnapshotId,
        cells,
        decidedAt: validFrom,
        name,
        scope,
        targetRevisionId: role.roleRevisionId,
        targetRoleId: role.roleId,
      }).pipe(Effect.mapError(intentFailure));
    }
    yield* runScoped(database, scope, NO_UNIQUE_CONSTRAINTS, (transaction) =>
      writeGrantIncarnations(transaction, {
        addedCells: cells,
        removedCells: [],
        roleId: role.roleId,
        scopeIds: scopes.map(({ scopeId }) => scopeId),
        targetRevisionId: pinned?.revision.id ?? role.roleRevisionId,
        tenantId: bootstrapped.tenantId,
      }),
    ).pipe(Effect.mapError(intentFailure));
  });
  const shellRole = localRoleIds(bootstrapped.tenantId);
  yield* provision(
    shellRole,
    'Jen Shell (lokální)',
    bootstrapped.cells.filter(({ capabilityKey }) => capabilityKey.startsWith(SHELL_CAPABILITY_PREFIX)),
    bootstrapped.scopes,
  );
  const authorities = {
    [FULL_ACCESS]: { roleId: bootstrapped.roleId, roleRevisionId: bootstrapped.roleRevisionId },
    [SHELL_ONLY]: shellRole,
  } satisfies Readonly<Record<LocalStaffRole, ReturnType<typeof localRoleIds>>>;
  const grants = LOCAL_DEVELOPMENT_STAFF_ACCOUNTS.map((staff) => ({
    grant: localStaffGrant(staff.access, bootstrapped.scopes),
    principalId: staff.principalId,
  }));
  for (const { grant, principalId } of grants) {
    yield* recordStageHolderMemberships(memberships, scope, {
      assignedBy: bootstrapped.ownerPrincipalId,
      holder: stageHolderOf({
        authority: { ...authorities[FULL_ACCESS], tenantId: bootstrapped.tenantId },
        principalId,
        scopes: grant.member,
        validFrom,
      }),
    }).pipe(Effect.mapError(intentFailure));
  }
  yield* writeStageAssignments(database, scope, {
    assignedBy: bootstrapped.ownerPrincipalId,
    holders: grants.flatMap(({ grant, principalId }) =>
      grant.assignments.map(({ role, scopes }) =>
        stageHolderOf({
          authority: { ...authorities[role], tenantId: bootstrapped.tenantId },
          principalId,
          scopes,
          validFrom,
        }),
      ),
    ),
  }).pipe(Effect.mapError(intentFailure));
  // Optional disposable sandbox roles use the same release, grant incarnations and projection as local staff.
  for (const { capabilities, legalEntityId, name } of companyRoles) {
    const scopes = bootstrapped.scopes.filter(
      (entry) => Predicate.isTagged(entry, 'LegalEntity') && entry.legalEntityId === legalEntityId,
    );
    const cells = bootstrapped.cells.filter(
      ({ capabilityKey, mode }) => mode === 'run' && capabilities.includes(capabilityKey),
    );
    const role = localRoleIds(bootstrapped.tenantId, `company:${legalEntityId}:${name}`);
    yield* provision(role, name, cells, scopes);
    yield* writeStageAssignments(database, scope, {
      assignedBy: bootstrapped.ownerPrincipalId,
      holders: LOCAL_DEVELOPMENT_STAFF_ACCOUNTS.flatMap(({ access, principalId }) =>
        access === 'none'
          ? [
              stageHolderOf({
                authority: { ...role, tenantId: bootstrapped.tenantId },
                principalId,
                scopes,
                validFrom,
              }),
            ]
          : [],
      ),
    }).pipe(Effect.mapError(intentFailure));
  }
  yield* writer.reconcileTenant({ scope }).pipe(Effect.mapError(intentFailure));
});

export const initializeLocalDevelopment = (
  environmentEffect?: Effect.Effect<LocalDevelopmentEnvironment, LocalDevelopmentInitializationError>,
  companyRoles: readonly LocalCompanyRole[] = [],
): Effect.Effect<
  LocalDevelopmentInitializationResult,
  LocalDevelopmentInitializationError,
  NodeServices.NodeServices | SecureRandom.SecureRandom
> =>
  Effect.gen(function* initialize() {
    const configuration =
      environmentEffect === undefined
        ? yield* loadRootConfiguration()
        : yield* environmentEffect.pipe(Effect.flatMap(parseLocalDevelopmentConfiguration));
    const workspaceRoot = path.join(import.meta.dirname, '..');
    const contracts = yield* deriveActivatedContracts(
      workspaceRoot,
      deriveOntosModuleDeploymentContract,
      LOCAL_DEVELOPMENT_VERTICALS,
    );
    const moduleIds = contracts.map((contract) => contract.manifest.module.id);
    // The declarations of the whole composition (O69): a tenant's release is compiled from them, and a
    // release without the governed reads would leave the local user unable to read anything. The set is
    // the pinned catalog artifact, so this process root never scans source code; the drift check keeps it
    // current with the declarations in the tree.
    const accessModules = yield* accessCatalogOwnerPin(workspaceRoot, 'shell-super-app').pipe(
      Effect.flatMap(({ accessCatalogSha256 }) =>
        readApprovedAccessCatalog(workspaceRoot, approvedCatalogPins(contracts, accessCatalogSha256)),
      ),
      Effect.mapError(() => failure('local_contract_invalid', 'The pinned access catalog artifact could not be read')),
    );
    const installedModuleKeys = installedModuleKeysOf(moduleIds, accessModules);
    const authUsers = yield* Effect.all(
      [
        ensureAuthUser(configuration, {
          email: configuration.email,
          name: configuration.principalDisplayName,
          password: configuration.password,
        }),
        ...LOCAL_DEVELOPMENT_STAFF_ACCOUNTS.map((staff) =>
          ensureAuthUser(configuration, {
            email: staff.email,
            name: staff.principalDisplayName,
            password: configuration.password,
          }),
        ),
      ],
      { concurrency: 1 },
    ).pipe(
      Effect.provide(
        AuthDatabaseLive.pipe(
          Layer.provide(
            Layer.succeed(AuthConfig, {
              baseUrl: configuration.authBaseUrl,
              connectionString: configuration.databaseAdminUrl,
              secret: Redacted.value(configuration.authSecret),
              secureCookies: false,
              supportUserIds: [],
              trustedOrigins: [configuration.authBaseUrl],
            }),
          ),
        ),
      ),
      Effect.catchTag('AuthDatabaseConnectionError', () =>
        failure('local_persistence_failed', 'The local authentication database could not be opened'),
      ),
    );
    const databaseConfiguration = yield* parseDatabaseConfig({
      DATABASE_URL: configuration.databaseAdminUrl,
    }).pipe(
      Effect.mapError(() => failure('local_configuration_invalid', 'The local Core database configuration is invalid')),
    );
    const databaseLayers = CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(DatabaseConfig, databaseConfiguration)),
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
    );
    const [authUser] = authUsers;
    const accounts = [LOCAL_DEVELOPMENT_CONTEXT, ...LOCAL_DEVELOPMENT_STAFF_ACCOUNTS].flatMap(
      (humanAccount, index): readonly LocalDevelopmentHumanAccount[] => {
        const authUserId = authUsers[index]?.userId;
        return authUserId === undefined
          ? []
          : [
              {
                authBindingId: humanAccount.authBindingId,
                authUserId,
                principalDisplayName: humanAccount.principalDisplayName,
                principalId: humanAccount.principalId,
              },
            ];
      },
    );
    yield* Effect.gen(function* initializeCore() {
      const database = yield* CoreDatabase;
      const scope = yield* stageScopeOf({
        principalId: LOCAL_DEVELOPMENT_CONTEXT.principalId,
        tenantId: LOCAL_DEVELOPMENT_CONTEXT.tenantId,
      }).pipe(Effect.mapError((error) => failure('local_contract_invalid', error.reason)));
      yield* reconcileCoreContext(database.executor, accounts, installedModuleKeys, {
        composition: { contracts },
        scope,
      });
      // One bootstrap of the local tenant: its scopes, its owner's memberships, the release and the role
      // "Plný přístup" — projected by the single Core writer, which is what the local gate reads.
      const bootstrap = yield* TenantAccessBootstrap;
      const bootstrapped = yield* bootstrap
        .bootstrapTenantAccess({
          legalEntityIds: [
            LegalEntityIdSchema.make(LOCAL_DEVELOPMENT_CONTEXT.legalEntityId),
            LegalEntityIdSchema.make(LOCAL_DEVELOPMENT_SECOND_LEGAL_ENTITY.legalEntityId),
          ],
          modules: accessModules,
          scope,
        })
        .pipe(Effect.mapError((error) => failure('local_persistence_failed', `${error.code}: ${error.reason}`)));
      yield* grantLocalStaffAccess(database, scope, bootstrapped, companyRoles);
      // The operator-declared workload of the local tenant: the shared Storefront client, registered
      // through Core's own registry so the gate admits it on the portal-enrollment carriers (O73).
      const storefrontClient = LOCAL_DEVELOPMENT_STOREFRONT_CLIENT;
      yield* writeWorkloadBindings(database, scope, {
        bindings: [
          {
            bindingId: AccessWorkloadBindingIdSchema.make(
              stableUuid(
                [
                  'ontos.local.workload-binding',
                  LOCAL_DEVELOPMENT_CONTEXT.tenantId,
                  storefrontClient.principalId,
                  storefrontClient.workloadKey,
                ].join(':'),
              ),
            ),
            createdAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
            incarnation: AccessWorkloadBindingIdSchema.make(
              stableUuid(
                [
                  'ontos.local.workload-incarnation',
                  LOCAL_DEVELOPMENT_CONTEXT.tenantId,
                  storefrontClient.principalId,
                  storefrontClient.workloadKey,
                ].join(':'),
              ),
            ),
            principalId: PrincipalIdSchema.make(storefrontClient.principalId),
            tenantId: TenantIdSchema.make(LOCAL_DEVELOPMENT_CONTEXT.tenantId),
            workloadKey: WorkloadKeySchema.make(storefrontClient.workloadKey),
          },
        ],
      }).pipe(Effect.mapError((error) => failure('local_persistence_failed', `${error.code}: ${error.reason}`)));
    }).pipe(
      Effect.provide(localInstallationRuntime(databaseLayers, configuration.spiceDb)),
      // A pool that cannot be opened is this seed's failure, reported with the reason it recorded.
      Effect.catchTag('DatabaseConnectionError', () =>
        failure('local_persistence_failed', 'The local Core database could not be opened'),
      ),
    );
    return {
      authUser: authUser?.status ?? 'existing',
      email: configuration.email,
      legalEntityId: LOCAL_DEVELOPMENT_CONTEXT.legalEntityId,
      moduleIds,
      principalId: LOCAL_DEVELOPMENT_CONTEXT.principalId,
      tenantId: LOCAL_DEVELOPMENT_CONTEXT.tenantId,
    };
  });

const runLocalDevelopmentInitialization = Effect.matchEffect(initializeLocalDevelopment(), {
  onFailure: (error) => Console.error(error.reason).pipe(Effect.as(false)),
  onSuccess: (result) =>
    Console.log(
      `Local development initialized for ${result.email}; auth user ${result.authUser}; ${result.moduleIds.length} module(s) active.`,
    ).pipe(Effect.as(true)),
});

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const succeeded = await Effect.runPromise(
    runLocalDevelopmentInitialization.pipe(
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  );
  if (!succeeded) {
    process.exitCode = 1;
  }
}
