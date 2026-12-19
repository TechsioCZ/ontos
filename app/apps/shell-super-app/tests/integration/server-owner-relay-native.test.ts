/**
 * Packaged-owner relay: the Shell, Party Registry, Catalog, Customer Context, Market Catalog and Price Group Catalog
 * run from their built `.output`, as on the app host. To run it locally:
 *
 * 1. Build the six units from a clean source tree whose Git HEAD is `ULTRAMODERN_SOURCE_REVISION`, or from a non-Git
 *    export (`git archive <sha> app`, then `pnpm install --frozen-lockfile --offline` and remove any `.git` the
 *    install created) with `ULTRAMODERN_SOURCE_REVISION=<sha>`; otherwise the build stops at "sourceRevision workspace
 *    cannot produce a promotable envelope". The public addresses do not matter: `MODERN_PUBLIC_SITE_URL=http://localhost:8080`
 *    and `scripts/zerops/build-app.sh` with placeholder origins both pass.
 * 2. Run it against a database migrated to this tree's level (a private `ontos_test_party_gateway_<32 hex>` database,
 *    migrated with `pnpm db:migrate`, when this branch adds a migration the shared `ontos_ci` lacks: on an older
 *    database the Shell's authority reads fail with "Failed query").
 * 3. Run it alone, with the shared SpiceDB below about 6 GiB: the three flows that issue a personal-key gateway context
 *    through the Shell (Catalog to Party Manufacturer, Customer Context Guest attribution and Retail Ensure) fail with
 *    "Actual public personal-key gateway issuance failed" when the Shell's issuance is refused; the
 *    "personal-key gateway issuance failure" log line before it names the Shell's declared code and status.
 */
import {
  makeDatabaseIdentityEnrollmentLive,
  ActiveApplicationCompositionSnapshotSchema,
  ActiveApplicationCompositionConfigLive,
  GatewayScopeGrantRegistrarLive,
  ApplicationCompositionAuthorityError,
  CoreSearchResourceRefSchema,
  toLegalEntityAccessObjectId,
  toModuleAccessObjectId,
  closeApplicationCompositionDurableAdmission,
  drainApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
  validateActiveApplicationCompositionSnapshot,
  loadDatabaseConfig,
  loadDatabaseConnectionPair,
  makePrincipalResolver,
  PrincipalResolver,
  SHELL_GATEWAY_ISSUER_IDENTITY,
  ONTOS_MODULE_CONTRACT_PATH,
  ONTOS_SHELL_RUNTIME_CONTRACT_PATH,
  OntosModuleDeploymentContractSchema,
  OntosShellRuntimeContractSchema,
} from '@app/core-runtime';
import { CoreDatabase } from '@app/core-runtime/db/client';
import { SHARED_RUNTIME_IDENTITY } from '@app/core-runtime/db/database-identity-manifest';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
import { shellTestAuthentication } from '../support/shell-authentication.ts';
import {
  GatewayContextV2ClaimsSchema,
  GatewayContextV3ClaimsSchema,
  GatewayTrustedPrincipalContextSchema,
} from '@app/shared-contracts';
import type { GatewayDelegatedContextRequest } from '@app/shared-contracts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  executeAttributeGuestRetailCustomerWithAuthorization,
  executeBindRetailPortalProfileWithAuthorization,
  executeAddSavedAddressWithAuthorization,
  executeUpdateSavedAddressWithAuthorization,
  executeEnsureRetailCustomerProfileWithAuthorization,
  executeMarketBootstrapResolutionWithAuthorization,
  executeAssignCustomerPriceGroupWithAuthorization,
} from '@app/commerce-customer-context/api/client';
import { executeMarketSubjectRestrictionsCurrentWithAuthorization } from '@app/customer-market-retirement-contracts/market-subject-restrictions-current/client';
import {
  issueApiKeyGatewayContext,
  issueDelegatedGatewayContext,
} from '@app/shared-contracts/server/gateway-context-api-key';
import { executeCustomerPriceGroupResolutionWithAuthorization } from '@app/commerce-customer-context/api/customer-price-group-resolution/client';
import { migratePriceGroupCatalogNativeBaseline } from '@app/price-group-catalog/testing/server-owner-native';
import { PriceGroupRefSchema } from '@app/price-group-catalog/resources/price-group';
import { executeCreatePriceGroupWithAuthorization } from '@app/price-group-catalog/api/client';
import { executePriceGroupDefinitionWithAuthorization } from '@app/price-group-catalog-contracts/price-group-definition/client';
import { executeValidatePriceGroupCompatibilityWithAuthorization } from '@app/price-group-catalog-contracts/validate-price-group-compatibility/client';
import { SignJWT, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import {
  createPartyWithAuthorization,
  addContactPointWithAuthorization,
  executePartyContactPointDetailWithAuthorization,
  executePartyDetailWithAuthorization,
  PartyContactPointDetailAuthenticationProblemSchema,
} from '@app/party-registry/api/client';
import { PLATFORM_TENANT } from '@app/core-runtime/auth/module-credentials';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import {
  grantTestTenantOwnerAccess,
  liveFixtureSpiceDb,
  openLiveFixtureSpiceDbRpc,
} from '@app/core-runtime/testing/tenant-access';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { AccessCatalogModulesSchema, buildAccessCatalogRelease } from '@app/core-runtime/access/catalog';
import { makeAccessChangesDrizzleStore } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import {
  deleteTestCoreOutbox,
  makeLiveOperationFixture,
  publishTestApplicationCompositionAuthority,
  testCoreDatabase,
} from '@app/core-runtime/testing/owner-evidence';
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { NodeCrypto, NodeHttpClient, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { v1 } from '@authzed/authzed-node';
import {
  Brand,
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
  Option,
  Path,
  Predicate,
  Redacted,
  Schema,
} from 'effect';
import { Digest, SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { Cookies, HttpBody, HttpClient } from 'effect/http';
import type { HttpClientResponse } from 'effect/http';
import type { ChildProcessHandle } from 'effect/process/ChildProcessSpawner';
import { expect, it } from 'effect-rstest';

import { eq, inArray } from 'drizzle-orm';

import {
  deriveActiveApplicationCompositionSnapshot,
  encodeActiveApplicationCompositionSnapshot,
} from '../../../../scripts/active-application-composition.mts';
import { startNativeHttpServer } from '../support/native-http-server.ts';
import { makeTestTenantRoleAccess } from '../../../../packages/core-runtime/src/testing/tenant-access-roles.ts';
import type { TestTenantRole } from '../../../../packages/core-runtime/src/testing/tenant-access-roles.ts';
import { requireExecutedAction } from '../support/executed-action.ts';
import type { ActionProposalAccepted } from '@app/core-runtime/http/action-proposal';

import { GatewayIssuer, makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { parseGatewayIssuerConfig } from '../../api/auth/gateway-issuer-config.ts';
import {
  ShellInstalledModuleCatalog,
  ShellInstalledModuleCatalogLive,
} from '../../api/modules/installed-module-catalog.ts';
import { AuthConfig, parseAuthConfig } from '../../api/auth/config.ts';
import { AuthDatabase, makeAuthDatabase } from '../../api/auth/db/client.ts';
import { account, user } from '../../api/auth/db/schema.ts';
import { principals } from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeApiKeyService } from '../../api/auth/api-key-service.ts';

import {
  ApiKeyIssueResponseSchema,
  AuthenticatedSessionSchema,
  CurrentSessionSchema,
  PrincipalIdSchema,
  TenantIdSchema,
  SignInResponseSchema,
} from '../../shared/browser-api.ts';
import {
  allocateLoopbackPort,
  PackagedOwnerStartupError,
  startPackagedApplication,
  runRegisteredPostalFactoryProbe,
  issueFixtureStorefrontGatewayAuthorization,
  provisionSourceModuleCredential,
} from '../support/server-owner-relay-native-fixture.ts';

class RelayOwnerRefusal extends Schema.TaggedError<RelayOwnerRefusal>()('RelayOwnerRefusal', {
  message: Schema.String,
}) {}
/** The fields a refused owner answer names: its problem tag, HTTP status and domain code. */
const OwnerProblemFieldsSchema = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
});
/** A refused owner answer as a real Error, so a failing case names the owner's problem and the reporter keeps its totals. */
const reportableOwnerFailure = <Failure>(failure: Failure): Failure | RelayOwnerRefusal => {
  const fields = Schema.decodeUnknownOption(OwnerProblemFieldsSchema)(failure);
  return Predicate.isError(failure) || Option.isNone(fields)
    ? failure
    : new RelayOwnerRefusal({
        message: `owner-refused:${fields.value._tag ?? 'unknown'}:status-${String(fields.value.status ?? 'none')}:code-${fields.value.code ?? 'none'}`,
      });
};
const PARTY_MODULE_KEY = 'party.registry';
const contactPointAddCapability = 'party.registry.contact-point.add';
const partyReadCapability = 'party.registry.party.read';
const subjectRestrictionsReadCapabilities = ['commerce.customer-context.market-subject-restrictions.read'] as const;
const priceGroupReadCapabilities = [
  'pricing.price-group-catalog.price-group.read.definition',
  'pricing.price-group-catalog.price-group.read.compatibility',
] as const;
type PartySubjectKey = Extract<
  NonNullable<Parameters<typeof createPartyWithAuthorization>[0]['candidate']['subjectEvidence']>[number],
  { readonly kind: 'ACTOR_ATTESTATION' }
>['subjectKey'];
const nativeManufacturerSubjectKey = Brand.nominal<PartySubjectKey>()('manufacturer-subject');

// Catalog's emitted public product-detail contract declares this shared Problem Details schema.
const CatalogProductAuthenticationProblemSchema = makeProblemDetailsSchema('ProductDetailAuthenticationProblem', 401);
const CatalogManufacturerForbiddenProblemSchema = makeProblemDetailsSchema(
  'SetProductManufacturerActionForbiddenProblem',
  403,
  { code: Schema.Literal('manufacturer_target_forbidden') },
);

const authorizationCatalogUrl = new URL('../../../../topology/authorization-catalog.json', import.meta.url);

/**
 * Core compiles every role from the latest published release, and the first bootstrap of a fresh shared
 * database publishes only its own tenant's installed modules, so a release can lack Party or Catalog entirely.
 * The suite publishes the checked-in catalog of every module (a no-op once that release exists) and runs only
 * when it is the published release.
 */
const publishNativeCatalogRelease = Effect.fn('ServerOwnerRelayNative.publishCatalogRelease')(
  function* publishNativeCatalogRelease(database: NativeCoreDatabase) {
    const [filesystem, path] = yield* Effect.all([FileSystem.FileSystem, Path.Path], { concurrency: 2 });
    const { modules } = yield* path.fromFileUrl(authorizationCatalogUrl).pipe(
      Effect.flatMap((catalogPath) => filesystem.readFileString(catalogPath)),
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ modules: AccessCatalogModulesSchema }))),
      ),
    );
    const release = yield* Effect.fromResult(
      buildAccessCatalogRelease({
        installedModuleKeys: modules.map(({ moduleId }) => moduleId),
        modules,
        publishedAt: DateTime.toDateUtc(yield* DateTime.now),
      }),
    );
    const store = makeAccessChangesDrizzleStore({ enrollment: SHELL_DATABASE_IDENTITY_ENROLLMENT, executor: database });
    yield* store.publishCatalog({ snapshot: release });
    const published = yield* store.loadPublishedCatalog();
    if (Option.isNone(published) || published.value.id !== release.id) {
      return yield* new PackagedOwnerStartupError({
        reason: 'A release other than the checked-in authorization catalog is published',
      });
    }
    return release.id;
  },
);

const makePackagedShellUserFixture = Effect.fn('ServerOwnerRelayNative.makePackagedShellUserFixture')(
  function* makePackagedShellUserFixture(
    compositionUrl?: string,
    additionalActionKeys: readonly string[] = [],
    gatewayMaterial?: { readonly privateJwk: Redacted.Redacted; readonly publicJwks: string },
    moduleKeys: readonly string[] = ['party.registry', 'commerce.catalog'],
    withheldCapabilityKeys: readonly string[] = [],
  ) {
    const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
    const issuerConfiguration = yield* loadDatabaseConfig({
      envPath: '/dev/null',
      identity: SHELL_GATEWAY_ISSUER_IDENTITY,
    });
    const issuerClient = yield* PgClient.make({ url: Redacted.make(issuerConfiguration.connectionString) });
    const issuerRoles = yield* issuerClient`select current_user::text as role`;
    expect(issuerRoles).toEqual([{ role: 'shell_gateway_issuer' }]);
    yield* Effect.logInfo('Dedicated Shell issuer fixture connection verified', {
      role: issuerConfiguration.expectedRole,
    });
    const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) });
    const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
    const core = yield* Effect.acquireRelease(
      makeLiveOperationFixture({
        actionExecutor: 'manager-only',
        actionKeys: [
          'core.identity.create-non-human-principal',
          'core.identity.bind-managed-api-key',
          ...additionalActionKeys,
        ],
        adminConnectionString: Redacted.make(connections.admin.connectionString),
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        // Seed-only configuration; no authority is published and core.layer is never provided.
        compositionRevision: 'a'.repeat(64),
        moduleKeys,
        runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
      }),
      (fixture) => fixture.close().pipe(Effect.orDie),
    );
    // The Shell offers only a company the v2 gate lets the manager select, and only the Tenant owner
    // administers identities. When a suite flips some capabilities itself, the owner's full role is
    // replaced by a role of every other capability of the catalog.
    const accessTarget = {
      adminConnectionString: Redacted.make(connections.admin.connectionString),
      legalEntityIds: [core.legalEntityId] as const,
      spiceDb: yield* liveFixtureSpiceDb(core.permissionEnvironment),
      writerConnectionString: Redacted.make(connections.runtime.connectionString),
    };
    yield* publishNativeCatalogRelease(database);
    yield* grantTestTenantOwnerAccess({ ...accessTarget, owner: core.manager });
    if (withheldCapabilityKeys.length > 0) {
      const roles = yield* makeTestTenantRoleAccess({
        ...accessTarget,
        principalId: core.manager.principalId,
        tenantId: core.tenantId,
      });
      yield* roles.endHeldRoles();
      yield* (yield* roles.roleWithout(withheldCapabilityKeys)).grant();
    }
    const crypto = yield* SecureRandom.SecureRandom;
    const secret = Redacted.make(yield* crypto.uuidV4());
    const password = Redacted.make(yield* crypto.uuidV4());
    const port = yield* allocateLoopbackPort();
    const origin = `http://localhost:${port}`;
    const configuration = yield* parseAuthConfig({
      BETTER_AUTH_SECRET: Redacted.value(secret),
      BETTER_AUTH_URL: origin,
      DATABASE_URL: connections.runtime.connectionString,
      NODE_ENV: 'production',
    });
    const persistence = yield* makeAuthDatabase({ ...configuration, expectedRole: SHARED_RUNTIME_IDENTITY.role });
    const resolver = makePrincipalResolver(
      { executor: database },
      { authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID },
    );
    const authentication = yield* shellTestAuthentication({ allowFixtureSignUp: true }).pipe(
      Effect.provideService(AuthConfig, configuration),
      Effect.provideService(AuthDatabase, persistence),
      Effect.provideService(CoreDatabase, { executor: database }),
      Effect.provideService(PrincipalResolver, resolver),
    );
    const email = `packaged-${core.manager.authBindingId}@example.test`;
    const generatedId = yield* Effect.acquireRelease(
      authentication.createFixtureUser(email, 'Native packaged manager', password),
      (id) =>
        persistence.executor
          .delete(user)
          .where(inArray(user.id, [id, core.manager.authBindingId]))
          .pipe(Effect.orDie),
    );
    yield* persistence.executor.transaction(
      Effect.fn('ServerOwnerRelayNative.alignAuthSubject')(function* alignAuthSubject(transaction) {
        const [generated] = yield* transaction.select().from(user).where(eq(user.id, generatedId));
        if (generated === undefined) {
          return yield* new PackagedOwnerStartupError({ reason: 'Actual fixture Auth user was not persisted' });
        }
        yield* transaction
          .update(user)
          .set({ email: `relocated-${generatedId}@example.test` })
          .where(eq(user.id, generatedId));
        yield* transaction.insert(user).values({ ...generated, email, id: core.manager.authBindingId });
        yield* transaction
          .update(account)
          .set({ accountId: core.manager.authBindingId, userId: core.manager.authBindingId })
          .where(eq(account.userId, generatedId));
        yield* transaction.delete(user).where(eq(user.id, generatedId));
        return yield* Effect.void;
      }),
    );
    const spice = yield* Config.all({
      caCertificate: Config.String('SPICEDB_CA_CERT'),
      endpoint: Config.String('SPICEDB_ENDPOINT'),
      preSharedKey: Config.Redacted('SPICEDB_PRESHARED_KEY'),
    });
    const applicationInput = {
      appId: 'shell-super-app',
      authentication: {
        baseUrl: origin,
        connectionString: Redacted.make(connections.runtime.connectionString),
        issuerConnectionString: Redacted.make(issuerConfiguration.connectionString),
        port,
        secret,
        spice,
      },
      relativeDirectory: '.',
    } satisfies Parameters<typeof startPackagedApplication>[0];
    if (compositionUrl !== undefined) {
      Object.assign(applicationInput, { compositionUrl });
    }
    if (gatewayMaterial !== undefined) {
      Object.assign(applicationInput, {
        gateway: { issuer: origin, privateJwk: gatewayMaterial.privateJwk, publicJwks: gatewayMaterial.publicJwks },
      });
    }
    const application = yield* startPackagedApplication(applicationInput);
    return {
      access: accessTarget,
      application,
      authentication: applicationInput.authentication,
      configuration,
      core,
      email,
      origin,
      password,
      persistence,
      resolver,
    };
  },
);

/** The per-call deadline the live fixture gives its own SpiceDB calls. */
const NATIVE_SPICEDB_TIMEOUT_MS = 30_000;

/** SpiceDB through the production client: every call has a deadline, a refused read is retried, a write is sent once. */
const openNativeSpiceClient = Effect.fn('ServerOwnerRelayNative.openSpiceClient')(function* openNativeSpiceClient() {
  const environment = yield* Config.all({
    SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
    SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
    SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
  });
  return yield* openLiveFixtureSpiceDbRpc(yield* liveFixtureSpiceDb(environment), NATIVE_SPICEDB_TIMEOUT_MS);
});

const grantNativeIdentityAdministration = Effect.fn('ServerOwnerRelayNative.grantIdentityAdministration')(
  function* grantNativeIdentityAdministration(core: Effect.Success<ReturnType<typeof makeLiveOperationFixture>>) {
    const spice = yield* openNativeSpiceClient();
    const relationship = v1.Relationship.create({
      relation: 'identity_admin',
      resource: { objectId: core.tenantId, objectType: 'tenant' },
      subject: { object: { objectId: core.manager.principalId, objectType: 'principal' } },
    });
    const write = (operation: v1.RelationshipUpdate_Operation) =>
      spice
        .writeRelationships(
          v1.WriteRelationshipsRequest.create({
            updates: [v1.RelationshipUpdate.create({ operation, relationship })],
          }),
        )
        .pipe(
          Effect.mapError(
            () => new PackagedOwnerStartupError({ reason: 'Native identity administration permission write failed' }),
          ),
        );
    yield* Effect.acquireRelease(write(v1.RelationshipUpdate_Operation.TOUCH), () =>
      write(v1.RelationshipUpdate_Operation.DELETE).pipe(Effect.orDie),
    );
    const permission = yield* spice
      .checkPermission(
        v1.CheckPermissionRequest.create({
          consistency: v1.Consistency.create({
            requirement: { fullyConsistent: true, oneofKind: 'fullyConsistent' },
          }),
          permission: 'manage_identity',
          resource: { objectId: core.tenantId, objectType: 'tenant' },
          subject: { object: { objectId: core.manager.principalId, objectType: 'principal' } },
        }),
      )
      .pipe(
        Effect.mapError(
          () =>
            new PackagedOwnerStartupError({ reason: 'Native identity administration fully-consistent check failed' }),
        ),
      );
    expect(permission.permissionship).toBe(v1.CheckPermissionResponse_Permissionship.HAS_PERMISSION);
  },
);

const setNativeTenantRole = Effect.fn('ServerOwnerRelayNative.setTenantRole')(function* setNativeTenantRole(
  input: {
    readonly principalId: string;
    readonly relation: string;
    readonly tenantId: string;
  },
  enabled: boolean,
) {
  const client = yield* openNativeSpiceClient();
  yield* client
    .writeRelationships(
      v1.WriteRelationshipsRequest.create({
        updates: [
          v1.RelationshipUpdate.create({
            operation: enabled ? v1.RelationshipUpdate_Operation.TOUCH : v1.RelationshipUpdate_Operation.DELETE,
            relationship: v1.Relationship.create({
              relation: input.relation,
              resource: { objectId: input.tenantId, objectType: 'tenant' },
              subject: { object: { objectId: input.principalId, objectType: 'principal' } },
            }),
          }),
        ],
      }),
    )
    .pipe(Effect.mapError(() => new PackagedOwnerStartupError({ reason: 'Native fixture tenant role update failed' })));
});

const checkNativeTenantPermission = Effect.fn('ServerOwnerRelayNative.checkTenantPermission')(
  function* checkNativeTenantPermission(input: {
    readonly permission: string;
    readonly principalId: string;
    readonly tenantId: string;
  }) {
    const client = yield* openNativeSpiceClient();
    const result = yield* client
      .checkPermission(
        v1.CheckPermissionRequest.create({
          consistency: v1.Consistency.create({
            requirement: { fullyConsistent: true, oneofKind: 'fullyConsistent' },
          }),
          permission: input.permission,
          resource: { objectId: input.tenantId, objectType: 'tenant' },
          subject: { object: { objectId: input.principalId, objectType: 'principal' } },
        }),
      )
      .pipe(
        Effect.mapError(
          () => new PackagedOwnerStartupError({ reason: 'Native fixture fully-consistent permission check failed' }),
        ),
      );
    return result.permissionship === v1.CheckPermissionResponse_Permissionship.HAS_PERMISSION;
  },
);

const grantNativeCatalogModuleAccess = Effect.fn('ServerOwnerRelayNative.grantCatalogModuleAccess')(
  function* grantNativeCatalogModuleAccess(
    core: Effect.Success<ReturnType<typeof makeLiveOperationFixture>>,
    moduleKey = 'commerce.catalog',
  ) {
    const client = yield* openNativeSpiceClient();
    const moduleId = toModuleAccessObjectId(core.tenantId, core.legalEntityId, moduleKey);
    const entityId = toLegalEntityAccessObjectId(core.tenantId, core.legalEntityId);
    if (moduleId === undefined || entityId === undefined) {
      return yield* new PackagedOwnerStartupError({ reason: 'Actual Catalog module authorization scope invalid' });
    }
    const relationships = [
      v1.Relationship.create({
        relation: 'legal_entity',
        resource: { objectId: moduleId, objectType: 'module_access' },
        subject: { object: { objectId: entityId, objectType: 'legal_entity' } },
      }),
      v1.Relationship.create({
        relation: 'accessor',
        resource: { objectId: moduleId, objectType: 'module_access' },
        subject: { object: { objectId: core.manager.principalId, objectType: 'principal' } },
      }),
    ];
    const write = (operation: v1.RelationshipUpdate_Operation) =>
      client
        .writeRelationships(
          v1.WriteRelationshipsRequest.create({
            updates: relationships.map((relationship) => v1.RelationshipUpdate.create({ operation, relationship })),
          }),
        )
        .pipe(
          Effect.mapError(
            () => new PackagedOwnerStartupError({ reason: 'Actual Catalog module permission fixture write failed' }),
          ),
        );
    yield* Effect.acquireRelease(write(v1.RelationshipUpdate_Operation.TOUCH), () =>
      write(v1.RelationshipUpdate_Operation.DELETE).pipe(Effect.orDie),
    );
    return yield* Effect.void;
  },
);

const issueNativeApiKeyGatewayAuthorization = Effect.fn('ServerOwnerRelayNative.issueApiKeyGatewayAuthorization')(
  function* issueNativeApiKeyGatewayAuthorization(input: {
    readonly apiKey: Redacted.Redacted;
    readonly audience:
      | 'catalog'
      | 'party-registry'
      | 'commerce-customer-context'
      | 'price-group-catalog'
      | 'commerce-market-catalog';
    readonly authBindingId: string;
    readonly authContextRef: Redacted.Redacted;
    readonly buildMarker: string;
    readonly legalEntityId?: string;
    readonly origin: string;
    readonly principalId: string;
    readonly publicKey: Awaited<ReturnType<typeof generateKeyPair>>['publicKey'];
    readonly revision: string;
  }) {
    const crypto = yield* SecureRandom.SecureRandom;
    const payload: Parameters<typeof issueApiKeyGatewayContext>[0] = {
      audience: input.audience,
      compositionRevision: input.revision,
    };
    if (input.legalEntityId !== undefined) {
      Object.assign(payload, { legalEntityId: input.legalEntityId });
    }
    const issued = yield* issueApiKeyGatewayContext(payload, {
      apiKey: input.apiKey,
      baseUrl: `${input.origin}/shell-super-app-api`,
      requestCorrelation: yield* crypto.uuidV4(),
    }).pipe(
      Effect.tapError((error) =>
        Schema.is(Schema.Struct({ code: Schema.String, status: Schema.Number }))(error)
          ? Effect.logInfo('Declared public personal-key gateway issuance failure', {
              code: error.code,
              status: error.status,
            })
          : Effect.logInfo('Public personal-key gateway issuance failure', { declaredProblem: false }),
      ),
      Effect.mapError(
        () => new PackagedOwnerStartupError({ reason: 'Actual public personal-key gateway issuance failed' }),
      ),
    );
    yield* Effect.logInfo('Real native API-key gateway issued', { audience: input.audience });
    const token = Redacted.make(issued.token);
    const verified = yield* Effect.tryPromise({
      catch: () => new PackagedOwnerStartupError({ reason: 'Actual issued gateway signature verification failed' }),
      try: () => jwtVerify(Redacted.value(token), input.publicKey, { audience: input.audience, issuer: input.origin }),
    });
    const claims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema)(verified.payload).pipe(
      Effect.mapError(
        () => new PackagedOwnerStartupError({ reason: 'Actual gateway claims failed the public v2 contract' }),
      ),
    );
    expect(claims.sub).toBe(input.principalId);
    expect(claims.principal.authBindingId).toBe(input.authBindingId);
    expect(claims.principal.authMethod).toBe('api_key');
    expect(claims.principal.legalEntityId).toBe(input.legalEntityId);
    expect(claims.principal.authContextRef).toBe(Redacted.value(input.authContextRef));
    expect(claims.compositionRevision).toBe(input.revision);
    expect(claims.targetBuildMarker).toBe(input.buildMarker);
    expect(issued.compositionRevision).toBe(input.revision);
    return {
      apiUrl: new URL(issued.apiBaseUrl, input.origin),
      authorization: Redacted.make(`Bearer ${Redacted.value(token)}`),
      compositionRevision: issued.compositionRevision,
      expiresAt: claims.exp,
      sourceAssertion: token,
      sourceJti: claims.jti,
      trustedStorefrontAbsent: claims.principal.trustedStorefrontId === undefined,
    };
  },
);

const OutsideRelayProblemSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  status: Schema.Number,
  title: Schema.String,
  type: Schema.String,
});
type OutsideRelayFailure =
  | Effect.Error<ReturnType<typeof issueDelegatedGatewayContext>>
  | Effect.Error<ReturnType<typeof executePartyDetailWithAuthorization>>;
const observeOutsideRelayFailure = (
  error: OutsideRelayFailure,
  stage: 'issuer' | 'provider' | 'provider-with-explicit-real-le',
) =>
  Schema.is(OutsideRelayProblemSchema)(error)
    ? Effect.logInfo('Diagnostic outside-Action public failure', {
        code: error.code,
        stage,
        status: error.status,
        title: error.title,
        type: error.type,
      })
    : Effect.logInfo('Diagnostic outside-Action unproven response', { declaredProblem: false, stage });

interface ExplicitPartyScopeDiagnostic {
  readonly apiKey: Redacted.Redacted;
  readonly authBindingId: string;
  readonly authContextRef: Redacted.Redacted;
  readonly buildMarker: string;
  readonly database: NativeCoreDatabase;
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly publicKey: Awaited<ReturnType<typeof generateKeyPair>>['publicKey'];
}
const diagnoseExplicitPartyLegalEntity = Effect.fn('ServerOwnerRelayNative.diagnoseExplicitPartyLegalEntity')(
  function* diagnoseExplicitPartyLegalEntity(input: {
    readonly actor: ExplicitPartyScopeDiagnostic;
    readonly partyRef: Parameters<typeof executePartyDetailWithAuthorization>[0]['partyRef'];
    readonly requestCorrelation: string;
    readonly revision: string;
    readonly shellOrigin: string;
  }) {
    const { actor } = input;
    const before = yield* actor.database.query.dataAccessEvents.findMany({
      where: { servingModuleKey: PARTY_MODULE_KEY, tenantId: input.partyRef.tenantId },
    });
    const existingIds = new Set(before.map((row) => row.dataAccessEventId));
    // Existing public P-key producer validates this real LE; original Catalog proof and relay scope stay tenant-only.
    const authorization = yield* issueNativeApiKeyGatewayAuthorization({
      apiKey: actor.apiKey,
      audience: 'party-registry',
      authBindingId: actor.authBindingId,
      authContextRef: actor.authContextRef,
      buildMarker: actor.buildMarker,
      legalEntityId: actor.legalEntityId,
      origin: input.shellOrigin,
      principalId: actor.principalId,
      publicKey: actor.publicKey,
      revision: input.revision,
    });
    yield* executePartyDetailWithAuthorization(
      { partyRef: input.partyRef },
      Redacted.value(authorization.authorization),
      input.requestCorrelation,
      { baseUrl: authorization.apiUrl, compositionRevision: authorization.compositionRevision },
    ).pipe(
      Effect.matchEffect({
        onFailure: (error) => observeOutsideRelayFailure(error, 'provider-with-explicit-real-le'),
        onSuccess: (detail) =>
          Effect.gen(function* recordExplicitScopeDiagnostic() {
            expect(detail.party.partyRef).toEqual(input.partyRef);
            const after = yield* actor.database.query.dataAccessEvents.findMany({
              where: { servingModuleKey: PARTY_MODULE_KEY, tenantId: input.partyRef.tenantId },
            });
            const matchingAudit = after.some(
              (row) =>
                !existingIds.has(row.dataAccessEventId) &&
                row.outcomeCode === 'read_allowed' &&
                row.outcome === 'allowed' &&
                row.principalId === actor.principalId &&
                row.authBindingId === actor.authBindingId &&
                row.authContextRef === Redacted.value(actor.authContextRef) &&
                row.authMethod === 'api_key',
            );
            yield* Effect.logInfo('Diagnostic explicit real Party LE result', {
              acceptanceEvidence: false,
              actorAndPersonalReferencePreservedInAudit: matchingAudit,
              exactIssuerDestinationUsed: true,
              originalCatalogScopeUnchanged: true,
              providerSucceeded: true,
              signedLegalEntityMatchesFixture: true,
            });
          }),
      }),
    );
  },
);

const DelegatedProblemSchema = Schema.Struct({ reason: Schema.optionalKey(Schema.String), status: Schema.Number });
const DELEGATED_REFUSAL_LOG = 'gateway delegation refused';

/** A delegated request as a caller sends it on the wire; any string fits its audience, so an oversized one too. */
type DelegatedRequestBody = GatewayDelegatedContextRequest;

/** One raw POST to the Shell's delegated endpoint, with or without a key; the refusal code, if the body names one. */
const postDelegated = Effect.fn('ServerOwnerRelayNative.postDelegated')(function* postDelegated(
  origin: string,
  body: DelegatedRequestBody,
  apiKey: Redacted.Redacted | null,
) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.post(`${origin}/shell-super-app-api/auth/delegated/gateway-context`, {
    body: yield* HttpBody.json(body),
    headers: apiKey === null ? {} : { 'x-api-key': Redacted.value(apiKey) },
  });
  const raw = yield* response.json;
  const reason = Option.flatMap(Schema.decodeUnknownOption(DelegatedProblemSchema)(raw), (problem) =>
    Option.fromUndefinedOr(problem.reason),
  );
  return { hasReason: Predicate.hasProperty(raw, 'reason'), reason, status: response.status };
});

/**
 * The Shell's refusal warnings written after `from`, each with its annotations: the logger writes the message line and
 * then one line per annotation up to a closing brace. The response is sent after its warning is written.
 */
const refusalWarningsSince = (lines: readonly Redacted.Redacted[], from: number): readonly string[] => {
  const written = lines.slice(from).map((line) => Redacted.value(line));
  return written.flatMap((line, index) => {
    if (!line.includes(DELEGATED_REFUSAL_LOG)) {
      return [];
    }
    const rest = written.slice(index + 1);
    const end = rest.findIndex((next) => next.trim() === '}');
    return [[line, ...(end === -1 ? rest : rest.slice(0, end + 1))].join('\n')];
  });
};

/**
 * The delegated endpoint's refusals over HTTP, while no key binds for the release the Shell serves: what a caller with
 * no key gets, that an unauthenticated body cannot put its own tenant into the Shell's warning, that an oversized
 * audience is refused, and that a key that binds nothing is refused as unbound with that reason in the problem body.
 */
const assertDelegatedRefusalsBeforeBinding = Effect.fn('ServerOwnerRelayNative.assertDelegatedRefusalsBeforeBinding')(
  function* assertDelegatedRefusalsBeforeBinding(input: {
    readonly composition: Parameters<typeof provisionSourceModuleCredential>[0]['composition'];
    readonly database: NativeCoreDatabase;
    readonly fixture: NativeShellUserFixture;
  }) {
    const crypto = yield* SecureRandom.SecureRandom;
    const { origin } = input.fixture;
    const lines = input.fixture.application.diagnostics;
    const chosenTenant = yield* crypto.uuidV4();
    const request: DelegatedRequestBody = {
      audience: 'party-registry',
      compositionRevision: input.composition.composition.revision,
      exchangeId: yield* crypto.uuidV4(),
      legalEntityScope: 'subject',
      subject: { _tag: 'Originator', actionInvocationId: yield* crypto.uuidV4(), tenantId: chosenTenant },
    };

    // No key: 401, and no refusal code that could depend on the body.
    const keyless = yield* postDelegated(origin, request, null);
    expect(keyless.status).toBe(401);
    expect(keyless.hasReason).toBe(false);

    // No key, a release that is not the current one, a tenant of the caller's choosing: 409 `release_changed`, and the
    // warning names neither a calling module nor that tenant.
    const beforeStale = lines.length;
    const stale = yield* postDelegated(origin, { ...request, compositionRevision: '0'.repeat(64) }, null);
    expect(stale.status).toBe(409);
    expect(stale.reason).toEqual(Option.some('release_changed'));
    const [warning = ''] = refusalWarningsSince(lines, beforeStale);
    expect(warning).toContain('release_changed');
    expect(warning).not.toContain(chosenTenant);
    expect(warning).toMatch(/subjectTenant\W+unknown/u);
    expect(warning).toMatch(/callerAppId\W+unknown/u);

    // An audience longer than any app id is refused before anything else runs.
    const beforeLong = lines.length;
    const long = yield* postDelegated(origin, { ...request, audience: 'a'.repeat(201) }, null);
    expect(long.status).toBe(400);
    expect(refusalWarningsSince(lines, beforeLong)).toEqual([]);

    // A platform module key attested for another release: it verifies, but no key binds under the installed release,
    // so the Shell registers no namespace audience and refuses the key as unbound (403), naming that reason.
    const stray = yield* provisionSourceModuleCredential({
      appId: 'party-registry',
      composition: {
        composition: { ...input.composition.composition, revision: 'f'.repeat(64) },
      },
      configuration: input.fixture.configuration,
      database: input.database,
      persistence: input.fixture.persistence,
    });
    const unbound = yield* postDelegated(
      origin,
      { ...request, subject: { _tag: 'Assertion', sourceAssertion: 'not-a-jwt' } },
      stray.secret,
    );
    expect(unbound.status).toBe(403);
    expect(unbound.reason).toEqual(Option.some('module_credential_unbound'));
  },
);

/**
 * The Shell endpoint the people administration calls to disable or archive a principal: an identity administrator may
 * archive an ordinary service principal, but never the platform's internal workload principal, which stays active.
 * The archive publishes a principal-lifecycle Outbox message no worker of this suite matches; it is released here, as
 * every disposable fixture releases its queue, or each later composition publication would refuse outstanding work.
 */
const assertPlatformPrincipalStatusRefused = Effect.fn('ServerOwnerRelayNative.assertPlatformPrincipalStatusRefused')(
  function* assertPlatformPrincipalStatusRefused(input: {
    readonly admin: PgClient.PgClient;
    readonly apiPrefix: string;
    readonly cookie: Redacted.Redacted;
    readonly database: NativeCoreDatabase;
    readonly fixture: NativeShellUserFixture;
  }) {
    const crypto = yield* SecureRandom.SecureRandom;
    const client = yield* HttpClient.HttpClient;
    const { tenantId } = input.fixture.core;
    const [workloadPrincipal, ordinaryPrincipal] = [yield* crypto.uuidV4(), yield* crypto.uuidV4()];
    yield* input.database.insert(principals).values([
      {
        displayName: 'CRM · zakládání klientů · Firma',
        kind: 'service',
        platformRole: 'internal_workload',
        principalId: workloadPrincipal,
        status: 'active',
        tenantId,
      },
      {
        displayName: 'Ordinary integration',
        kind: 'service',
        principalId: ordinaryPrincipal,
        status: 'active',
        tenantId,
      },
    ]);
    const archive = Effect.fn('ServerOwnerRelayNative.archivePrincipal')(function* archivePrincipal(
      principalId: string,
    ) {
      const response = yield* client.post(`${input.fixture.origin}${input.apiPrefix}/auth/identity/principal-status`, {
        body: yield* HttpBody.json({ expectedStatus: 'active', newStatus: 'archived', principalId, reason: 'Retire' }),
        headers: {
          cookie: Redacted.value(input.cookie),
          'idempotency-key': yield* crypto.uuidV4(),
          origin: input.fixture.origin,
        },
      });
      const [row] = yield* input.database
        .select({ status: principals.status })
        .from(principals)
        .where(eq(principals.principalId, principalId));
      return { status: response.status, stored: row?.status };
    });
    // The administrator's right holds: an ordinary service principal is archived.
    expect(yield* archive(ordinaryPrincipal)).toEqual({ status: 200, stored: 'archived' });
    // The platform's own principal is refused and stays active.
    const refused = yield* archive(workloadPrincipal);
    expect(refused.status).not.toBe(200);
    expect(refused.stored).toBe('active');
    yield* deleteTestCoreOutbox(input.admin, tenantId);
    expect(yield* input.database.query.outboxMessages.findMany({ where: { tenantId } })).toHaveLength(0);
  },
);

const assertNativeRelayHttpRejected = Effect.fn('ServerOwnerRelayNative.assertNativeRelayHttpRejected')(
  function* assertNativeRelayHttpRejected(input: {
    readonly apiKey: Redacted.Redacted;
    readonly category: string;
    readonly database: NativeCoreDatabase;
    readonly expectedStatus: 401 | 403;
    readonly fixture: Effect.Success<ReturnType<typeof makePackagedShellUserFixture>>;
    readonly request: Parameters<typeof issueDelegatedGatewayContext>[0];
    readonly requestCorrelation: string;
  }) {
    const beforeLedger = yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findMany();
    const before = yield* input.fixture.core.evidence(input.database);
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.post(`${input.fixture.origin}/shell-super-app-api/auth/delegated/gateway-context`, {
      body: yield* HttpBody.json(input.request),
      headers: { 'x-api-key': Redacted.value(input.apiKey), 'x-correlation-id': input.requestCorrelation },
    });
    const raw = yield* response.json;
    const problem = yield* Schema.decodeUnknownEffect(OutsideRelayProblemSchema)(raw);
    expect(response.status).toBe(input.expectedStatus);
    expect(problem.status).toBe(input.expectedStatus);
    expect(Schema.is(Schema.Struct({ token: Schema.String }))(raw)).toBe(false);
    const afterLedger = yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findMany();
    expect(afterLedger.map((row) => `${row.sourceJti}:${row.exchangeId}:${row.requestFingerprint}`).toSorted()).toEqual(
      beforeLedger.map((row) => `${row.sourceJti}:${row.exchangeId}:${row.requestFingerprint}`).toSorted(),
    );
    const after = yield* input.fixture.core.evidence(input.database);
    expect(after.accesses.filter((row) => row.servingModuleKey === PARTY_MODULE_KEY)).toEqual(
      before.accesses.filter((row) => row.servingModuleKey === PARTY_MODULE_KEY),
    );
    yield* Effect.logInfo('Actual relay HTTP security rejection verified', {
      category: input.category,
      ledgerUnchanged: true,
      noProviderEffect: true,
      noToken: true,
      status: response.status,
    });
  },
);

const assertNativeRelayHttpSecurity = Effect.fn('ServerOwnerRelayNative.assertNativeRelayHttpSecurity')(
  function* assertNativeRelayHttpSecurity(input: {
    readonly database: NativeCoreDatabase;
    readonly fixture: Effect.Success<ReturnType<typeof makePackagedShellUserFixture>>;
    readonly gateway: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0];
    readonly partyBuildMarker: string;
    readonly privateKey: CryptoKey;
    readonly signingKid: string;
    readonly source: Effect.Success<ReturnType<typeof issueNativeApiKeyGatewayAuthorization>>;
    readonly workloadKey: Redacted.Redacted;
  }) {
    const crypto = yield* SecureRandom.SecureRandom;
    const sourceToken = Redacted.value(input.source.sourceAssertion);
    const verified = yield* Effect.tryPromise({
      catch: () => new PackagedOwnerStartupError({ reason: 'Actual source proof verification failed' }),
      try: async () =>
        await jwtVerify(sourceToken, input.gateway.publicKey, {
          algorithms: ['EdDSA'],
          audience: 'catalog',
          issuer: input.fixture.origin,
        }),
    });
    const claims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema)(verified.payload);
    const signInvalidSource = Effect.fn('ServerOwnerRelayNative.signNegativeOnlySourceFixture')(
      function* signNegativeOnlySourceFixture(negativeClaims: typeof GatewayContextV2ClaimsSchema.Type) {
        return yield* Effect.tryPromise({
          catch: () => new PackagedOwnerStartupError({ reason: 'Negative-only source fixture signing failed' }),
          try: async () =>
            await new SignJWT({ ...negativeClaims })
              .setProtectedHeader({
                alg: 'EdDSA',
                kid: input.signingKid,
                typ: 'JWT',
              })
              .sign(input.privateKey),
        });
      },
    );
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    // Invalid fixtures are never admitted authority: only the actual HTTP rejection path consumes them.
    const expired = yield* signInvalidSource({
      ...claims,
      exp: now - 300,
      iat: now - 300 - (claims.exp - claims.iat),
      jti: yield* crypto.uuidV4(),
    });
    const invalidPrincipalId = yield* crypto.uuidV4();
    const invalidScopes = [
      {
        category: 'changed-principal',
        principal: { ...claims.principal, principalId: invalidPrincipalId },
        sub: invalidPrincipalId,
      },
      {
        category: 'foreign-tenant',
        principal: { ...claims.principal, tenantId: yield* crypto.uuidV4() },
        sub: claims.sub,
      },
      {
        category: 'nonexistent-legal-entity',
        principal: { ...claims.principal, legalEntityId: yield* crypto.uuidV4() },
        sub: claims.sub,
      },
    ];
    const negatives: { category: string; expectedStatus: 401 | 403; sourceAssertion: string }[] = [
      { category: 'malformed-source', expectedStatus: 401, sourceAssertion: 'not-a-jwt' },
      {
        category: 'tampered-source',
        expectedStatus: 401,
        sourceAssertion: `${sourceToken.slice(0, sourceToken.lastIndexOf('.') + 1)}${sourceToken[sourceToken.lastIndexOf('.') + 1] === 'A' ? 'B' : 'A'}${sourceToken.slice(sourceToken.lastIndexOf('.') + 2)}`,
      },
      { category: 'expired-signed-source', expectedStatus: 401, sourceAssertion: expired },
    ];
    for (const invalid of invalidScopes) {
      const negativeClaims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema)({
        ...claims,
        principal: invalid.principal,
        sub: invalid.sub,
      });
      negatives.push({
        category: invalid.category,
        expectedStatus: 403,
        sourceAssertion: yield* signInvalidSource(negativeClaims),
      });
    }
    for (const negative of negatives) {
      yield* assertNativeRelayHttpRejected({
        apiKey: input.workloadKey,
        category: negative.category,
        database: input.database,
        expectedStatus: negative.expectedStatus,
        fixture: input.fixture,
        request: {
          audience: 'party-registry',
          compositionRevision: claims.compositionRevision,
          exchangeId: yield* crypto.uuidV4(),
          legalEntityScope: 'subject',
          subject: { _tag: 'Assertion', sourceAssertion: negative.sourceAssertion },
        },
        requestCorrelation: yield* crypto.uuidV4(),
      });
    }
    yield* assertNativeRelayHttpRejected({
      apiKey: input.gateway.apiKey,
      category: 'unenrolled-personal-key-as-workload',
      database: input.database,
      expectedStatus: 403,
      fixture: input.fixture,
      request: {
        audience: 'party-registry',
        compositionRevision: claims.compositionRevision,
        exchangeId: yield* crypto.uuidV4(),
        legalEntityScope: 'subject',
        subject: { _tag: 'Assertion', sourceAssertion: sourceToken },
      },
      requestCorrelation: yield* crypto.uuidV4(),
    });
    const wrongAudience = yield* issueNativeApiKeyGatewayAuthorization({
      ...input.gateway,
      audience: 'party-registry',
      buildMarker: input.partyBuildMarker,
    });
    yield* assertNativeRelayHttpRejected({
      apiKey: input.workloadKey,
      category: 'workload-source-audience-mismatch',
      database: input.database,
      expectedStatus: 401,
      fixture: input.fixture,
      request: {
        audience: 'party-registry',
        compositionRevision: claims.compositionRevision,
        exchangeId: yield* crypto.uuidV4(),
        legalEntityScope: 'subject',
        subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(wrongAudience.sourceAssertion) },
      },
      requestCorrelation: yield* crypto.uuidV4(),
    });
    const request: Parameters<typeof issueDelegatedGatewayContext>[0] = {
      audience: 'party-registry',
      compositionRevision: claims.compositionRevision,
      exchangeId: yield* crypto.uuidV4(),
      legalEntityScope: 'subject',
      subject: { _tag: 'Assertion', sourceAssertion: sourceToken },
    };
    const requestCorrelation = yield* crypto.uuidV4();
    const accepted = yield* issueDelegatedGatewayContext(request, {
      apiKey: input.workloadKey,
      baseUrl: `${input.fixture.origin}/shell-super-app-api`,
      requestCorrelation,
    });
    expect(accepted.compositionRevision).toBe(claims.compositionRevision);
    expect(accepted.expiresAt).toBe(claims.exp);
    const exchange = yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
      where: { exchangeId: request.exchangeId, sourceJti: claims.jti },
    });
    expect(exchange).toBeDefined();
    for (const changedCorrelation of [requestCorrelation, yield* crypto.uuidV4()]) {
      yield* assertNativeRelayHttpRejected({
        apiKey: input.workloadKey,
        category: changedCorrelation === requestCorrelation ? 'exact-exchange-replay' : 'same-pair-changed-correlation',
        database: input.database,
        expectedStatus: 403,
        fixture: input.fixture,
        request,
        requestCorrelation: changedCorrelation,
      });
    }
    // A fresh exchange identity for the same source is a legitimate independent receiving attempt.
    const next = yield* issueDelegatedGatewayContext(
      { ...request, exchangeId: yield* crypto.uuidV4() },
      {
        apiKey: input.workloadKey,
        baseUrl: `${input.fixture.origin}/shell-super-app-api`,
        requestCorrelation: yield* crypto.uuidV4(),
      },
    );
    expect(next.compositionRevision).toBe(claims.compositionRevision);
    yield* Effect.logInfo('Actual source reuse under distinct receiving attempts verified', {
      acceptedAttempts: 2,
      replayPairDenied: true,
    });
  },
);

const diagnoseOutsideManufacturerTransaction = Effect.fn(
  'ServerOwnerRelayNative.diagnoseOutsideManufacturerTransaction',
)(function* diagnoseOutsideManufacturerTransaction(input: {
  readonly compositionRevision: string;
  readonly explicitPartyScope: ExplicitPartyScopeDiagnostic;
  readonly partyRef: Parameters<typeof executePartyDetailWithAuthorization>[0]['partyRef'];
  readonly requestCorrelation: string;
  readonly shellOrigin: string;
  readonly sourceAssertion: Redacted.Redacted;
  readonly sourceWorkloadApiKey: Redacted.Redacted;
}) {
  const crypto = yield* SecureRandom.SecureRandom;
  const issued = yield* issueDelegatedGatewayContext(
    {
      audience: 'party-registry',
      compositionRevision: input.compositionRevision,
      exchangeId: yield* crypto.uuidV4(),
      legalEntityScope: 'subject',
      subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(input.sourceAssertion) },
    },
    {
      apiKey: input.sourceWorkloadApiKey,
      baseUrl: `${input.shellOrigin}/shell-super-app-api`,
      requestCorrelation: input.requestCorrelation,
    },
  ).pipe(
    Effect.matchEffect({
      onFailure: (error) => observeOutsideRelayFailure(error, 'issuer').pipe(Effect.as(null)),
      onSuccess: (response) => Effect.succeed(response),
    }),
  );
  if (issued === null) {
    return yield* Effect.void;
  }
  expect(issued.compositionRevision).toBe(input.compositionRevision);
  yield* Effect.logInfo('Diagnostic outside-Action relay issuer succeeded', {
    acceptanceEvidence: false,
    sourceWorkloadAttestation: true,
  });
  const authorization = Redacted.make(`Bearer ${issued.token}`);
  // This is exactly the issuer-governed Shell destination, never a test proxy or substituted owner URL.
  const apiUrl = new URL(issued.apiBaseUrl, input.shellOrigin);
  yield* executePartyDetailWithAuthorization(
    { partyRef: input.partyRef },
    Redacted.value(authorization),
    input.requestCorrelation,
    {
      baseUrl: apiUrl,
      compositionRevision: issued.compositionRevision,
    },
  ).pipe(
    Effect.matchEffect({
      onFailure: (error) =>
        observeOutsideRelayFailure(error, 'provider').pipe(
          Effect.andThen(
            diagnoseExplicitPartyLegalEntity({
              actor: input.explicitPartyScope,
              partyRef: input.partyRef,
              requestCorrelation: input.requestCorrelation,
              revision: input.compositionRevision,
              shellOrigin: input.shellOrigin,
            }),
          ),
        ),
      onSuccess: (detail) =>
        Effect.sync(() => {
          expect(detail.party.partyRef).toEqual(input.partyRef);
          expect(detail.party.revision).toBeGreaterThan(0);
        }).pipe(
          Effect.andThen(
            Effect.logInfo('Diagnostic outside-Action real Party Detail succeeded', {
              acceptanceEvidence: false,
              exactIssuerDestinationUsed: true,
              issuedPartyCredentialConsumedByActualRead: true,
            }),
          ),
        ),
    }),
  );
  return yield* Effect.void;
});

const logCatalogActionProblem = Effect.fn('ServerOwnerRelayNative.logCatalogActionProblem')(
  function* logCatalogActionProblem(
    response: HttpClientResponse.HttpClientResponse,
    diagnostics: readonly Redacted.Redacted[],
    action: 'create-product' | 'set-product-manufacturer' | 'manufacturer-relation-current',
  ) {
    const problem = yield* response.json.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Struct({
            code: Schema.optionalKey(Schema.String),
            status: Schema.Number,
            title: Schema.String,
            type: Schema.String,
          }),
        ),
      ),
    );
    const diagnostic = diagnostics.map((line) => Redacted.value(line)).join('\n');
    const categories = [
      'ConfigError',
      'DatabaseConfigError',
      'ActionTransactionError',
      'OperationContextUnavailable',
      'Service not found',
      'Cannot find module',
      'ERR_MODULE_NOT_FOUND',
      'ReferenceError',
      'TypeError',
      'PERMISSION_DENIED',
    ].filter((category) => diagnostic.includes(category));
    const configurationKeys = [
      ...new Set(
        [
          ...diagnostic.matchAll(
            /\b(?:APP_ENV_PATH|(?:BETTER_AUTH|DATABASE|SHELL_GATEWAY|ONTOS_GATEWAY|SPICEDB|ULTRAMODERN|ONTOS_ACTIVE)[A-Z0-9_]*)\b/gu,
          ),
        ].map((match) => match[0]),
      ),
    ];
    const missingServices = [
      ...new Set(
        [
          ...diagnostic.matchAll(
            /Service not found: (?<service>(?:effect|@app|@effect|@modern-js)\/[A-Za-z0-9@_./:-]{1,200})/gu,
          ),
        ]
          .map((match) => match.groups?.['service'])
          .filter((service) => service !== undefined),
      ),
    ];
    yield* Effect.logInfo('Sanitized actual Catalog Action failure', {
      action,
      categories,
      code: problem.code,
      keys: configurationKeys,
      missingServices,
      status: problem.status,
      title: problem.title,
      type: problem.type,
    });
  },
);

type NativeCoreDatabase = Effect.Success<typeof testCoreDatabase>;

/** A parked proposal answer is refused by requireExecutedAction, so reads see only the executed result. */
const parkedProposalRefusal = () =>
  new PackagedOwnerStartupError({
    reason: 'Owner Action answered with a parked proposal instead of an executed result',
  });

type NativeSavedAddress = Exclude<
  Effect.Success<ReturnType<typeof executeUpdateSavedAddressWithAuthorization>>,
  ActionProposalAccepted
>['address'];

/** A redeemed scope alone cannot authorize factory-only access; final Current resolution remains unavailable. */
const exerciseFactoryOnlyPostalRejection = Effect.fn('ServerOwnerRelayNative.exerciseFactoryOnlyPostalRejection')(
  function* exerciseFactoryOnlyPostalRejection(input: {
    readonly compositionRevision: string;
    readonly compositionUrl: string;
    readonly customerContext: Effect.Success<ReturnType<typeof startPackagedApplication>>;
    readonly database: NativeCoreDatabase;
    readonly fixture: Effect.Success<ReturnType<typeof makePackagedShellUserFixture>>;
    readonly gateway: { readonly issuer: string; readonly publicJwks: string };
    readonly issueProof: () => ReturnType<typeof issueNativeApiKeyGatewayAuthorization>;
    readonly personalAuthBindingId: string;
    readonly personalAuthContextRef: Redacted.Redacted;
    readonly relaySource: { readonly apiKey: Redacted.Redacted; readonly shellBaseUrl: string };
    readonly savedAddress: NativeSavedAddress;
  }) {
    const crypto = yield* SecureRandom.SecureRandom;
    const client = yield* HttpClient.HttpClient;
    const { core } = input.fixture;
    const before = yield* core.evidence(input.database);
    const previous = new Set(before.accesses.map((row) => row.dataAccessEventId));
    for (const factory of ['delivery', 'invoice'] as const) {
      const proof = yield* input.issueProof();
      expect(proof.trustedStorefrontAbsent).toBe(true);
      const result = yield* runRegisteredPostalFactoryProbe({
        authorization: proof.authorization,
        compositionRevision: input.compositionRevision,
        compositionUrl: input.compositionUrl,
        correlationId: yield* crypto.uuidV4(),
        deployment: { appId: 'commerce-customer-context', buildMarker: input.customerContext.compiled.buildMarker },
        factory,
        gateway: input.gateway,
        relativeDirectory: '../../verticals/commerce-customer-context',
        relaySource: input.relaySource,
        savedAddress: input.savedAddress,
      });
      expect(result.factory).toBe(factory);
      expect(result.compositionRevision).toBe(input.compositionRevision);
      expect(input.savedAddress.origin.kind).toBe('PARTY_BACKED');
      if (input.savedAddress.origin.kind !== 'PARTY_BACKED') {
        return yield* new PackagedOwnerStartupError({ reason: 'Real Party-backed saved source required' });
      }
      expect(result.outcome).toBe('FACTORY_ONLY_EXECUTION_REJECTED');
      expect(result.requirementCode).toBe('module_operation_requirement_unavailable');
      const exchange = yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
        where: { sourceJti: proof.sourceJti },
      });
      expect(exchange).toBeUndefined();
    }
    const afterFactories = yield* core.evidence(input.database);
    const providers = afterFactories.accesses.filter(
      (row) => row.servingModuleKey === PARTY_MODULE_KEY && !previous.has(row.dataAccessEventId),
    );
    expect(providers).toHaveLength(0);
    // These are unresolved request selectors/expectations, never accepted Storefront or Current authority.
    const request = {
      explicitChoice: { kind: 'SAVED_ADDRESS', savedAddressRef: input.savedAddress.savedAddressRef },
      purchasingContext: {
        cartId: 'unresolved-step11-cart',
        channelId: 'unresolved-step11-channel',
        expectedProposalRevision: 1,
        expectedSourceRevisions: [
          { revision: String(input.savedAddress.revision), source: 'saved-address-expectation' },
        ],
        marketId: 'unresolved-step11-market',
        sellingLegalEntityId: core.legalEntityId,
        storefrontId: 'unresolved-step11-storefront',
        tenantId: core.tenantId,
      },
      subject: { kind: 'PROFILE', profile: input.savedAddress.profile },
    };
    for (const read of ['invoice-recipient-resolution', 'delivery-destination-resolution']) {
      const proof = yield* input.issueProof();
      expect(proof.trustedStorefrontAbsent).toBe(true);
      const response = yield* client.post(
        `${input.customerContext.origin}${input.customerContext.apiPrefix}/reads/${read}`,
        {
          body: yield* HttpBody.json(request),
          headers: {
            authorization: Redacted.value(proof.authorization),
            'x-correlation-id': yield* crypto.uuidV4(),
            'x-ontos-composition-revision': input.compositionRevision,
          },
        },
      );
      const problem = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(OutsideRelayProblemSchema)));
      yield* Effect.logInfo('Mounted postal resolver lacks genuine trusted Storefront', {
        code: problem.code,
        finalResolutionProven: false,
        read,
        status: response.status,
        title: problem.title,
        type: problem.type,
      });
      expect(response.status).toBe(403);
      expect(problem.status).toBe(403);
      const exchange = yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
        where: { sourceJti: proof.sourceJti },
      });
      expect(exchange).toBeUndefined();
    }
    yield* Effect.logInfo('Factory-only postal access rejected before provider use', {
      currentRevision: input.compositionRevision,
      defaultFactoriesRejected: 2,
      finalResolutionProven: false,
      missingExecutionRequirementCode: 'module_operation_requirement_unavailable',
      mountedMissingTrustedStorefront: 2,
      newPartyReadEvidence: 0,
    });
    return yield* Effect.void;
  },
);

/** Actual mounted two-provider Read; only the trusted Storefront is an explicit fixture precondition. */
const fixtureSigningFailure = () =>
  new PackagedOwnerStartupError({ reason: 'Qualified Storefront fixture live issuer assembly failed' });

/** The Shell gateway issuer an owner fixture signs its trusted Storefront proofs with. */
const fixtureStorefrontIssuer = Effect.fn('ServerOwnerRelayNative.fixtureStorefrontIssuer')(
  function* fixtureStorefrontIssuer(input: {
    readonly compositionUrl: string;
    readonly gateway: { readonly issuer: string; readonly privateJwk: Redacted.Redacted };
  }) {
    const crypto = yield* SecureRandom.SecureRandom;
    const observedTimeSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const originalProvider = yield* ConfigProvider.ConfigProvider;
    const compositionProvider = ConfigProvider.fromUnknown({
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: input.compositionUrl,
    }).pipe(ConfigProvider.orElse(originalProvider));
    const catalogContext = yield* Layer.build(
      ShellInstalledModuleCatalogLive.pipe(
        Layer.provide(
          ActiveApplicationCompositionConfigLive.pipe(Layer.provide(ActiveApplicationCompositionSourceLive)),
        ),
        Layer.provide(Layer.succeed(ConfigProvider.ConfigProvider, compositionProvider)),
      ),
    ).pipe(Effect.mapError(fixtureSigningFailure));
    const catalog = Context.get(catalogContext, ShellInstalledModuleCatalog);
    const issuerContext = yield* Layer.build(
      makeGatewayIssuerLayer({
        currentTimeSeconds: Effect.succeed(observedTimeSeconds),
        generateJti: crypto.uuidV4(),
        loadAdmission: catalog.load.pipe(
          Effect.map(({ composition, contracts }) => ({
            audiences: new Map([
              [composition.shell.deployment.appId, composition.shell.deployment.buildMarker],
              ...contracts.map(({ deployment }) => [deployment.appId, deployment.buildMarker] as const),
            ]),
            revision: composition.revision,
          })),
        ),
        loadConfig: parseGatewayIssuerConfig({
          ONTOS_GATEWAY_ISSUER: input.gateway.issuer,
          ONTOS_GATEWAY_PRIVATE_JWK: Redacted.value(input.gateway.privateJwk),
        }),
      }).pipe(Layer.provide(GatewayScopeGrantRegistrarLive)),
    ).pipe(Effect.mapError(fixtureSigningFailure));
    return Context.get(issuerContext, GatewayIssuer);
  },
);

const exerciseMarketBootstrap = Effect.fn('ServerOwnerRelayNative.exerciseMarketBootstrap')(
  function* exerciseMarketBootstrap(input: {
    readonly compositionRevision: string;
    readonly compositionUrl: string;
    readonly customerContext: Effect.Success<ReturnType<typeof startPackagedApplication>>;
    readonly database: NativeCoreDatabase;
    readonly fixture: Effect.Success<ReturnType<typeof makePackagedShellUserFixture>>;
    readonly gateway: {
      readonly issuer: string;
      readonly privateJwk: Redacted.Redacted;
      readonly publicKey: Awaited<ReturnType<typeof generateKeyPair>>['publicKey'];
    };
    readonly personalAuthBindingId: string;
    readonly personalAuthContextRef: Redacted.Redacted;
    readonly personalProof: ReturnType<typeof issueNativeApiKeyGatewayAuthorization>;
    readonly serviceId: string;
  }) {
    const { core } = input.fixture;
    const crypto = yield* SecureRandom.SecureRandom;
    const storefrontId = 'qualified-native-market-bootstrap';
    const personalAuthorization = yield* input.personalProof;
    const issuer = yield* fixtureStorefrontIssuer(input);
    const proof = yield* issueFixtureStorefrontGatewayAuthorization({
      actor: {
        authBindingId: input.personalAuthBindingId,
        authContextRef: input.personalAuthContextRef,
        legalEntityId: core.legalEntityId,
        principalId: core.manager.principalId,
        tenantId: core.tenantId,
      },
      buildMarker: input.customerContext.compiled.buildMarker,
      compositionRevision: input.compositionRevision,
      gateway: input.gateway,
      personalProof: Effect.succeed(personalAuthorization.authorization),
      storefrontId,
    }).pipe(Effect.provideService(GatewayIssuer, issuer));
    expect(proof.fixtureTrust).toBe('OWNER_FIXTURE_TRUSTED_STOREFRONT_ONLY');
    expect(proof.principal.trustedStorefrontId).toBe(storefrontId);
    expect(proof.principal.principalId).not.toBe(input.serviceId);
    const before = yield* core.evidence(input.database);
    const previous = new Set(before.accesses.map((row) => row.dataAccessEventId));
    const existingExchanges = yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findMany({
      where: { sourceJti: proof.sourceJti },
    });
    expect(existingExchanges).toHaveLength(0);
    const correlationId = yield* crypto.uuidV4();
    const response = yield* executeMarketBootstrapResolutionWithAuthorization(
      {
        channel: 'B2C',
        storefrontRef: { appId: storefrontId, tenantId: core.tenantId },
      },
      Redacted.value(proof.authorization),
      correlationId,
      {
        baseUrl: `${input.customerContext.origin}${input.customerContext.apiPrefix}`,
        compositionRevision: input.compositionRevision,
      },
    );
    const eligible = response.eligibleMarketResponse;
    if (eligible.outcome !== 'ELIGIBLE_MARKET_TUPLES') {
      return yield* new RelayOwnerRefusal({ message: `${eligible.outcome}: ${eligible.reason}` });
    }
    expect(eligible.tuples).toHaveLength(0);
    expect(DateTime.toEpochMillis(eligible.effectiveAt)).toBe(DateTime.toEpochMillis(response.evaluatedAt));
    expect(eligible.completenessEvidence.ownerRevision.length).toBeGreaterThan(0);
    expect(eligible.completenessEvidence.scope).toEqual({
      kind: 'EXACT_PREDICATE',
      predicateRef: [
        'market-eligibility:v1',
        core.tenantId,
        storefrontId,
        'B2C',
        DateTime.formatIso(response.evaluatedAt),
        // With no explicit restriction the API-key relay is still scoped to the signed seller.
        core.legalEntityId,
        'guest-or-unrestricted',
        'none',
        'none',
      ].join(':'),
    });
    expect(response.policyEvidence.status).toBe('NOT_EVALUATED_NO_ELIGIBLE_SELLER');
    expect(response.policyEvidence.partitions).toHaveLength(0);
    expect(DateTime.toEpochMillis(response.policyEvidence.evaluatedAt)).toBe(
      DateTime.toEpochMillis(response.evaluatedAt),
    );
    expect(response.marketResolution.outcome).toBe('MARKET_CONFIGURATION_MISSING_OR_INCONSISTENT');
    const after = yield* core.evidence(input.database);
    const reads = after.accesses.filter((row) => !previous.has(row.dataAccessEventId));
    const providerKeys = [
      'commerce.market-catalog.api.eligible-market-tuples',
      'commerce.market-catalog.api.resolve-commerce-market',
    ];
    // Each Market read writes its own row; Market Bootstrap writes its own row plus one per completed call
    // through Core, under its own evidence policy, naming the Market operation it reached.
    expect(reads).toHaveLength(5);
    const providers = reads.filter((row) => row.servingModuleKey === 'commerce.market-catalog');
    expect(providers).toHaveLength(2);
    expect(providers.map((row) => row.evidencePolicyKey).toSorted()).toEqual(
      providerKeys.map((key) => `${key}.evidence.v1`).toSorted(),
    );
    const bootstrap = reads.filter((row) => row.servingModuleKey === 'commerce.customer-context');
    expect(bootstrap.map((row) => row.evidencePolicyKey)).toEqual(
      Array.from({ length: 3 }, () => 'commerce.customer-context.api.market-bootstrap-resolution.evidence.v1'),
    );
    expect(bootstrap.filter((row) => row.outcomeCode === 'read_allowed')).toHaveLength(1);
    expect(
      bootstrap
        .filter((row) => row.outcomeCode !== 'read_allowed')
        .map(({ outcome, outcomeCode, outcomeStage, resultCount, targetModuleKey, targetResourceType }) => ({
          outcome,
          outcomeCode,
          outcomeStage,
          resultCount,
          targetModuleKey,
          targetResourceType,
        }))
        .toSorted((left, right) => (left.targetResourceType ?? '').localeCompare(right.targetResourceType ?? '')),
    ).toEqual(
      providerKeys.toSorted().map((targetResourceType) => ({
        outcome: 'allowed',
        outcomeCode: 'call_ok',
        outcomeStage: 'execution',
        resultCount: 1,
        targetModuleKey: 'commerce.market-catalog',
        targetResourceType,
      })),
    );
    for (const read of reads) {
      expect(read.tenantId).toBe(core.tenantId);
      expect(read.principalId).toBe(core.manager.principalId);
      expect(read.principalId).not.toBe(input.serviceId);
      expect(read.authBindingId).toBe(input.personalAuthBindingId);
      expect(read.authContextRef).toBe(Redacted.value(input.personalAuthContextRef));
      expect(read.authMethod).toBe('api_key');
      expect(read.legalEntityId).toBe(core.legalEntityId);
      expect(read.outcome).toBe('allowed');
    }
    expect(providers.map((row) => row.outcomeCode)).toEqual(['read_allowed', 'read_allowed']);
    const exchanges = yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findMany({
      where: { sourceJti: proof.sourceJti },
    });
    expect(exchanges).toHaveLength(2);
    expect(new Set(exchanges.map((row) => row.exchangeId)).size).toBe(2);
    // Both governed Market reads carry the one request correlation and the same actor and audience, so they share a fingerprint.
    const expectedFingerprint = yield* Schema.encodeUnknownEffect(
      Schema.fromJsonString(
        Schema.Struct({
          actor: Schema.Struct({
            appId: Schema.String.pipe(Schema.brand('GatewayModuleAppId')),
            buildMarker: Schema.String,
            principalId: Schema.String.pipe(Schema.brand('PrincipalId')),
          }),
          audience: Schema.String,
          compositionRevision: Schema.String,
          principal: GatewayTrustedPrincipalContextSchema,
          requestCorrelation: Schema.String,
        }),
      ),
    )({
      actor: {
        appId: 'commerce-customer-context',
        buildMarker: input.customerContext.compiled.buildMarker,
        principalId: input.serviceId,
      },
      audience: 'commerce-market-catalog',
      compositionRevision: input.compositionRevision,
      principal: proof.principal,
      requestCorrelation: correlationId,
    }).pipe(Effect.map((encoded) => bytesToHex(sha256(utf8ToBytes(encoded)))));
    expect(exchanges.map((row) => row.requestFingerprint).toSorted()).toEqual([
      expectedFingerprint,
      expectedFingerprint,
    ]);
    for (const exchange of exchanges) {
      expect(exchange.sourceJti).toBe(proof.sourceJti);
      expect(exchange.expiresAt.getTime()).toBeGreaterThanOrEqual(proof.expiresAt * 1000);
    }
    yield* Effect.logInfo('Actual Market Bootstrap invoked both governed Market providers', {
      compositionRevision: input.compositionRevision,
      currentEmptyEligibilityProven: true,
      exactSourceExchangeFingerprints: 2,
      fixtureTrust: proof.fixtureTrust,
      marketResolvedProven: false,
      originalActorPreserved: true,
      providerReadCount: providers.length,
      targetJtiValues: 'NOT_DIRECTLY_OBSERVED',
      targetPrivateNonceRows: 'NOT_DIRECTLY_OBSERVED',
      trustedStorefrontProductionProducerProven: false,
    });
    return yield* Effect.void;
  },
);

/**
 * A module credential is the platform's: its principal is the module's service principal in the platform tenant, and
 * no person ran an identity Action for it, in the fixture tenant or the platform tenant. Returns the fixture tenant's
 * Action count, for the run's evidence log.
 */
const assertPlatformIssuedModuleCredential = Effect.fn('ServerOwnerRelayNative.assertPlatformIssuedModuleCredential')(
  function* assertPlatformIssuedModuleCredential(
    database: NativeCoreDatabase,
    input: { readonly appId: string; readonly serviceId: string; readonly tenantId: string },
  ) {
    const principal = yield* database.query.principals.findFirst({ where: { principalId: input.serviceId } });
    expect(
      Schema.is(
        Schema.Struct({
          displayName: Schema.Literal(`module:${input.appId}`),
          kind: Schema.Literal('service'),
          status: Schema.Literal('active'),
          tenantId: Schema.Literal(PLATFORM_TENANT.tenantId),
        }),
      )(principal),
    ).toBe(true);
    const identityActions = new Set(['core.identity.create-non-human-principal', 'core.identity.bind-managed-api-key']);
    const fixtureInvocations = yield* database.query.actionInvocations.findMany({
      where: { tenantId: input.tenantId },
    });
    const platformInvocations = yield* database.query.actionInvocations.findMany({
      where: { tenantId: PLATFORM_TENANT.tenantId },
    });
    expect(platformInvocations).toEqual([]);
    expect(fixtureInvocations.filter((entry) => identityActions.has(entry.actionKey))).toEqual([]);
    return fixtureInvocations.length;
  },
);

const assertNativeManufacturerMutationAudit = Effect.fn('ServerOwnerRelayNative.assertManufacturerMutationAudit')(
  function* assertNativeManufacturerMutationAudit(
    fixture: Effect.Success<ReturnType<typeof makeLiveOperationFixture>>,
    database: NativeCoreDatabase,
    input: {
      readonly authBindingId: string;
      readonly authContextRef: Redacted.Redacted;
      readonly correlationId: string;
      readonly principalId: string;
      readonly productRef: typeof CoreSearchResourceRefSchema.Type;
      readonly tenantId: string;
    },
  ) {
    const evidence = yield* fixture.evidence(database);
    const invocation = evidence.invocations.find(
      (row) =>
        row.actionKey === 'commerce.catalog.set-product-manufacturer' &&
        row.tenantId === input.tenantId &&
        row.correlationId === input.correlationId,
    );
    if (invocation === undefined) {
      return yield* new PackagedOwnerStartupError({ reason: 'Exact native Manufacturer invocation evidence missing' });
    }
    expect(invocation.status).toBe('succeeded');
    expect(invocation.legalEntityId).toBeNull();
    expect(invocation.authBindingId).toBe(input.authBindingId);
    expect(invocation.authMethod).toBe('api_key');
    // The declared Action target is Tenant-scoped; the product is linked execution evidence.
    expect(invocation.targetModuleKey).toBeNull();
    expect(invocation.targetResourceType).toBeNull();
    expect(invocation.targetResourceId).toBeNull();
    expect(invocation.principalId).toBe(input.principalId);
    expect(invocation.authContextRef).toBe(Redacted.value(input.authContextRef));
    const executedAudits = evidence.audits.filter(
      (row) => row.actionInvocationId === invocation.actionInvocationId && row.eventType === 'action.executed',
    );
    expect(executedAudits).toHaveLength(1);
    for (const audit of executedAudits) {
      expect(audit.tenantId).toBe(input.tenantId);
      expect(audit.legalEntityId).toBeNull();
      expect(audit.principalId).toBe(input.principalId);
      expect(audit.authBindingId).toBe(input.authBindingId);
      expect(audit.authContextRef).toBe(Redacted.value(input.authContextRef));
      expect(audit.authMethod).toBe('api_key');
      expect(audit.outcome).toBe('succeeded');
      expect(audit.outcomeCode).toBe('action_executed');
      expect(audit.outcomeStage).toBe('execution');
      expect(audit.targetModuleKey).toBeNull();
      expect(audit.targetResourceType).toBeNull();
      expect(audit.targetResourceId).toBeNull();
      expect(
        Schema.is(Schema.Struct({ actionKey: Schema.Literal('commerce.catalog.set-product-manufacturer') }))(
          audit.evidenceJson,
        ),
      ).toBe(true);
    }
    const accesses = evidence.accesses.filter(
      (row) => row.actionInvocationId === invocation.actionInvocationId && row.servingModuleKey === 'commerce.catalog',
    );
    expect(accesses).toHaveLength(1);
    for (const access of accesses) {
      expect(access.tenantId).toBe(input.tenantId);
      expect(access.tenantId).toBe(input.productRef.tenantId);
      expect(access.legalEntityId).toBeNull();
      expect(access.principalId).toBe(input.principalId);
      expect(access.authBindingId).toBe(input.authBindingId);
      expect(access.authContextRef).toBe(Redacted.value(input.authContextRef));
      expect(access.authMethod).toBe('api_key');
      expect(access.outcome).toBe('allowed');
      expect(access.outcomeCode).toBe('action_read_allowed');
      expect(access.outcomeStage).toBe('execution');
      expect(access.accessKind).toBe('read');
      expect(access.targetModuleKey).toBe(input.productRef.moduleId);
      expect(access.targetResourceType).toBe(input.productRef.resourceType);
      expect(access.targetResourceId).toBe(input.productRef.resourceId);
      expect(access.queryHash).toBe(
        `catalog-manufacturer-subject:${input.productRef.resourceType}:${input.productRef.resourceId}`,
      );
      expect(access.resultCount).toBe(1);
    }
    return yield* Effect.void;
  },
);

type NativeShellUserFixture = Effect.Success<ReturnType<typeof makePackagedShellUserFixture>>;
/** Actual Market default subject reader; empty eligibility is not a Market/Storefront producer proof. */
const exerciseNativeMarketSubjectRelay = Effect.fn('ServerOwnerRelayNative.exerciseMarketSubjectRelay')(
  function* exerciseMarketSubjectRelay(input: {
    readonly compositionUrl: string;
    readonly customerContext: Effect.Success<ReturnType<typeof startPackagedApplication>>;
    readonly database: NativeCoreDatabase;
    readonly fixture: NativeShellUserFixture;
    readonly gateway: { readonly issuer: string; readonly privateJwk: Redacted.Redacted };
    readonly market: Effect.Success<ReturnType<typeof startPackagedApplication>>;
    readonly personal: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0];
    readonly privateKey: CryptoKey;
    readonly profile: Exclude<
      Effect.Success<ReturnType<typeof executeEnsureRetailCustomerProfileWithAuthorization>>,
      ActionProposalAccepted
    >['profileRef'];
    readonly signingKid: string;
    /** The manager's own v2 role of the subject-restrictions read, held on entry and on return. */
    readonly subjectRestrictionsRead: TestTenantRole;
    readonly workloadKey: Redacted.Redacted;
  }) {
    const { core } = input.fixture;
    const crypto = yield* SecureRandom.SecureRandom;
    const providerPolicy = 'commerce.customer-context.api.market-subject-restrictions-current.evidence.v1';
    const cccOptions = {
      baseUrl: `${input.customerContext.origin}${input.customerContext.apiPrefix}`,
      compositionRevision: input.personal.revision,
    };
    const subject = { kind: 'RETAIL_PROFILE' as const, profileRef: input.profile };
    const marketPersonal = {
      ...input.personal,
      audience: 'commerce-market-catalog' as const,
      buildMarker: input.market.compiled.buildMarker,
    };
    const stateBefore = yield* input.database.query.tenantModuleStates.findMany({
      columns: { moduleKey: true, state: true },
      orderBy: { moduleKey: 'asc' },
      where: { tenantId: core.tenantId },
    });
    // A person reaches Market eligibility only through Customer Context from a trusted Storefront: Market admits
    // a delegated module call or a Storefront session, never a personal key on its own.
    const storefrontId = 'native-subject-market-relay';
    const cccPersonal = {
      ...input.personal,
      audience: 'commerce-customer-context' as const,
      buildMarker: input.customerContext.compiled.buildMarker,
    };
    const originalJtis = new Set<string>();
    const eligible = Effect.fn('ServerOwnerRelayNative.readSubjectQualifiedEligibility')(
      function* readSubjectQualifiedEligibility(
        selected?: Parameters<typeof executeMarketBootstrapResolutionWithAuthorization>[0]['subject'],
      ) {
        const personal = yield* issueNativeApiKeyGatewayAuthorization(cccPersonal);
        // The issuer signs at the instant it is built, so it is built after the source proof it re-signs.
        const issuer = yield* fixtureStorefrontIssuer(input);
        const proof = yield* issueFixtureStorefrontGatewayAuthorization({
          actor: {
            authBindingId: input.personal.authBindingId,
            authContextRef: input.personal.authContextRef,
            legalEntityId: core.legalEntityId,
            principalId: core.manager.principalId,
            tenantId: core.tenantId,
          },
          buildMarker: input.customerContext.compiled.buildMarker,
          compositionRevision: input.personal.revision,
          gateway: { issuer: input.gateway.issuer, publicKey: input.personal.publicKey },
          personalProof: Effect.succeed(personal.authorization),
          storefrontId,
        }).pipe(Effect.provideService(GatewayIssuer, issuer));
        expect(originalJtis.has(proof.sourceJti)).toBe(false);
        originalJtis.add(proof.sourceJti);
        const correlationId = yield* crypto.uuidV4();
        const request = { channel: 'B2C' as const, storefrontRef: { appId: storefrontId, tenantId: core.tenantId } };
        const response = yield* executeMarketBootstrapResolutionWithAuthorization(
          selected === undefined ? request : { ...request, subject: selected },
          Redacted.value(proof.authorization),
          correlationId,
          cccOptions,
        );
        return { correlationId, proof, result: response.eligibleMarketResponse };
      },
    );
    const before = yield* core.evidence(input.database);
    const previous = new Set(before.accesses.map((row) => row.dataAccessEventId));
    const allowed = yield* eligible(subject);
    expect(allowed.result).toMatchObject({ outcome: 'ELIGIBLE_MARKET_TUPLES', tuples: [] });
    const evidence = yield* core.evidence(input.database);
    const actualProvider = evidence.accesses.filter(
      (row) =>
        !previous.has(row.dataAccessEventId) &&
        row.evidencePolicyKey === providerPolicy &&
        row.outcomeCode === 'read_allowed',
    );
    // The bootstrap asks Market twice (eligibility, then the resolved Market), and each asks for the subject.
    expect(actualProvider.length).toBeGreaterThan(0);
    for (const row of actualProvider) {
      expect(row.principalId).toBe(core.manager.principalId);
      expect(row.authBindingId).toBe(input.personal.authBindingId);
      expect(row.authMethod).toBe('api_key');
      expect(row.authContextRef).toBe(Redacted.value(input.personal.authContextRef));
      expect(row.tenantId).toBe(core.tenantId);
      expect(row.legalEntityId).toBe(core.legalEntityId);
    }
    expect(
      yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
        where: { sourceJti: allowed.proof.sourceJti },
      }),
    ).toBeDefined();
    // End only the manager's subject-restrictions read; every other capability and membership stays.
    yield* input.subjectRestrictionsRead.revoke();
    // The Market workload holds no authority of its own to fall back on: its module credential acts only
    // through the delegated endpoint, never with a gateway context of its own.
    const serviceIssuance = yield* Effect.flip(
      issueApiKeyGatewayContext(
        { audience: 'commerce-customer-context', compositionRevision: input.personal.revision },
        {
          apiKey: input.workloadKey,
          baseUrl: `${input.fixture.origin}/shell-super-app-api`,
          requestCorrelation: yield* crypto.uuidV4(),
        },
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(403) }))(serviceIssuance)).toBe(true);
    // Market reads a subject's restrictions on that subject's identity (`accessActor.subject: 'identity'`), so the
    // person's own grant of the read neither opens nor closes the relayed read: it still runs as that person.
    const unchangedBefore = yield* core.evidence(input.database);
    const unchangedPrevious = new Set(unchangedBefore.accesses.map((row) => row.dataAccessEventId));
    const unchanged = yield* eligible(subject);
    expect(unchanged.result).toMatchObject({ outcome: 'ELIGIBLE_MARKET_TUPLES', tuples: [] });
    const unchangedProvider = (yield* core.evidence(input.database)).accesses.filter(
      (row) =>
        !unchangedPrevious.has(row.dataAccessEventId) &&
        row.evidencePolicyKey === providerPolicy &&
        row.outcomeCode === 'read_allowed',
    );
    expect(unchangedProvider.length).toBeGreaterThan(0);
    expect(unchangedProvider.every((row) => row.principalId === core.manager.principalId)).toBe(true);
    // A guest or subject-less request asks no subject restrictions, and later fixtures regain P's original grant.
    for (const guestSubject of [undefined, { kind: 'GUEST' as const, subjectRef: 'native-subject-guest' }]) {
      const guestBefore = yield* core.evidence(input.database);
      const guestPrevious = new Set(guestBefore.accesses.map((row) => row.dataAccessEventId));
      const guest = yield* eligible(guestSubject);
      expect(guest.result).toMatchObject({ outcome: 'ELIGIBLE_MARKET_TUPLES', tuples: [] });
      const guestEvidence = yield* core.evidence(input.database);
      expect(
        guestEvidence.accesses.filter(
          (row) => !guestPrevious.has(row.dataAccessEventId) && row.evidencePolicyKey === providerPolicy,
        ),
      ).toHaveLength(0);
    }
    yield* input.subjectRestrictionsRead.grant();
    const relay = Effect.fn('ServerOwnerRelayNative.issueMarketSubjectRelay')(function* issueMarketSubjectRelay() {
      const source = yield* issueNativeApiKeyGatewayAuthorization(marketPersonal);
      const issued = yield* issueDelegatedGatewayContext(
        {
          audience: 'commerce-customer-context',
          compositionRevision: input.personal.revision,
          exchangeId: yield* crypto.uuidV4(),
          legalEntityScope: 'subject',
          subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(source.sourceAssertion) },
        },
        {
          apiKey: input.workloadKey,
          baseUrl: `${input.fixture.origin}/shell-super-app-api`,
          requestCorrelation: yield* crypto.uuidV4(),
        },
      );
      const verified = yield* Effect.tryPromise({
        catch: (cause) =>
          Object.defineProperty(
            new PackagedOwnerStartupError({ reason: 'Actual Market subject relay signature verification failed' }),
            'cause',
            { configurable: true, value: cause },
          ),
        try: () =>
          jwtVerify(issued.token, input.personal.publicKey, {
            audience: 'commerce-customer-context',
            issuer: input.fixture.origin,
          }),
      });
      // A delegated context names the person as its subject and the calling module as its actor.
      const claims = yield* Schema.decodeUnknownEffect(GatewayContextV3ClaimsSchema)(verified.payload);
      expect(claims.sub).toBe(core.manager.principalId);
      expect(claims.act.principalId).not.toBe(core.manager.principalId);
      expect(claims.principal.authBindingId).toBe(input.personal.authBindingId);
      expect(claims.principal.tenantId).toBe(core.tenantId);
      expect(claims.principal.legalEntityId).toBe(core.legalEntityId);
      expect(claims.compositionRevision).toBe(input.personal.revision);
      expect(claims.targetBuildMarker).toBe(input.customerContext.compiled.buildMarker);
      expect(claims.exp).toBeLessThanOrEqual(source.expiresAt);
      return { authorization: Redacted.make(`Bearer ${issued.token}`), claims };
    });
    const freshTarget = yield* relay();
    expect(
      yield* executeMarketSubjectRestrictionsCurrentWithAuthorization(
        { subject },
        Redacted.value(freshTarget.authorization),
        yield* crypto.uuidV4(),
        cccOptions,
      ),
    ).toMatchObject({ outcome: 'SUBJECT_RESTRICTIONS_CURRENT', subject });
    const replay = yield* Effect.flip(
      executeMarketSubjectRestrictionsCurrentWithAuthorization(
        { subject },
        Redacted.value(freshTarget.authorization),
        yield* crypto.uuidV4(),
        cccOptions,
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(401) }))(replay)).toBe(true);
    // Audience-wide first redemption: a CCC Read Market is not a declared caller of refuses the context, and
    // that first redemption still spends it for every other CCC Read.
    const alternate = yield* relay();
    const undeclared = yield* Effect.flip(
      executeCustomerPriceGroupResolutionWithAuthorization(
        {
          authorizationSubject: { kind: 'RETAIL' },
          effectiveAt: DateTime.formatIso(yield* DateTime.now),
          profile: { ...input.profile, kind: 'RETAIL' },
        },
        Redacted.value(alternate.authorization),
        yield* crypto.uuidV4(),
        cccOptions,
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(403) }))(undeclared)).toBe(true);
    const alternateReplay = yield* Effect.flip(
      executeMarketSubjectRestrictionsCurrentWithAuthorization(
        { subject },
        Redacted.value(alternate.authorization),
        yield* crypto.uuidV4(),
        cccOptions,
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(401) }))(alternateReplay)).toBe(true);
    // Signature-valid deliberately expired negative derived from a fresh actual issued target; never accepted as authority.
    const expiryTarget = yield* relay();
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const expired = yield* Effect.tryPromise({
      catch: (cause) =>
        Object.defineProperty(
          new PackagedOwnerStartupError({ reason: 'Expired Market subject negative could not be signed' }),
          'cause',
          { configurable: true, value: cause },
        ),
      try: () =>
        new SignJWT({ ...expiryTarget.claims, exp: now - 1, iat: now - 61 })
          .setProtectedHeader({ alg: 'EdDSA', kid: input.signingKid })
          .sign(input.privateKey),
    });
    const expiredResult = yield* Effect.flip(
      executeMarketSubjectRestrictionsCurrentWithAuthorization(
        { subject },
        `Bearer ${expired}`,
        yield* crypto.uuidV4(),
        cccOptions,
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(401) }))(expiredResult)).toBe(true);
    expect(
      yield* input.database.query.tenantModuleStates.findMany({
        columns: { moduleKey: true, state: true },
        orderBy: { moduleKey: 'asc' },
        where: { tenantId: core.tenantId },
      }),
    ).toEqual(stateBefore);
    return yield* Effect.logInfo('Actual Market subject relay native matrix', {
      actualCccCurrentReadAsOriginalP: true,
      audienceWideFirstRedemption: true,
      consumerEligibility: 'OWNER_EMPTY_SET_NO_MARKET_OR_STOREFRONT_PRODUCER_CLAIM',
      guestAndOmittedSubjectNoProviderOrExchange: true,
      independentProfilePermissionsPversusS: true,
      targetReplayAndExpiredNegativeRejected: true,
      tenantLegalEntityRevisionAndOriginalBindingPreserved: true,
      unrelatedModuleStatesUnchanged: true,
    });
  },
);

const exerciseNativePriceGroupRelay = Effect.fn('ServerOwnerRelayNative.exercisePriceGroupRelay')(
  function* exercisePriceGroupRelay(input: {
    readonly children: ChildProcessHandle[];
    readonly compositionUrl: string;
    readonly customerContext: Effect.Success<ReturnType<typeof startPackagedApplication>>;
    readonly database: NativeCoreDatabase;
    readonly fixture: NativeShellUserFixture;
    readonly gatewayPublicJwks: string;
    readonly personal: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0];
    readonly priceGroupCatalog: Effect.Success<ReturnType<typeof startPackagedApplication>>;
    readonly priceGroupContractSha256: string;
    /** The manager's own v2 role of the PriceGroup reads, held on entry and on return. */
    readonly priceGroupRead: TestTenantRole;
    readonly privateKey: CryptoKey;
    readonly profile: Extract<
      Parameters<typeof executeCustomerPriceGroupResolutionWithAuthorization>[0]['profile'],
      { readonly kind: 'RETAIL' }
    >;
    readonly profileRevision: number;
    readonly shell: ChildProcessHandle;
    readonly signingKid: string;
    readonly workloadKey: Redacted.Redacted;
  }) {
    const { core } = input.fixture;
    const crypto = yield* SecureRandom.SecureRandom;
    const pgcOptions = {
      baseUrl: `${input.priceGroupCatalog.origin}${input.priceGroupCatalog.apiPrefix}`,
      compositionRevision: input.personal.revision,
    };
    const cccOptions = {
      baseUrl: `${input.customerContext.origin}${input.customerContext.apiPrefix}`,
      compositionRevision: input.personal.revision,
    };
    const createGroup = Effect.fn('ServerOwnerRelayNative.createActualPriceGroup')(function* createActualPriceGroup(
      code: string,
      classificationPurpose: string,
      expectedCatalogRevision: number,
    ) {
      const { legalEntityId: _legalEntityId, ...tenantFields } = input.personal;
      const tenantOnly = {
        ...tenantFields,
        audience: 'price-group-catalog' as const,
        buildMarker: input.priceGroupCatalog.compiled.buildMarker,
      };
      const proof = yield* issueNativeApiKeyGatewayAuthorization(tenantOnly);
      return yield* executeCreatePriceGroupWithAuthorization(
        {
          businessCode: code,
          classificationPurpose,
          compatibilityContracts: [{ contractId: 'commerce.customer-price-group-assignment.v1', version: 1 }],
          description: 'Actual native PriceGroup producer',
          displayName: code,
          effectiveFrom: DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 2 })),
          effectiveTo: null,
          expectedCatalogRevision,
          reason: 'Create authoritative native relay target',
        },
        Redacted.value(proof.authorization),
        yield* crypto.uuidV4(),
        { ...pgcOptions, idempotencyKey: yield* crypto.uuidV4() },
      ).pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Struct({
              acceptance: Schema.Struct({ acceptedCatalogRevision: Schema.Int }),
              identity: Schema.Struct({ priceGroupRef: PriceGroupRefSchema }),
            }),
          ),
        ),
      );
    });
    const first = yield* createGroup(
      'NATIVE_1287_PGC_FIRST',
      'Retail assignment classification for the original actor',
      0,
    );
    yield* Effect.sleep(Duration.seconds(3));
    const firstRef = first.identity.priceGroupRef;
    const assignProof = yield* issueNativeApiKeyGatewayAuthorization(input.personal);
    const effectiveFrom = DateTime.formatIso(DateTime.add(yield* DateTime.now, { seconds: 2 }));
    const assignment = yield* executeAssignCustomerPriceGroupWithAuthorization(
      {
        effectiveFrom,
        expectedProfileRevision: input.profileRevision,
        priceGroupRef: firstRef,
        profile: input.profile,
        reason: 'Persist actual native Current assignment',
      },
      Redacted.value(assignProof.authorization),
      yield* crypto.uuidV4(),
      { ...cccOptions, idempotencyKey: yield* crypto.uuidV4() },
    );
    const assigned = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ assignment: Schema.Struct({ priceGroupRef: PriceGroupRefSchema }) }),
    )(assignment);
    expect(assigned.assignment.priceGroupRef).toEqual(firstRef);
    yield* Effect.sleep(Duration.seconds(3));
    const resolve = Effect.fn('ServerOwnerRelayNative.resolveActualAssignedPriceGroup')(
      function* resolveActualAssignedPriceGroup() {
        const proof = yield* issueNativeApiKeyGatewayAuthorization(input.personal);
        const result = yield* executeCustomerPriceGroupResolutionWithAuthorization(
          {
            authorizationSubject: { kind: 'RETAIL' },
            effectiveAt: DateTime.formatIso(yield* DateTime.now),
            profile: input.profile,
          },
          Redacted.value(proof.authorization),
          yield* crypto.uuidV4(),
          cccOptions,
        );
        return { proof, result };
      },
    );
    const before = yield* core.evidence(input.database);
    const previous = new Set(before.accesses.map((row) => row.dataAccessEventId));
    const allowed = yield* resolve();
    expect(
      Schema.is(Schema.Struct({ _tag: Schema.Literal('ASSIGNED'), priceGroupRef: PriceGroupRefSchema }))(
        allowed.result.resolution,
      ),
    ).toBe(true);
    expect(allowed.result.resolution).toMatchObject({ priceGroupRef: firstRef });
    const received = (yield* core.evidence(input.database)).accesses.filter(
      (row) =>
        !previous.has(row.dataAccessEventId) &&
        row.evidencePolicyKey === 'pricing.price-group-catalog.api.validate-price-group-compatibility.evidence.v1' &&
        row.outcome === 'allowed',
    );
    expect(received.length).toBeGreaterThan(0);
    for (const row of received) {
      expect(row.principalId).toBe(core.manager.principalId);
      expect(row.authBindingId).toBe(input.personal.authBindingId);
      expect(row.legalEntityId).toBeNull();
      // A v2 PriceGroup read is scope-wide, so its evidence names no record target.
      expect(row.targetResourceId).toBeNull();
    }
    // PGC decides a relayed compatibility read on the subject's identity (`accessActor.subject: 'identity'`), so
    // ending the manager's own PriceGroup reads leaves the same resolution unchanged; it still runs as that person.
    yield* input.priceGroupRead.revoke();
    const beforeUnchanged = new Set(
      (yield* core.evidence(input.database)).accesses.map((row) => row.dataAccessEventId),
    );
    const unchanged = (yield* resolve()).result.resolution;
    expect(
      Schema.is(Schema.Struct({ _tag: Schema.Literal('ASSIGNED'), priceGroupRef: PriceGroupRefSchema }))(unchanged),
    ).toBe(true);
    expect(unchanged).toMatchObject({ priceGroupRef: firstRef });
    const unchangedReceived = (yield* core.evidence(input.database)).accesses.filter(
      (row) =>
        !beforeUnchanged.has(row.dataAccessEventId) &&
        row.servingModuleKey === 'pricing.price-group-catalog' &&
        row.outcome === 'allowed',
    );
    expect(unchangedReceived.length).toBeGreaterThan(0);
    expect(unchangedReceived.every((row) => row.principalId === core.manager.principalId)).toBe(true);
    yield* input.priceGroupRead.grant();
    const relay = Effect.fn('ServerOwnerRelayNative.issueActualPriceGroupRelay')(
      function* issueActualPriceGroupRelay() {
        const source = yield* issueNativeApiKeyGatewayAuthorization(input.personal);
        const credential = yield* issueDelegatedGatewayContext(
          {
            audience: 'price-group-catalog',
            compositionRevision: input.personal.revision,
            exchangeId: yield* crypto.uuidV4(),
            legalEntityScope: 'tenant',
            subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(source.sourceAssertion) },
          },
          {
            apiKey: input.workloadKey,
            baseUrl: `${input.fixture.origin}/shell-super-app-api`,
            requestCorrelation: yield* crypto.uuidV4(),
          },
        );
        const verified = yield* Effect.tryPromise(() =>
          jwtVerify(credential.token, input.personal.publicKey, {
            audience: 'price-group-catalog',
            issuer: input.fixture.origin,
          }),
        );
        const claims = yield* Schema.decodeUnknownEffect(GatewayContextV3ClaimsSchema)(verified.payload);
        expect(claims.sub).toBe(core.manager.principalId);
        expect(claims.act.principalId).not.toBe(core.manager.principalId);
        expect(claims.principal.legalEntityId).toBeUndefined();
        expect(claims.compositionRevision).toBe(input.personal.revision);
        expect(claims.exp).toBeLessThanOrEqual(source.expiresAt);
        return { authorization: `Bearer ${credential.token}`, source };
      },
    );
    // The definition read declares no module caller, so a relayed context is refused there whatever the person
    // holds; that refusal is still the context's one redemption.
    const permittedFirst = yield* relay();
    const relayedDefinition = yield* Effect.flip(
      executePriceGroupDefinitionWithAuthorization(
        { priceGroupRef: firstRef, trustedOperationAt: DateTime.formatIso(yield* DateTime.now) },
        permittedFirst.authorization,
        yield* crypto.uuidV4(),
        pgcOptions,
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(403) }))(relayedDefinition)).toBe(true);
    const replay = yield* Effect.flip(
      executeValidatePriceGroupCompatibilityWithAuthorization(
        {
          priceGroupRef: firstRef,
          requiredContract: { contractId: 'commerce.customer-price-group-assignment.v1', version: 1 },
          trustedOperationAt: DateTime.formatIso(yield* DateTime.now),
        },
        permittedFirst.authorization,
        yield* crypto.uuidV4(),
        pgcOptions,
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(401) }))(replay)).toBe(true);
    const missingLeInput = { ...input.personal };
    delete missingLeInput.legalEntityId;
    const missingLe = yield* issueNativeApiKeyGatewayAuthorization(missingLeInput);
    // A `subject`-scoped context carries the subject's company, or none when the subject names none: a source
    // without a Legal Entity yields a tenant-only context, never a company the subject never selected.
    const tenantOnly = yield* issueDelegatedGatewayContext(
      {
        audience: 'price-group-catalog',
        compositionRevision: input.personal.revision,
        exchangeId: yield* crypto.uuidV4(),
        legalEntityScope: 'subject',
        subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(missingLe.sourceAssertion) },
      },
      {
        apiKey: input.workloadKey,
        baseUrl: `${input.fixture.origin}/shell-super-app-api`,
        requestCorrelation: yield* crypto.uuidV4(),
      },
    );
    const tenantOnlyClaims = yield* Schema.decodeUnknownEffect(GatewayContextV3ClaimsSchema)(
      (yield* Effect.tryPromise(() =>
        jwtVerify(tenantOnly.token, input.personal.publicKey, {
          audience: 'price-group-catalog',
          issuer: input.fixture.origin,
        }),
      )).payload,
    );
    expect(tenantOnlyClaims.sub).toBe(core.manager.principalId);
    expect(tenantOnlyClaims.principal.legalEntityId).toBeUndefined();
    const expirySource = yield* issueNativeApiKeyGatewayAuthorization(input.personal);
    const verifiedExpirySource = yield* Effect.tryPromise(() =>
      jwtVerify(Redacted.value(expirySource.sourceAssertion), input.personal.publicKey, {
        audience: 'commerce-customer-context',
        issuer: input.fixture.origin,
      }),
    );
    const expiredAt = Math.floor((yield* Clock.currentTimeMillis) / 1000) - 1;
    const expiredClaims = yield* Schema.decodeUnknownEffect(GatewayContextV2ClaimsSchema)({
      ...verifiedExpirySource.payload,
      exp: expiredAt,
      iat: expiredAt - 300,
      jti: yield* crypto.uuidV4(),
    });
    // Negative-only signed fixture: this expired assertion is never accepted as authority.
    const expiredSource = yield* Effect.tryPromise(() =>
      new SignJWT(expiredClaims).setProtectedHeader({ alg: 'EdDSA', kid: input.signingKid }).sign(input.privateKey),
    );
    yield* assertNativeRelayHttpRejected({
      apiKey: input.workloadKey,
      category: 'price-group-expired-original-source',
      database: input.database,
      expectedStatus: 401,
      fixture: input.fixture,
      request: {
        audience: 'price-group-catalog',
        compositionRevision: input.personal.revision,
        exchangeId: yield* crypto.uuidV4(),
        legalEntityScope: 'tenant',
        subject: { _tag: 'Assertion', sourceAssertion: expiredSource },
      },
      requestCorrelation: yield* crypto.uuidV4(),
    });
    const expiredRead = yield* Effect.flip(
      executeCustomerPriceGroupResolutionWithAuthorization(
        {
          authorizationSubject: { kind: 'RETAIL' },
          effectiveAt: DateTime.formatIso(yield* DateTime.now),
          profile: input.profile,
        },
        `Bearer ${expiredSource}`,
        yield* crypto.uuidV4(),
        cccOptions,
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(401) }))(expiredRead)).toBe(true);
    yield* input.priceGroupCatalog.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
    // Intentional SIGTERM is a typed process-exit failure in the Node adapter; stopped state is asserted below.
    yield* Effect.exit(input.priceGroupCatalog.child.exitCode);
    expect(yield* input.priceGroupCatalog.child.isRunning).toBe(false);
    expect(yield* input.customerContext.child.isRunning).toBe(true);
    expect(yield* input.shell.isRunning).toBe(true);
    const providerDownFailure = yield* Effect.flip(resolve());
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(503) }))(providerDownFailure)).toBe(true);
    const restoredPriceGroupCatalog = yield* startPackagedApplication({
      appId: 'price-group-catalog',
      compositionUrl: input.compositionUrl,
      gateway: { issuer: input.fixture.origin, publicJwks: input.gatewayPublicJwks },
      port: Number(new URL(input.priceGroupCatalog.origin).port),
      relativeDirectory: '../../verticals/price-group-catalog',
    });
    input.children.push(restoredPriceGroupCatalog.child);
    expect(restoredPriceGroupCatalog.origin).toBe(input.priceGroupCatalog.origin);
    expect(restoredPriceGroupCatalog.compiled).toEqual(input.priceGroupCatalog.compiled);
    const client = yield* HttpClient.HttpClient;
    const restoredContract = yield* client.get(`${restoredPriceGroupCatalog.origin}${ONTOS_MODULE_CONTRACT_PATH}`);
    expect(restoredContract.status).toBe(200);
    expect(bytesToHex(sha256(new Uint8Array(yield* restoredContract.arrayBuffer)))).toBe(
      input.priceGroupContractSha256,
    );
    const restoredResolution = (yield* resolve()).result.resolution;
    expect(
      Schema.is(Schema.Struct({ _tag: Schema.Literal('ASSIGNED'), priceGroupRef: PriceGroupRefSchema }))(
        restoredResolution,
      ),
    ).toBe(true);
    expect(restoredResolution).toMatchObject({ priceGroupRef: firstRef });
    const { legalEntityId: _legalEntityId, ...tenantOnlyActor } = input.personal;
    const providerHealthyProof = yield* issueNativeApiKeyGatewayAuthorization({
      ...tenantOnlyActor,
      audience: 'price-group-catalog',
      buildMarker: restoredPriceGroupCatalog.compiled.buildMarker,
    });
    const issuerDownProof = yield* issueNativeApiKeyGatewayAuthorization(input.personal);
    yield* input.shell.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
    yield* Effect.exit(input.shell.exitCode);
    expect(yield* input.shell.isRunning).toBe(false);
    expect(yield* input.customerContext.child.isRunning).toBe(true);
    expect(yield* restoredPriceGroupCatalog.child.isRunning).toBe(true);
    const issuerDownFailure = yield* Effect.flip(
      executeCustomerPriceGroupResolutionWithAuthorization(
        {
          authorizationSubject: { kind: 'RETAIL' },
          effectiveAt: DateTime.formatIso(yield* DateTime.now),
          profile: input.profile,
        },
        Redacted.value(issuerDownProof.authorization),
        yield* crypto.uuidV4(),
        cccOptions,
      ),
    );
    expect(Schema.is(Schema.Struct({ status: Schema.Literal(503) }))(issuerDownFailure)).toBe(true);
    expect(
      yield* input.fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
        where: { sourceJti: issuerDownProof.sourceJti },
      }),
    ).toBeUndefined();
    const healthyDefinition = yield* executePriceGroupDefinitionWithAuthorization(
      { priceGroupRef: firstRef, trustedOperationAt: DateTime.formatIso(yield* DateTime.now) },
      Redacted.value(providerHealthyProof.authorization),
      yield* crypto.uuidV4(),
      pgcOptions,
    );
    expect(healthyDefinition.identity.priceGroupRef).toEqual(firstRef);
    expect(healthyDefinition.definition.priceGroupRef).toEqual(firstRef);
    expect(yield* input.customerContext.child.isRunning).toBe(true);
    expect(yield* restoredPriceGroupCatalog.child.isRunning).toBe(true);
    yield* Effect.logInfo('Actual CCC PriceGroup relay native matrix', {
      actorPreserved: true,
      audienceWideFirstRedemption: true,
      compositionRevision: input.personal.revision,
      endedPriceGroupReadsRefused: true,
      isolatedIssuerOutageWithHealthyProvider: true,
      issuerAndProviderUnavailableNeverNone: true,
      providerRestoredWithPinnedContract: true,
      sameActualAssignmentAndTarget: true,
      sourceRequiredLegalEntityTargetTenantOnly: true,
    });
    return yield* Effect.void;
  },
);

const assertNativeManufacturerOutageAndOriginalKeyRevocation = Effect.fn(
  'ServerOwnerRelayNative.manufacturerOutageAndOriginalKeyRevocation',
)(function* assertNativeManufacturerOutageAndOriginalKeyRevocation(input: {
  readonly catalog: Effect.Success<ReturnType<typeof startPackagedApplication>>;
  readonly children: ChildProcessHandle[];
  readonly compositionUrl: string;
  readonly cookie: Redacted.Redacted;
  readonly database: NativeCoreDatabase;
  readonly fixture: Effect.Success<ReturnType<typeof makePackagedShellUserFixture>>;
  readonly gateway: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0];
  readonly party: Effect.Success<ReturnType<typeof startPackagedApplication>>;
  readonly partyRef: Parameters<typeof executePartyDetailWithAuthorization>[0]['partyRef'];
  readonly productRef: typeof CoreSearchResourceRefSchema.Type;
  readonly publicJwks: string;
  readonly relationId: string;
  readonly workloadKey: Redacted.Redacted;
}) {
  const crypto = yield* SecureRandom.SecureRandom;
  const client = yield* HttpClient.HttpClient;
  expect(yield* input.party.child.isRunning).toBe(false);
  const before = yield* input.fixture.core.evidence(input.database);
  const correlationId = yield* crypto.uuidV4();
  const proof = yield* issueNativeApiKeyGatewayAuthorization(input.gateway);
  const response = yield* client.post(
    `${input.catalog.origin}${input.catalog.apiPrefix}/catalog/actions/set-product-manufacturer`,
    {
      body: yield* HttpBody.json({
        effectivePeriod: {},
        evidenceRefs: ['native/manufacturer'],
        reason: 'Manufacturer identity verified through Party',
        relationId: input.relationId,
        subject: input.productRef,
        target: { kind: 'PARTY', partyRef: input.partyRef },
      }),
      headers: {
        authorization: Redacted.value(proof.authorization),
        'idempotency-key': yield* crypto.uuidV4(),
        'x-correlation-id': correlationId,
        'x-ontos-composition-revision': input.gateway.revision,
      },
    },
  );
  const problem = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(OutsideRelayProblemSchema)));
  expect(response.status).toBe(503);
  expect(problem.status).toBe(503);
  const failed = yield* input.fixture.core.evidence(input.database);
  const invocation = failed.invocations.find(
    (row) => row.correlationId === correlationId && row.actionKey === 'commerce.catalog.set-product-manufacturer',
  );
  expect(invocation?.status).toBe('received');
  expect(invocation?.principalId).toBe(input.gateway.principalId);
  expect(
    failed.audits.some(
      (row) => row.actionInvocationId === invocation?.actionInvocationId && row.eventType === 'action.executed',
    ),
  ).toBe(false);
  expect(failed.accesses.filter((row) => row.servingModuleKey === PARTY_MODULE_KEY)).toEqual(
    before.accesses.filter((row) => row.servingModuleKey === PARTY_MODULE_KEY),
  );
  // Current PARTY readback itself requires the real provider. Restore the unchanged deployment first.
  const restoredParty = yield* startPackagedApplication({
    appId: 'party-registry',
    compositionUrl: input.compositionUrl,
    gateway: { issuer: input.fixture.origin, publicJwks: input.publicJwks },
    port: Number(new URL(input.party.origin).port),
    relativeDirectory: '../../verticals/party-registry',
  });
  input.children.push(restoredParty.child);
  expect(restoredParty.origin).toBe(input.party.origin);
  expect(restoredParty.compiled).toEqual(input.party.compiled);
  const beforeRevocation = yield* issueNativeApiKeyGatewayAuthorization({
    ...input.gateway,
    legalEntityId: input.fixture.core.legalEntityId,
  });
  const readback = yield* client.post(
    `${input.catalog.origin}${input.catalog.apiPrefix}/reads/manufacturer-relation-current`,
    {
      body: yield* HttpBody.json({ subject: input.productRef }),
      headers: {
        authorization: Redacted.value(beforeRevocation.authorization),
        'x-correlation-id': yield* crypto.uuidV4(),
        'x-ontos-composition-revision': input.gateway.revision,
      },
    },
  );
  expect(readback.status).toBe(200);
  expect(yield* readback.json).toMatchObject({
    claim: {
      evidenceRefs: ['native/manufacturer'],
      relationId: input.relationId,
      revision: 1,
      subject: input.productRef,
      target: { kind: 'PARTY', partyRef: input.partyRef },
    },
    owner: { canonicalTarget: { kind: 'PARTY', partyRef: input.partyRef }, kind: 'PARTY', state: 'CURRENT' },
  });
  yield* Effect.logInfo('Actual required Party outage rejected mutation and preserved relation', {
    canonicalStatus: invocation?.status,
    providerRestoredBeforeReadback: true,
    revisionUnchanged: true,
    status: response.status,
  });
  // LAST: the original P credential is revoked by its real authenticated session, never private SQL.
  const revoked = yield* client.post(`${input.fixture.origin}/shell-super-app-api/auth/identity/api-keys/self/status`, {
    body: yield* HttpBody.json({
      authBindingId: input.gateway.authBindingId,
      expectedStatus: 'active',
      newStatus: 'revoked',
      reason: 'Native original actor credential revocation security control',
    }),
    headers: {
      cookie: Redacted.value(input.cookie),
      'idempotency-key': yield* crypto.uuidV4(),
      origin: input.fixture.origin,
      'x-correlation-id': yield* crypto.uuidV4(),
      'x-ontos-composition-revision': input.gateway.revision,
    },
  });
  expect(revoked.status).toBe(200);
  expect(yield* revoked.json).toMatchObject({ authBindingId: input.gateway.authBindingId, enabled: false });
  const binding = yield* input.database.query.principalAuthBindings.findFirst({
    where: { principalAuthBindingId: input.gateway.authBindingId },
  });
  expect(binding?.status).toBe('revoked');
  yield* assertNativeRelayHttpRejected({
    apiKey: input.workloadKey,
    category: 'original-personal-key-revoked',
    database: input.database,
    expectedStatus: 403,
    fixture: input.fixture,
    request: {
      audience: 'party-registry',
      compositionRevision: input.gateway.revision,
      exchangeId: yield* crypto.uuidV4(),
      legalEntityScope: 'subject',
      subject: { _tag: 'Assertion', sourceAssertion: Redacted.value(beforeRevocation.sourceAssertion) },
    },
    requestCorrelation: yield* crypto.uuidV4(),
  });
});

const assertNativeLegalEntityWithPartyStopped = Effect.fn('ServerOwnerRelayNative.legalEntityWithPartyStopped')(
  function* legalEntityWithPartyStopped(input: {
    readonly catalog: Effect.Success<ReturnType<typeof startPackagedApplication>>;
    readonly database: NativeCoreDatabase;
    readonly fixture: NativeShellUserFixture;
    readonly gateway: Omit<
      Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0],
      'audience' | 'buildMarker' | 'legalEntityId' | 'principalId'
    >;
    readonly party: Effect.Success<ReturnType<typeof startPackagedApplication>>;
  }) {
    const { catalog, database, fixture, party } = input;
    const client = yield* HttpClient.HttpClient;
    const crypto = yield* SecureRandom.SecureRandom;
    const legalEntityRef = {
      moduleId: 'core.identity',
      resourceId: fixture.core.legalEntityId,
      resourceType: 'core.identity.legal-entity',
      tenantId: fixture.core.tenantId,
    };
    const entity = yield* database.query.legalEntities.findFirst({
      columns: { legalEntityId: true, status: true, tenantId: true },
      where: { legalEntityId: legalEntityRef.resourceId, tenantId: legalEntityRef.tenantId },
    });
    expect(
      Schema.is(
        Schema.Struct({
          legalEntityId: Schema.Literal(legalEntityRef.resourceId),
          status: Schema.Literal('active'),
          tenantId: Schema.Literal(legalEntityRef.tenantId),
        }),
      )(entity),
    ).toBe(true);
    const entityObjectId = toLegalEntityAccessObjectId(fixture.core.tenantId, fixture.core.legalEntityId);
    if (entityObjectId === undefined) {
      return yield* new PackagedOwnerStartupError({ reason: 'Actual Core Legal Entity permission scope missing' });
    }
    const permissions = yield* openNativeSpiceClient();
    const entityAccess = yield* permissions
      .checkPermission(
        v1.CheckPermissionRequest.create({
          consistency: v1.Consistency.create({
            requirement: { fullyConsistent: true, oneofKind: 'fullyConsistent' },
          }),
          permission: 'access',
          resource: { objectId: entityObjectId, objectType: 'legal_entity' },
          subject: { object: { objectId: fixture.core.manager.principalId, objectType: 'principal' } },
        }),
      )
      .pipe(
        Effect.mapError(
          () => new PackagedOwnerStartupError({ reason: 'Actual Core Legal Entity permission check failed' }),
        ),
      );
    expect(entityAccess.permissionship).toBe(v1.CheckPermissionResponse_Permissionship.HAS_PERMISSION);
    const before = yield* fixture.core.evidence(database);
    const previousPartyReads = new Set(
      before.accesses.filter((row) => row.servingModuleKey === PARTY_MODULE_KEY).map((row) => row.dataAccessEventId),
    );
    const previousCoreReads = new Set(before.accesses.map((row) => row.dataAccessEventId));
    expect(yield* party.child.isRunning).toBe(true);
    yield* party.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
    expect(yield* party.child.isRunning).toBe(false);
    const unavailableParty = yield* Effect.exit(client.get(`${party.origin}${ONTOS_MODULE_CONTRACT_PATH}`));
    expect(Exit.isFailure(unavailableParty)).toBe(true);
    const gateway: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0] = {
      ...input.gateway,
      audience: 'catalog',
      buildMarker: catalog.compiled.buildMarker,
      principalId: fixture.core.manager.principalId,
    };
    const createAuthorization = yield* issueNativeApiKeyGatewayAuthorization(gateway);
    const created = yield* client.post(`${catalog.origin}${catalog.apiPrefix}/catalog/actions/create-product`, {
      body: yield* HttpBody.json({
        classification: { kind: 'INDEPENDENT_PRODUCT' },
        reason: 'Native Core manufacturer',
      }),
      headers: {
        authorization: Redacted.value(createAuthorization.authorization),
        'idempotency-key': yield* crypto.uuidV4(),
        'x-correlation-id': yield* crypto.uuidV4(),
        'x-ontos-composition-revision': input.gateway.revision,
      },
    });
    if (created.status !== 200) {
      yield* logCatalogActionProblem(created, catalog.diagnostics, 'create-product');
    }
    expect(created.status).toBe(200);
    const product = yield* created.json.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Struct({ product: Schema.Struct({ productRef: CoreSearchResourceRefSchema }) }),
        ),
      ),
    );
    const { productRef } = product.product;
    expect(productRef.moduleId).toBe('commerce.catalog');
    expect(productRef.resourceType).toBe('commerce.catalog.product');
    expect(productRef.tenantId).toBe(fixture.core.tenantId);
    yield* fixture.core.grantResourceAccess(productRef, fixture.core.manager.principalId, 'reader');
    const relationId = yield* crypto.uuidV4();
    const correlationId = yield* crypto.uuidV4();
    const setAuthorization = yield* issueNativeApiKeyGatewayAuthorization(gateway);
    const set = yield* client.post(`${catalog.origin}${catalog.apiPrefix}/catalog/actions/set-product-manufacturer`, {
      body: yield* HttpBody.json({
        effectivePeriod: {},
        evidenceRefs: ['native/legal-entity-manufacturer'],
        reason: 'Current Core identity while Party receiver is stopped',
        relationId,
        subject: productRef,
        target: { kind: 'LEGAL_ENTITY', legalEntityRef },
      }),
      headers: {
        authorization: Redacted.value(setAuthorization.authorization),
        'idempotency-key': yield* crypto.uuidV4(),
        'x-correlation-id': correlationId,
        'x-ontos-composition-revision': input.gateway.revision,
      },
    });
    yield* Effect.logInfo('Native Legal Entity Manufacturer with Party stopped HTTP outcome', { status: set.status });
    if (set.status !== 200) {
      yield* logCatalogActionProblem(set, catalog.diagnostics, 'set-product-manufacturer');
    }
    expect(set.status).toBe(200);
    expect(yield* set.json).toMatchObject({ relationId, revision: 1, subject: productRef });
    const readAuthorization = yield* issueNativeApiKeyGatewayAuthorization({
      ...gateway,
      legalEntityId: fixture.core.legalEntityId,
    });
    const current = yield* client.post(`${catalog.origin}${catalog.apiPrefix}/reads/manufacturer-relation-current`, {
      body: yield* HttpBody.json({ subject: productRef }),
      headers: {
        authorization: Redacted.value(readAuthorization.authorization),
        'x-correlation-id': yield* crypto.uuidV4(),
        'x-ontos-composition-revision': input.gateway.revision,
      },
    });
    if (current.status !== 200) {
      yield* logCatalogActionProblem(current, catalog.diagnostics, 'manufacturer-relation-current');
    }
    expect(current.status).toBe(200);
    expect(yield* current.json).toMatchObject({
      claim: {
        evidenceRefs: ['native/legal-entity-manufacturer'],
        relationId,
        revision: 1,
        subject: productRef,
        target: { kind: 'LEGAL_ENTITY', legalEntityRef },
      },
      owner: { canonicalTarget: { kind: 'LEGAL_ENTITY', legalEntityRef }, kind: 'LEGAL_ENTITY', state: 'CURRENT' },
    });
    yield* assertNativeManufacturerMutationAudit(fixture.core, database, {
      authBindingId: input.gateway.authBindingId,
      authContextRef: input.gateway.authContextRef,
      correlationId,
      principalId: fixture.core.manager.principalId,
      productRef,
      tenantId: fixture.core.tenantId,
    });
    for (const authorization of [setAuthorization, readAuthorization]) {
      const exchange = yield* fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
        where: { sourceJti: authorization.sourceJti },
      });
      expect(exchange).toBeUndefined();
    }
    const after = yield* fixture.core.evidence(database);
    expect(
      after.accesses
        .filter((row) => row.servingModuleKey === PARTY_MODULE_KEY)
        .every((row) => previousPartyReads.has(row.dataAccessEventId)),
    ).toBe(true);
    const coreReads = after.accesses.filter(
      (row) =>
        !previousCoreReads.has(row.dataAccessEventId) &&
        row.servingModuleKey === 'core.identity' &&
        row.outcome === 'allowed' &&
        row.outcomeCode === 'read_allowed',
    );
    expect(coreReads.length).toBeGreaterThanOrEqual(2);
    expect(coreReads.some((row) => row.legalEntityId === null)).toBe(true);
    expect(coreReads.some((row) => row.legalEntityId === fixture.core.legalEntityId)).toBe(true);
    expect(
      coreReads.every(
        (row) =>
          row.principalId === fixture.core.manager.principalId &&
          row.authBindingId === input.gateway.authBindingId &&
          row.authContextRef === Redacted.value(input.gateway.authContextRef) &&
          row.authMethod === 'api_key',
      ),
    ).toBe(true);
    expect(yield* party.child.isRunning).toBe(false);
    yield* Effect.logInfo('Native Legal Entity Manufacturer independent of stopped Party verified', {
      actualCoreReadAudits: coreReads.length,
      compositionRevision: input.gateway.revision,
      originalActorAndReferencePreserved: true,
      partyProcessStoppedAndUnreachable: true,
      partyProviderAuditRowsUnchangedForThisBranch: true,
      sourceJwtRelayExchangeAbsentForWriteAndReadback: true,
    });
    return yield* Effect.void;
  },
);

const issueNativeOriginalHumanKey = Effect.fn('ServerOwnerRelayNative.issueOriginalHumanKey')(
  function* issueNativeOriginalHumanKey(
    fixture: NativeShellUserFixture,
    database: NativeCoreDatabase,
    keys: Effect.Success<ReturnType<typeof makeApiKeyService>>,
    input: {
      readonly cookie: Redacted.Redacted;
      readonly sessionAuthContextRef: Redacted.Redacted;
      readonly workloadBindingId: string;
      readonly workloadPrincipalId: string;
    },
  ) {
    const client = yield* HttpClient.HttpClient;
    const crypto = yield* SecureRandom.SecureRandom;
    const personalIssue = yield* client.post(
      `${fixture.origin}${fixture.application.apiPrefix}/auth/identity/api-keys/self`,
      {
        body: yield* HttpBody.json({ name: 'Native original human' }),
        headers: {
          cookie: Redacted.value(input.cookie),
          'idempotency-key': yield* crypto.uuidV4(),
          origin: fixture.origin,
          'x-correlation-id': yield* crypto.uuidV4(),
        },
      },
    );
    yield* Effect.logInfo('Real original-human personal key HTTP result', { status: personalIssue.status });
    expect(personalIssue.status).toBe(200);
    const personalKey = yield* personalIssue.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.toCodecJson(ApiKeyIssueResponseSchema))),
      Effect.mapError(
        () => new PackagedOwnerStartupError({ reason: 'Personal key response failed its public JSON codec' }),
      ),
    );
    const personalProvider = yield* keys.verify(Redacted.value(personalKey.secret));
    const originalHuman = yield* fixture.resolver.resolveBetterAuthApiKey(personalProvider.providerKeyId);
    expect(originalHuman.principalId).toBe(fixture.core.manager.principalId);
    expect(originalHuman.principalId).not.toBe(input.workloadPrincipalId);
    expect(originalHuman.authBindingId).toBe(personalKey.authBindingId);
    expect(originalHuman.authBindingId).not.toBe(input.workloadBindingId);
    expect(originalHuman.tenantId).toBe(fixture.core.tenantId);
    const personalBinding = yield* database.query.principalAuthBindings.findFirst({
      where: { principalAuthBindingId: personalKey.authBindingId },
    });
    expect(personalBinding?.principalId).toBe(fixture.core.manager.principalId);
    expect(personalBinding?.subjectType).toBe('api_key');
    expect(personalBinding?.providerSubjectId).toBe(personalProvider.providerKeyId);
    expect(personalBinding?.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
    const personalAuthContextRef = Redacted.make(`better-auth-api-key:${personalProvider.providerKeyId}`);
    expect(Redacted.value(personalAuthContextRef)).not.toBe(Redacted.value(input.sessionAuthContextRef));
    const personalInvocation = yield* database.query.actionInvocations.findFirst({
      where: { actionKey: 'core.identity.bind-self-api-key', tenantId: fixture.core.tenantId },
    });
    expect(personalInvocation?.status).toBe('succeeded');
    expect(personalInvocation?.principalId).toBe(fixture.core.manager.principalId);
    expect(personalInvocation?.authContextRef).toBe(Redacted.value(input.sessionAuthContextRef));
    yield* Effect.logInfo('Original human personal key independently verified', {
      actorUnchanged: true,
      bindingDistinctFromWorkload: true,
      sessionOnlyProvisionsThePersonalKey: true,
    });

    return { personalAuthContextRef, personalKey };
  },
);

const observePostalAddFailure = (error: Effect.Error<ReturnType<typeof executeAddSavedAddressWithAuthorization>>) =>
  Schema.is(OutsideRelayProblemSchema)(error)
    ? Effect.logInfo('Native saved-address Add public failure', {
        code: error.code,
        status: error.status,
        title: error.title,
        type: error.type,
      })
    : Effect.logInfo('Native saved-address Add failure', { declaredProblem: false });

const relayNativeServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom, Digest.layerWebCrypto);

it.live('starts the real packaged Shell, exposes its compiled contract and API prefix, and terminates its child', () =>
  Effect.gen(function* packagedShellStartup() {
    let startedChild: ChildProcessHandle | undefined;
    const result = yield* Effect.exit(
      Effect.scoped(
        Effect.gen(function* checkPackagedShell() {
          const fixture = yield* startPackagedApplication({ appId: 'shell-super-app', relativeDirectory: '.' });
          startedChild = fixture.child;
          yield* Effect.logInfo('Packaged Shell child ready', {
            origin: fixture.origin,
            pid: fixture.child.pid,
            sourceRevision: fixture.compiled.sourceRevision,
          });
          expect(yield* fixture.child.isRunning).toBe(true);
          const client = yield* HttpClient.HttpClient;
          const contractResponse = yield* client.get(`${fixture.origin}${ONTOS_SHELL_RUNTIME_CONTRACT_PATH}`);
          const contractBody = yield* contractResponse.json;
          yield* Effect.logInfo('Packaged Shell contract HTTP observation', {
            array: Schema.is(Schema.Array(Schema.Unknown))(contractBody),
            null: contractBody === null,
            object: Schema.is(Schema.Struct({}))(contractBody),
            origin: fixture.origin,
            status: contractResponse.status,
            string: Schema.is(Schema.String)(contractBody),
          });
          expect(contractResponse.status).toBe(200);
          const contract = yield* Schema.decodeUnknownEffect(OntosShellRuntimeContractSchema)(contractBody);
          expect(contract.deployment).toEqual({ appId: 'shell-super-app', buildMarker: fixture.compiled.buildMarker });
          const sessionResponse = yield* client.get(`${fixture.origin}${fixture.apiPrefix}/auth/session`);
          yield* Effect.logInfo('Packaged Shell API prefix observation', { status: sessionResponse.status });
          expect(sessionResponse.status).toBe(200);
          const session = yield* sessionResponse.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(CurrentSessionSchema)),
          );
          expect(session).toEqual({ state: 'anonymous' });
        }),
      ),
    );
    if (startedChild !== undefined) {
      const running = yield* startedChild.isRunning;
      yield* Effect.logInfo('Packaged Shell scoped child release', { pid: startedChild.pid, running });
      expect(running).toBe(false);
    }
    if (Exit.isFailure(result)) {
      yield* Effect.failCause(result.cause);
    }
  }).pipe(
    Effect.timeout('25 seconds'),
    Effect.provide(Layer.mergeAll(relayNativeServices, NodeHttpClient.layerNodeHttp)),
  ),
);

it.live('starts the real packaged Party receiver, serves its contract and refuses an unauthenticated public read', () =>
  Effect.gen(function* packagedPartyStartup() {
    let startedChild: ChildProcessHandle | undefined;
    const result = yield* Effect.exit(
      Effect.scoped(
        Effect.gen(function* checkPackagedParty() {
          const fixture = yield* startPackagedApplication({
            appId: 'party-registry',
            relativeDirectory: '../../verticals/party-registry',
          });
          startedChild = fixture.child;
          expect(yield* fixture.child.isRunning).toBe(true);
          const client = yield* HttpClient.HttpClient;
          const contractResponse = yield* client.get(`${fixture.origin}${ONTOS_MODULE_CONTRACT_PATH}`);
          expect(contractResponse.status).toBe(200);
          const contract = yield* contractResponse.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)),
          );
          expect(contract.deployment).toEqual({ appId: 'party-registry', buildMarker: fixture.compiled.buildMarker });
          expect(contract.manifest.module.id).toBe('party.registry');
          expect(fixture.apiPrefix).toBe('/party-registry-api');
          const failure = yield* Effect.flip(
            executePartyContactPointDetailWithAuthorization(
              {
                contactPointRef: {
                  moduleId: 'party.registry',
                  resourceId: '60000000-0000-4000-8000-000000000001',
                  resourceType: 'party.registry.party-contact-point',
                  tenantId: '50000000-0000-4000-8000-000000000001',
                },
              },
              '',
              'packaged-party-startup',
              { baseUrl: `${fixture.origin}${fixture.apiPrefix}` },
            ),
          );
          const problem = yield* Schema.decodeUnknownEffect(PartyContactPointDetailAuthenticationProblemSchema)(
            failure,
          );
          expect(problem.status).toBe(401);
          yield* Effect.logInfo('Packaged Party HTTP observations', {
            apiPrefix: fixture.apiPrefix,
            authenticationStatus: problem.status,
            buildMarker: fixture.compiled.buildMarker,
            contractStatus: contractResponse.status,
            origin: fixture.origin,
            pid: fixture.child.pid,
            sourceRevision: fixture.compiled.sourceRevision,
          });
        }),
      ),
    );
    if (startedChild !== undefined) {
      const running = yield* startedChild.isRunning;
      yield* Effect.logInfo('Packaged Party scoped child release', { pid: startedChild.pid, running });
      expect(running).toBe(false);
    }
    if (Exit.isFailure(result)) {
      yield* Effect.failCause(result.cause);
    }
  }).pipe(
    Effect.timeout('25 seconds'),
    Effect.provide(Layer.mergeAll(relayNativeServices, NodeHttpClient.layerNodeHttp)),
  ),
);

it.live(
  'starts the real packaged Catalog receiver, serves its contract and refuses an unauthenticated public read',
  () =>
    Effect.gen(function* packagedCatalogStartup() {
      let startedChild: ChildProcessHandle | undefined;
      const result = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* checkPackagedCatalog() {
            const fixture = yield* startPackagedApplication({
              appId: 'catalog',
              relativeDirectory: '../../verticals/catalog',
            });
            startedChild = fixture.child;
            expect(yield* fixture.child.isRunning).toBe(true);
            const client = yield* HttpClient.HttpClient;
            const contractResponse = yield* client.get(`${fixture.origin}${ONTOS_MODULE_CONTRACT_PATH}`);
            expect(contractResponse.status).toBe(200);
            const contract = yield* contractResponse.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)),
            );
            expect(contract.deployment).toEqual({ appId: 'catalog', buildMarker: fixture.compiled.buildMarker });
            expect(contract.manifest.module.id).toBe('commerce.catalog');
            expect(fixture.apiPrefix).toBe('/catalog-api');
            const body = yield* HttpBody.json({
              locale: 'en',
              productRef: {
                moduleId: 'commerce.catalog',
                resourceId: '60000000-0000-4000-8000-000000000001',
                resourceType: 'commerce.catalog.product',
                tenantId: '50000000-0000-4000-8000-000000000001',
              },
            });
            // This path is declared by the packaged public shared/apis/product-detail.js contract.
            const response = yield* client.post(`${fixture.origin}${fixture.apiPrefix}/reads/product-detail`, {
              body,
              headers: { 'x-correlation-id': 'packaged-catalog-startup' },
            });
            expect(response.status).toBe(401);
            const problem = yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(CatalogProductAuthenticationProblemSchema)),
            );
            yield* Effect.logInfo('Packaged Catalog HTTP observations', {
              apiPrefix: fixture.apiPrefix,
              authenticationStatus: problem.status,
              buildMarker: fixture.compiled.buildMarker,
              contractStatus: contractResponse.status,
              origin: fixture.origin,
              pid: fixture.child.pid,
              sourceRevision: fixture.compiled.sourceRevision,
            });
          }),
        ),
      );
      if (startedChild !== undefined) {
        const running = yield* startedChild.isRunning;
        yield* Effect.logInfo('Packaged Catalog scoped child release', { pid: startedChild.pid, running });
        expect(running).toBe(false);
      }
      if (Exit.isFailure(result)) {
        yield* Effect.failCause(result.cause);
      }
    }).pipe(
      Effect.timeout('25 seconds'),
      Effect.provide(Layer.mergeAll(relayNativeServices, NodeHttpClient.layerNodeHttp)),
    ),
);

it.live(
  'connects role-separated local databases and provisions the real public Core and Spice fixture',
  () =>
    Effect.gen(function* connectedCoreSpiceFixture() {
      let fixtureClosed = false;
      const recordFixtureClosed = Effect.sync(() => {
        fixtureClosed = true;
      });
      yield* Effect.scoped(
        Effect.gen(function* checkConnectedCoreSpiceFixture() {
          const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
          expect(connections.runtime.user).toBe('ontos_runtime');
          expect(connections.admin.user).not.toBe(connections.runtime.user);
          const runtime = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) });
          const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) });
          const runtimeRoles = yield* runtime`select current_user::text as role`;
          const adminRoles = yield* admin`select current_user::text as role`;
          expect(runtimeRoles).toEqual([{ role: 'ontos_runtime' }]);
          expect(adminRoles).toEqual([{ role: connections.admin.user }]);
          const crypto = yield* SecureRandom.SecureRandom;
          const privateSecret = Redacted.make(yield* crypto.uuidV4());
          const auth = yield* parseAuthConfig({
            BETTER_AUTH_SECRET: Redacted.value(privateSecret),
            BETTER_AUTH_URL: 'http://localhost:3020',
            DATABASE_URL: connections.runtime.connectionString,
            NODE_ENV: 'production',
          });
          expect(auth.baseUrl).toBe('http://localhost:3020');
          expect(auth.secureCookies).toBe(true);
          const fixture = yield* Effect.acquireRelease(
            makeLiveOperationFixture({
              actionKeys: ['core.identity.create-non-human-principal', 'core.identity.bind-managed-api-key'],
              adminConnectionString: Redacted.make(connections.admin.connectionString),
              authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
              // Seed-only fixture configuration; no authority is published and fixture.layer is never provided.
              compositionRevision: 'a'.repeat(64),
              moduleKeys: ['party.registry', 'commerce.catalog'],
              runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
            }),
            (value) => value.close().pipe(Effect.andThen(recordFixtureClosed), Effect.orDie),
          );
          const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
          const tenant = yield* database.query.tenants.findFirst({ where: { tenantId: fixture.tenantId } });
          expect(tenant?.status).toBe('active');
          const manager = yield* database.query.principals.findFirst({
            where: { principalId: fixture.manager.principalId },
          });
          expect(manager?.tenantId).toBe(fixture.tenantId);
          expect(manager?.kind).toBe('human');
          expect(manager?.status).toBe('active');
          const binding = yield* database.query.principalAuthBindings.findFirst({
            where: { principalAuthBindingId: fixture.manager.authBindingId },
          });
          expect(binding?.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
          expect(binding?.providerSubjectId).toBe(fixture.manager.authBindingId);
          expect(binding?.subjectType).toBe('user');
          const modules = yield* database.query.tenantModuleStates.findMany({ where: { tenantId: fixture.tenantId } });
          expect(modules).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ moduleKey: 'party.registry', state: 'active' }),
              expect.objectContaining({ moduleKey: 'commerce.catalog', state: 'active' }),
            ]),
          );
          yield* Effect.logInfo('Real local Core and Spice fixture connections verified', {
            adminRole: connections.admin.user,
            authenticationNamespaceId: fixture.manager.authenticationNamespaceId,
            catalogEnabled: true,
            principalCount: 3,
            runtimeRole: connections.runtime.user,
            spiceRelationshipWriteSucceeded: true,
            tenantId: fixture.tenantId,
          });
        }),
      );
      expect(fixtureClosed).toBe(true);
      yield* Effect.logInfo('Real Core and Spice fixture resources closed', { fixtureClosed });
    }).pipe(Effect.timeout('45 seconds'), Effect.provide(Layer.mergeAll(relayNativeServices, Reactivity.layer))),
  // Internal deadline plus the file's 30 s shutdown margin; without it Rstest's 30 s project default
  // would kill this scenario before its own 45 s deadline could ever report a cause.
  75_000,
);

it.live(
  'signs a real Core-bound user into the actual packaged Shell and reads its authenticated session',
  () =>
    Effect.gen(function* packagedShellUserAuthentication() {
      let startedChild: ChildProcessHandle | undefined;
      const result = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* checkPackagedShellUserAuthentication() {
            const fixture = yield* makePackagedShellUserFixture();
            startedChild = fixture.application.child;
            const client = yield* HttpClient.HttpClient;
            const body = yield* HttpBody.json({ email: fixture.email, password: Redacted.value(fixture.password) });
            const response = yield* client.post(`${fixture.origin}${fixture.application.apiPrefix}/auth/sign-in`, {
              body,
              headers: { origin: fixture.origin },
            });
            if (response.status !== 200) {
              const failureBody = yield* response.text;
              const diagnostic = [
                failureBody,
                ...fixture.application.diagnostics.map((line) => Redacted.value(line)),
              ].join('\n');
              const categories = [
                'ConfigError',
                'DatabaseConfigError',
                'Service not found',
                'Cannot find module',
                'ERR_MODULE_NOT_FOUND',
                'ReferenceError',
                'TypeError',
                'ENOENT',
                'UNAUTHENTICATED',
                'PERMISSION_DENIED',
              ].filter((category) => diagnostic.includes(category));
              const keys = [
                ...new Set(
                  [
                    ...diagnostic.matchAll(
                      /\b(?:APP_ENV_PATH|(?:BETTER_AUTH|DATABASE|SHELL_GATEWAY|ONTOS_GATEWAY|SPICEDB|ULTRAMODERN|ONTOS_APPLICATION|ONTOS_COMPOSITION)[A-Z0-9_]*)\b/gu,
                    ),
                  ].map((match) => match[0]),
                ),
              ];
              const missingServices = [
                ...diagnostic.matchAll(
                  /(?:Service not found|Cannot find module|No such service):?\s*['"]?(?<name>[@A-Za-z0-9_/.#-]+)/gu,
                ),
              ].map((match) => match.groups?.['name']);
              yield* Effect.logInfo('Sanitized packaged sign-in failure diagnostic', {
                bodyLength: failureBody.length,
                categories,
                childDiagnosticLines: fixture.application.diagnostics.length,
                keys,
                missingServices,
                status: response.status,
              });
            }
            expect(response.status).toBe(200);
            const signedIn = yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(SignInResponseSchema)),
            );
            expect(signedIn.identity.principalId).toBe(fixture.core.manager.principalId);
            expect(signedIn.identity.tenantId).toBe(fixture.core.tenantId);
            expect(Cookies.isEmpty(response.cookies)).toBe(false);
            const cookie = Redacted.make(Cookies.toCookieHeader(response.cookies));
            const current = yield* client.get(`${fixture.origin}${fixture.application.apiPrefix}/auth/session`, {
              headers: { cookie: Redacted.value(cookie), origin: fixture.origin },
            });
            expect(current.status).toBe(200);
            const currentSession = yield* current.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(CurrentSessionSchema)),
            );
            const authenticated = yield* Schema.decodeUnknownEffect(AuthenticatedSessionSchema)(currentSession);
            expect(authenticated.identity.principalId).toBe(fixture.core.manager.principalId);
            expect(authenticated.identity.tenantId).toBe(fixture.core.tenantId);
            expect(authenticated.identity.legalEntityId).toBe(fixture.core.legalEntityId);
            const resolved = yield* fixture.resolver.resolveBetterAuthUserForTenant(
              fixture.core.manager.authBindingId,
              fixture.core.tenantId,
            );
            expect(resolved.authBindingId).toBe(fixture.core.manager.authBindingId);
            expect(resolved.principalId).toBe(fixture.core.manager.principalId);
            const sessions = yield* fixture.persistence.executor.query.session.findMany({
              columns: { activeLegalEntityId: true, activeTenantId: true, id: true, userId: true },
              where: { userId: fixture.core.manager.authBindingId },
            });
            expect(sessions).toHaveLength(1);
            const [persisted] = sessions;
            expect(persisted?.userId).toBe(fixture.core.manager.authBindingId);
            expect(persisted?.activeTenantId).toBe(fixture.core.tenantId);
            expect(persisted?.activeLegalEntityId).toBe(fixture.core.legalEntityId);
            expect(persisted?.id).not.toBe(fixture.core.manager.authBindingId);
            yield* Effect.logInfo('Packaged Shell real authenticated user verified', {
              actualSessionReferenceDiffersFromSyntheticFixture: true,
              authenticatedSessionStatus: current.status,
              coreBindingMatches: true,
              legalEntityMatches: true,
              realSessionCount: sessions.length,
              signInStatus: response.status,
              sourceRevision: fixture.application.compiled.sourceRevision,
            });
          }),
        ),
      );
      if (startedChild !== undefined) {
        const running = yield* startedChild.isRunning;
        expect(running).toBe(false);
        yield* Effect.logInfo('Authenticated packaged Shell scoped child release', { running });
      }
      if (Exit.isFailure(result)) {
        yield* Effect.failCause(result.cause);
      }
    }).pipe(
      Effect.timeout('45 seconds'),
      Effect.provide(
        Layer.mergeAll(
          relayNativeServices,
          NodeHttpClient.layerNodeHttp,
          Reactivity.layer,
          makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT),
        ),
      ),
    ),
  // Internal deadline plus the file's 30 s shutdown margin; without it Rstest's 30 s project default
  // would kill this scenario before its own 45 s deadline could ever report a cause.
  75_000,
);

it.live(
  'derives and publishes real Shell Party Catalog Composition with matching native HTTP and Core authority',
  () =>
    Effect.gen(function* realPackagedComposition() {
      const children: ChildProcessHandle[] = [];
      const result = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* publishRealPackagedComposition() {
            let encoded: string | null = null;
            const source = yield* startNativeHttpServer((request) => {
              if (new URL(request.url).pathname !== '/active') {
                return Promise.resolve(new Response(null, { status: 404 }));
              }
              if (encoded === null) {
                return Promise.resolve(new Response(null, { status: 503 }));
              }
              return Promise.resolve(
                new Response(encoded, { headers: { 'content-type': 'application/json' }, status: 200 }),
              );
            });
            const compositionUrl = `${source.origin}/active`;
            const shell = yield* startPackagedApplication({
              appId: 'shell-super-app',
              compositionUrl,
              relativeDirectory: '.',
            });
            children.push(shell.child);
            const party = yield* startPackagedApplication({
              appId: 'party-registry',
              compositionUrl,
              relativeDirectory: '../../verticals/party-registry',
            });
            children.push(party.child);
            const catalog = yield* startPackagedApplication({
              appId: 'catalog',
              compositionUrl,
              relativeDirectory: '../../verticals/catalog',
            });
            children.push(catalog.child);
            const client = yield* HttpClient.HttpClient;
            const observe = Effect.fn('ServerOwnerRelayNative.observeCompositionArtifact')(
              function* observeCompositionArtifact(url: string) {
                const response = yield* client.get(url, { headers: { 'cache-control': 'no-cache' } });
                expect(response.status).toBe(200);
                return { bytes: new Uint8Array(yield* response.arrayBuffer), url };
              },
            );
            const snapshot = yield* deriveActiveApplicationCompositionSnapshot({
              environment: 'development',
              modules: [
                {
                  appId: 'party-registry',
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${party.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${party.origin}/mf-manifest.json`),
                },
                {
                  appId: 'catalog',
                  backend: { baseUrl: `${catalog.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${catalog.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${catalog.origin}/mf-manifest.json`),
                },
              ],
              observedAt: yield* DateTime.now,
              shell: {
                federationManifest: yield* observe(`${shell.origin}/mf-manifest.json`),
                runtimeContract: yield* observe(`${shell.origin}${ONTOS_SHELL_RUNTIME_CONTRACT_PATH}`),
              },
              validity: Duration.minutes(15),
            });
            const approved = yield* validateActiveApplicationCompositionSnapshot(snapshot);
            const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) });
            const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
            yield* database.transaction(
              Effect.fn('ServerOwnerRelayNative.drainPreviousAuthority')(function* drainPreviousAuthority(transaction) {
                yield* lockApplicationCompositionPublication(transaction);
                const previous = yield* transaction.query.applicationCompositionAuthority.findFirst({
                  where: { authorityKey: 'active' },
                });
                if (previous !== undefined && previous.revision !== approved.composition.revision) {
                  yield* closeApplicationCompositionDurableAdmission(transaction, previous.revision);
                  yield* drainApplicationCompositionAuthority(transaction, previous.revision);
                }
              }),
            );
            yield* publishTestApplicationCompositionAuthority(database, approved);
            encoded = yield* encodeActiveApplicationCompositionSnapshot(approved);
            const response = yield* client.get(compositionUrl);
            expect(response.status).toBe(200);
            const received = yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ActiveApplicationCompositionSnapshotSchema)),
            );
            const current = yield* validateActiveApplicationCompositionSnapshot(received);
            expect(current.composition.revision).toBe(approved.composition.revision);
            expect(current.composition.shell.deployment).toEqual({
              appId: 'shell-super-app',
              buildMarker: shell.compiled.buildMarker,
            });
            expect(current.composition.modules).toHaveLength(2);
            expect(current.composition.modules).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'party-registry', buildMarker: party.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                }),
                expect.objectContaining({
                  backend: { baseUrl: `${catalog.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'catalog', buildMarker: catalog.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                }),
              ]),
            );
            const runtime = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) });
            const runtimeDatabase = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
            const authority = yield* runtimeDatabase.query.applicationCompositionAuthority.findFirst({
              where: { authorityKey: 'active' },
            });
            expect(authority?.revision).toBe(current.composition.revision);
            expect(authority?.phase).toBe('active');
            expect(authority?.durableWorkAdmission).toBe('open');
            yield* Effect.logInfo('Real packaged Composition publication verified', {
              browserModules: current.composition.modules.length,
              currentAuthorityRevision: authority?.revision,
              httpStatus: response.status,
              revision: current.composition.revision,
              shellBuildMarker: shell.compiled.buildMarker,
              sourceRevision: shell.compiled.sourceRevision,
            });
          }),
        ),
      );
      for (const child of children) {
        expect(yield* child.isRunning).toBe(false);
      }
      yield* Effect.logInfo('Real Composition packaged children stopped', { count: children.length });
      if (Exit.isFailure(result)) {
        yield* Effect.failCause(result.cause);
      }
    }).pipe(
      Effect.timeout('60 seconds'),
      Effect.provide(
        Layer.mergeAll(
          relayNativeServices,
          NodeHttpClient.layerNodeHttp,
          Reactivity.layer,
          makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT),
        ),
      ),
    ),
  // Internal deadline plus the file's 30 s shutdown margin; without it Rstest's 30 s project default
  // would kill this scenario before its own 60 s deadline could ever report a cause.
  90_000,
);

it.live(
  'provisions a module credential through the platform, bound to the module principal and issued by no person',
  () =>
    Effect.gen(function* realManagedServiceCredential() {
      const children: ChildProcessHandle[] = [];
      const result = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* issueRealManagedServiceCredential() {
            let encoded: string | null = null;
            const source = yield* startNativeHttpServer((request) => {
              if (new URL(request.url).pathname !== '/active') {
                return Promise.resolve(new Response(null, { status: 404 }));
              }
              if (encoded === null) {
                return Promise.resolve(new Response(null, { status: 503 }));
              }
              return Promise.resolve(
                new Response(encoded, { headers: { 'content-type': 'application/json' }, status: 200 }),
              );
            });
            const compositionUrl = `${source.origin}/active`;
            const fixture = yield* makePackagedShellUserFixture(compositionUrl);
            const shell = fixture.application;
            children.push(shell.child);
            const party = yield* startPackagedApplication({
              appId: 'party-registry',
              compositionUrl,
              relativeDirectory: '../../verticals/party-registry',
            });
            children.push(party.child);
            const catalog = yield* startPackagedApplication({
              appId: 'catalog',
              compositionUrl,
              relativeDirectory: '../../verticals/catalog',
            });
            children.push(catalog.child);
            const client = yield* HttpClient.HttpClient;
            const observe = Effect.fn('ServerOwnerRelayNative.observeCompositionArtifact')(
              function* observeCompositionArtifact(url: string) {
                const response = yield* client.get(url, { headers: { 'cache-control': 'no-cache' } });
                expect(response.status).toBe(200);
                return { bytes: new Uint8Array(yield* response.arrayBuffer), url };
              },
            );
            const snapshot = yield* deriveActiveApplicationCompositionSnapshot({
              environment: 'development',
              modules: [
                {
                  appId: 'party-registry',
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${party.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${party.origin}/mf-manifest.json`),
                },
                {
                  appId: 'catalog',
                  backend: { baseUrl: `${catalog.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${catalog.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${catalog.origin}/mf-manifest.json`),
                },
              ],
              observedAt: yield* DateTime.now,
              shell: {
                federationManifest: yield* observe(`${shell.origin}/mf-manifest.json`),
                runtimeContract: yield* observe(`${shell.origin}${ONTOS_SHELL_RUNTIME_CONTRACT_PATH}`),
              },
              validity: Duration.minutes(15),
            });
            const approved = yield* validateActiveApplicationCompositionSnapshot(snapshot);
            const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) });
            const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
            yield* database.transaction(
              Effect.fn('ServerOwnerRelayNative.drainPreviousAuthority')(function* drainPreviousAuthority(transaction) {
                yield* lockApplicationCompositionPublication(transaction);
                const previous = yield* transaction.query.applicationCompositionAuthority.findFirst({
                  where: { authorityKey: 'active' },
                });
                if (previous !== undefined && previous.revision !== approved.composition.revision) {
                  yield* closeApplicationCompositionDurableAdmission(transaction, previous.revision);
                  yield* drainApplicationCompositionAuthority(transaction, previous.revision);
                }
              }),
            );
            yield* publishTestApplicationCompositionAuthority(database, approved);
            encoded = yield* encodeActiveApplicationCompositionSnapshot(approved);
            const response = yield* client.get(compositionUrl);
            expect(response.status).toBe(200);
            const received = yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ActiveApplicationCompositionSnapshotSchema)),
            );
            const current = yield* validateActiveApplicationCompositionSnapshot(received);
            expect(current.composition.revision).toBe(approved.composition.revision);
            expect(current.composition.shell.deployment).toEqual({
              appId: 'shell-super-app',
              buildMarker: shell.compiled.buildMarker,
            });
            expect(current.composition.modules).toHaveLength(2);
            expect(current.composition.modules).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'party-registry', buildMarker: party.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                }),
                expect.objectContaining({
                  backend: { baseUrl: `${catalog.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'catalog', buildMarker: catalog.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                }),
              ]),
            );
            const runtime = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) });
            const runtimeDatabase = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
            const authority = yield* runtimeDatabase.query.applicationCompositionAuthority.findFirst({
              where: { authorityKey: 'active' },
            });
            expect(authority?.revision).toBe(current.composition.revision);
            expect(authority?.phase).toBe('active');
            expect(authority?.durableWorkAdmission).toBe('open');

            yield* grantNativeIdentityAdministration(fixture.core);
            const signIn = yield* client.post(`${fixture.origin}${shell.apiPrefix}/auth/sign-in`, {
              body: yield* HttpBody.json({ email: fixture.email, password: Redacted.value(fixture.password) }),
              headers: { origin: fixture.origin },
            });
            expect(signIn.status).toBe(200);
            const cookie = Redacted.make(Cookies.toCookieHeader(signIn.cookies));
            const sessionResponse = yield* client.get(`${fixture.origin}${shell.apiPrefix}/auth/session`, {
              headers: { cookie: Redacted.value(cookie), origin: fixture.origin },
            });
            expect(sessionResponse.status).toBe(200);
            const sessionView = yield* sessionResponse.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(AuthenticatedSessionSchema)),
            );
            expect(sessionView.identity.principalId).toBe(fixture.core.manager.principalId);
            const realSession = yield* fixture.persistence.executor.query.session.findFirst({
              columns: { id: true },
              where: { userId: fixture.core.manager.authBindingId },
            });
            if (realSession === undefined) {
              return yield* new PackagedOwnerStartupError({ reason: 'Actual manager session was not persisted' });
            }
            const realAuthContextRef = `better-auth-session:${realSession.id}`;
            expect(realAuthContextRef).not.toBe(fixture.core.manager.authContextRef);
            yield* assertPlatformPrincipalStatusRefused({
              admin,
              apiPrefix: shell.apiPrefix,
              cookie,
              database,
              fixture,
            });
            yield* assertDelegatedRefusalsBeforeBinding({ composition: current, database, fixture });
            // The module credential, provisioned by the platform exactly as on every boot; no person issues it.
            const issued = yield* provisionSourceModuleCredential({
              appId: 'catalog',
              // Attested for the release the Shell serves.
              composition: current,
              configuration: fixture.configuration,
              database,
              persistence: fixture.persistence,
            });
            const { serviceId } = issued;
            expect(serviceId).not.toBe(fixture.core.manager.principalId);
            const keys = yield* makeApiKeyService().pipe(
              Effect.provideService(AuthConfig, fixture.configuration),
              Effect.provideService(AuthDatabase, fixture.persistence),
            );
            const provider = yield* keys.verify(Redacted.value(issued.secret));
            const service = yield* fixture.resolver.resolveBetterAuthApiKey(provider.providerKeyId);
            expect(service.principalId).toBe(serviceId);
            expect(service.authBindingId).toBe(issued.authBindingId);
            expect(service.principalKind).toBe('service');
            expect(service.tenantId).toBe(PLATFORM_TENANT.tenantId);
            expect(fixture.resolver.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
            const binding = yield* database.query.principalAuthBindings.findFirst({
              where: { principalAuthBindingId: issued.authBindingId },
            });
            expect(binding?.principalId).toBe(serviceId);
            expect(binding?.subjectType).toBe('api_key');
            expect(binding?.providerSubjectId).toBe(provider.providerKeyId);
            expect(binding?.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
            const identityActionCount = yield* assertPlatformIssuedModuleCredential(database, {
              appId: 'catalog',
              serviceId,
              tenantId: fixture.core.tenantId,
            });
            yield* Effect.logInfo('Real managed service credential independently verified', {
              actionCount: identityActionCount,
              compositionRevision: approved.composition.revision,
              namespaceMatches: true,
              originalActorPreservedInCanonicalActions: true,
              serviceDistinctFromActor: true,
            });
            return yield* Effect.void;
          }),
        ),
      );
      for (const child of children) {
        expect(yield* child.isRunning).toBe(false);
      }
      if (Exit.isFailure(result)) {
        yield* Effect.failCause(result.cause);
      }
    }).pipe(
      Effect.timeout('60 seconds'),
      Effect.provide(
        Layer.mergeAll(
          relayNativeServices,
          NodeHttpClient.layerNodeHttp,
          Reactivity.layer,
          makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT),
        ),
      ),
    ),
  // Internal deadline plus the file's 30 s shutdown margin; without it Rstest's 30 s project default
  // would kill this scenario before its own 60 s deadline could ever report a cause.
  90_000,
);

it.live(
  'completes the real Catalog to Party Manufacturer happy path and provider permission controls with the original authenticated actor',
  () =>
    Effect.gen(function* realManufacturerHappyPath() {
      const children: ChildProcessHandle[] = [];
      const result = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* completeRealManufacturerHappyPath() {
            const signingKeyPair = yield* Effect.tryPromise(() =>
              generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
            );
            const signingCrypto = yield* SecureRandom.SecureRandom;
            const signingKid = `native-${yield* signingCrypto.uuidV4()}`;
            const privateJwk = yield* Effect.tryPromise(() => exportJWK(signingKeyPair.privateKey));
            const publicJwk = yield* Effect.tryPromise(() => exportJWK(signingKeyPair.publicKey));
            const gatewayMaterial = {
              privateJwk: Redacted.make(JSON.stringify({ ...privateJwk, alg: 'EdDSA', kid: signingKid, use: 'sig' })),
              publicJwks: JSON.stringify({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: signingKid, use: 'sig' }] }),
            };
            let encoded: string | null = null;
            const source = yield* startNativeHttpServer((request) => {
              if (new URL(request.url).pathname !== '/active') {
                return Promise.resolve(new Response(null, { status: 404 }));
              }
              if (encoded === null) {
                return Promise.resolve(new Response(null, { status: 503 }));
              }
              return Promise.resolve(
                new Response(encoded, { headers: { 'content-type': 'application/json' }, status: 200 }),
              );
            });
            const compositionUrl = `${source.origin}/active`;
            const fixture = yield* makePackagedShellUserFixture(
              compositionUrl,
              [
                'core.identity.bind-self-api-key',
                'core.identity.set-self-api-key-binding-status',
                'party.registry.create-party',
                'party.registry.resolve-duplicate-candidate-create',
                'commerce.catalog.create-product',
                'commerce.catalog.set-product-manufacturer',
              ],
              gatewayMaterial,
              // A Legal Entity manufacturer is read through Core's own identity Read, so the Tenant installs it.
              ['party.registry', 'commerce.catalog', 'core.identity'],
              [partyReadCapability],
            );
            yield* Effect.logInfo('Native Manufacturer setup phase', { phase: 'initial-shell-fixture-returned' });
            // The original actor's Party read is a role of its own, so the provider controls below can end it.
            const partyRead = yield* (yield* makeTestTenantRoleAccess({
              ...fixture.access,
              principalId: fixture.core.manager.principalId,
              tenantId: fixture.core.tenantId,
            })).capabilityRole([partyReadCapability]);
            yield* partyRead.grant();
            const cleanupConnections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            yield* Effect.logInfo('Native Manufacturer setup phase', { phase: 'cleanup-config-loaded' });
            const releaseDisposableManufacturerQueue = Effect.fn(
              'ServerOwnerRelayNative.releaseDisposableManufacturerQueue',
            )(function* releaseDisposableManufacturerQueue() {
              yield* Effect.logInfo('Disposable Manufacturer queue release started', {
                tenantId: fixture.core.tenantId,
              });
              const cleanupAdmin = yield* PgClient.make({
                url: Redacted.make(cleanupConnections.admin.connectionString),
              });
              const cleanupDatabase = yield* testCoreDatabase.pipe(
                Effect.provideService(PgClient.PgClient, cleanupAdmin),
              );
              yield* deleteTestCoreOutbox(cleanupAdmin, fixture.core.tenantId);
              const remaining = yield* cleanupDatabase.query.outboxMessages.findMany({
                where: { tenantId: fixture.core.tenantId },
              });
              expect(remaining).toHaveLength(0);
              yield* Effect.logInfo('Disposable Manufacturer fixture dispatch queue released', {
                queueCount: 0,
                tenantId: fixture.core.tenantId,
              });
            });
            // Receivers stop before this fresh scoped cleanup; canonical/domain/access evidence remains retained.
            yield* Effect.addFinalizer(() =>
              releaseDisposableManufacturerQueue().pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.orDie),
            );
            yield* Effect.logInfo('Native Manufacturer setup phase', { phase: 'cleanup-finalizer-registered' });

            const shell = fixture.application;
            children.push(shell.child);
            const party = yield* startPackagedApplication({
              appId: 'party-registry',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/party-registry',
            });
            children.push(party.child);
            const catalog = yield* startPackagedApplication({
              appId: 'catalog',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/catalog',
            });
            children.push(catalog.child);
            const client = yield* HttpClient.HttpClient;
            const observe = Effect.fn('ServerOwnerRelayNative.observeCompositionArtifact')(
              function* observeCompositionArtifact(url: string) {
                yield* Effect.logInfo('Native Manufacturer artifact observation', { phase: 'request', url });
                const response = yield* client
                  .get(url, { headers: { 'cache-control': 'no-cache' } })
                  .pipe(Effect.timeout('10 seconds'));
                yield* Effect.logInfo('Native Manufacturer artifact observation', {
                  phase: 'headers',
                  status: response.status,
                  url,
                });
                expect(response.status).toBe(200);
                const bytes = new Uint8Array(yield* response.arrayBuffer.pipe(Effect.timeout('10 seconds')));
                yield* Effect.logInfo('Native Manufacturer artifact observation', {
                  byteCount: bytes.length,
                  phase: 'body',
                  url,
                });
                return { bytes, url };
              },
            );
            const snapshot = yield* deriveActiveApplicationCompositionSnapshot({
              environment: 'development',
              modules: [
                {
                  appId: 'party-registry',
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${party.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${party.origin}/mf-manifest.json`),
                },
                {
                  appId: 'catalog',
                  backend: { baseUrl: `${catalog.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${catalog.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${catalog.origin}/mf-manifest.json`),
                },
              ],
              observedAt: yield* DateTime.now,
              shell: {
                federationManifest: yield* observe(`${shell.origin}/mf-manifest.json`),
                runtimeContract: yield* observe(`${shell.origin}${ONTOS_SHELL_RUNTIME_CONTRACT_PATH}`),
              },
              validity: Duration.minutes(15),
            });
            yield* Effect.logInfo('Native Manufacturer setup phase', { phase: 'snapshot-derived' });
            const approved = yield* validateActiveApplicationCompositionSnapshot(snapshot);
            yield* Effect.logInfo('Native Manufacturer setup phase', { phase: 'snapshot-validated' });
            const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) });
            const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
            yield* Effect.logInfo('Native Manufacturer setup phase', { phase: 'authority-publication-start' });
            yield* database
              .transaction(
                Effect.fn('ServerOwnerRelayNative.drainPreviousAuthority')(
                  function* drainPreviousAuthority(transaction) {
                    yield* lockApplicationCompositionPublication(transaction);
                    const previous = yield* transaction.query.applicationCompositionAuthority.findFirst({
                      where: { authorityKey: 'active' },
                    });
                    if (previous !== undefined && previous.revision !== approved.composition.revision) {
                      if (
                        previous.phase !== 'active' &&
                        !(previous.phase === 'draining' && previous.durableWorkAdmission === 'closed')
                      ) {
                        return yield* new PackagedOwnerStartupError({
                          reason:
                            'Previous fixture authority is outside the supported active or closed-draining lifecycle states',
                        });
                      }
                      if (previous.phase === 'active') {
                        yield* closeApplicationCompositionDurableAdmission(transaction, previous.revision);
                      }
                      yield* drainApplicationCompositionAuthority(transaction, previous.revision);
                    }
                    return yield* Effect.void;
                  },
                ),
              )
              .pipe(
                Effect.tapError((error) =>
                  Schema.is(ApplicationCompositionAuthorityError)(error)
                    ? Effect.logInfo('Declared native Composition lifecycle failure before cleanup', {
                        code: error.code,
                        reason: error.reason,
                      })
                    : Effect.logInfo('Native Composition lifecycle failure before cleanup', {
                        declaredAuthorityError: false,
                      }),
                ),
              );
            yield* Effect.logInfo('Native Manufacturer setup phase', { phase: 'previous-authority-drained' });
            yield* publishTestApplicationCompositionAuthority(database, approved).pipe(
              Effect.tapError((error) =>
                Schema.is(ApplicationCompositionAuthorityError)(error)
                  ? Effect.logInfo('Declared native Composition lifecycle failure before cleanup', {
                      code: error.code,
                      reason: error.reason,
                    })
                  : Effect.logInfo('Native Composition lifecycle failure before cleanup', {
                      declaredAuthorityError: false,
                    }),
              ),
            );
            yield* Effect.logInfo('Native Manufacturer setup phase', { phase: 'authority-published' });
            encoded = yield* encodeActiveApplicationCompositionSnapshot(approved);
            const response = yield* client.get(compositionUrl);
            expect(response.status).toBe(200);
            const received = yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ActiveApplicationCompositionSnapshotSchema)),
            );
            const current = yield* validateActiveApplicationCompositionSnapshot(received);
            yield* provisionFixtureStaffSearch({
              principalId: fixture.core.manager.principalId,
              runtimeConnectionString: fixture.access.writerConnectionString,
              snapshot: current,
              tenantId: fixture.core.tenantId,
            });
            expect(current.composition.revision).toBe(approved.composition.revision);
            expect(current.composition.shell.deployment).toEqual({
              appId: 'shell-super-app',
              buildMarker: shell.compiled.buildMarker,
            });
            expect(current.composition.modules).toHaveLength(2);
            expect(current.composition.modules).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'party-registry', buildMarker: party.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                }),
                expect.objectContaining({
                  backend: { baseUrl: `${catalog.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'catalog', buildMarker: catalog.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                }),
              ]),
            );
            const runtime = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) });
            const runtimeDatabase = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
            const authority = yield* runtimeDatabase.query.applicationCompositionAuthority.findFirst({
              where: { authorityKey: 'active' },
            });
            expect(authority?.revision).toBe(current.composition.revision);
            expect(authority?.phase).toBe('active');
            expect(authority?.durableWorkAdmission).toBe('open');

            yield* grantNativeIdentityAdministration(fixture.core);
            const crypto = yield* SecureRandom.SecureRandom;
            const signIn = yield* client.post(`${fixture.origin}${shell.apiPrefix}/auth/sign-in`, {
              body: yield* HttpBody.json({ email: fixture.email, password: Redacted.value(fixture.password) }),
              headers: { origin: fixture.origin },
            });
            expect(signIn.status).toBe(200);
            const cookie = Redacted.make(Cookies.toCookieHeader(signIn.cookies));
            const sessionResponse = yield* client.get(`${fixture.origin}${shell.apiPrefix}/auth/session`, {
              headers: { cookie: Redacted.value(cookie), origin: fixture.origin },
            });
            expect(sessionResponse.status).toBe(200);
            const sessionView = yield* sessionResponse.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(AuthenticatedSessionSchema)),
            );
            expect(sessionView.identity.principalId).toBe(fixture.core.manager.principalId);
            const realSession = yield* fixture.persistence.executor.query.session.findFirst({
              columns: { id: true },
              where: { userId: fixture.core.manager.authBindingId },
            });
            if (realSession === undefined) {
              return yield* new PackagedOwnerStartupError({ reason: 'Actual manager session was not persisted' });
            }
            const realAuthContextRef = `better-auth-session:${realSession.id}`;
            expect(realAuthContextRef).not.toBe(fixture.core.manager.authContextRef);
            // The source module's credential, provisioned by the platform exactly as on every boot; no person issues it.
            const issued = yield* provisionSourceModuleCredential({
              appId: 'catalog',
              // Attested for the release the Shell serves.
              composition: current,
              configuration: fixture.configuration,
              database,
              persistence: fixture.persistence,
            });
            const { serviceId } = issued;
            expect(serviceId).not.toBe(fixture.core.manager.principalId);
            const keys = yield* makeApiKeyService().pipe(
              Effect.provideService(AuthConfig, fixture.configuration),
              Effect.provideService(AuthDatabase, fixture.persistence),
            );
            const provider = yield* keys.verify(Redacted.value(issued.secret));
            const service = yield* fixture.resolver.resolveBetterAuthApiKey(provider.providerKeyId);
            expect(service.principalId).toBe(serviceId);
            expect(service.authBindingId).toBe(issued.authBindingId);
            expect(service.tenantId).toBe(PLATFORM_TENANT.tenantId);
            expect(fixture.resolver.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
            const principal = yield* database.query.principals.findFirst({ where: { principalId: serviceId } });
            expect(
              Schema.is(
                Schema.Struct({
                  kind: Schema.Literal('service'),
                  status: Schema.Literal('active'),
                  tenantId: Schema.Literal(PLATFORM_TENANT.tenantId),
                }),
              )(principal),
            ).toBe(true);
            const binding = yield* database.query.principalAuthBindings.findFirst({
              where: { principalAuthBindingId: issued.authBindingId },
            });
            expect(binding?.principalId).toBe(serviceId);
            expect(
              Schema.is(
                Schema.Struct({ status: Schema.Literal('active'), tenantId: Schema.Literal(PLATFORM_TENANT.tenantId) }),
              )(binding),
            ).toBe(true);
            expect(binding?.subjectType).toBe('api_key');
            expect(binding?.providerSubjectId).toBe(provider.providerKeyId);
            expect(binding?.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
            const identityActionCount = yield* assertPlatformIssuedModuleCredential(database, {
              appId: 'catalog',
              serviceId,
              tenantId: fixture.core.tenantId,
            });
            yield* Effect.logInfo('Real managed service credential independently verified', {
              actionCount: identityActionCount,
              compositionRevision: approved.composition.revision,
              namespaceMatches: true,
              originalActorPreservedInCanonicalActions: true,
              serviceDistinctFromActor: true,
            });

            const { personalAuthContextRef, personalKey } = yield* issueNativeOriginalHumanKey(
              fixture,
              database,
              keys,
              {
                cookie,
                sessionAuthContextRef: Redacted.make(realAuthContextRef),
                workloadBindingId: issued.authBindingId,
                workloadPrincipalId: serviceId,
              },
            );

            expect(yield* shell.child.isRunning).toBe(true);
            yield* shell.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            expect(yield* shell.child.isRunning).toBe(false);
            const enrolledShell = yield* startPackagedApplication({
              appId: 'shell-super-app',
              authentication: fixture.authentication,
              compositionUrl,
              gateway: {
                issuer: fixture.origin,
                privateJwk: gatewayMaterial.privateJwk,
                publicJwks: gatewayMaterial.publicJwks,
              },
              relativeDirectory: '.',
            });
            children.push(enrolledShell.child);
            expect(enrolledShell.origin).toBe(shell.origin);
            expect(enrolledShell.compiled).toEqual(shell.compiled);
            expect(yield* catalog.child.isRunning).toBe(true);
            yield* catalog.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            expect(yield* catalog.child.isRunning).toBe(false);
            let enrolledCatalog = yield* startPackagedApplication({
              appId: 'catalog',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              port: Number(new URL(catalog.origin).port),
              relativeDirectory: '../../verticals/catalog',
              relaySource: { apiKey: issued.secret, shellBaseUrl: `${fixture.origin}/shell-super-app-api` },
            });
            children.push(enrolledCatalog.child);
            expect(enrolledCatalog.origin).toBe(catalog.origin);
            expect(enrolledCatalog.compiled).toEqual(catalog.compiled);
            yield* grantNativeCatalogModuleAccess(fixture.core);
            const partySeedAuthorizationInput: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0] = {
              apiKey: personalKey.secret,
              audience: 'party-registry',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: party.compiled.buildMarker,
              legalEntityId: fixture.core.legalEntityId,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            };
            const partyAuthorization = yield* issueNativeApiKeyGatewayAuthorization(partySeedAuthorizationInput);
            yield* Effect.logInfo('Native Manufacturer Party seed started', { phase: 'actual-public-party-create' });
            const createdParty = yield* createPartyWithAuthorization(
              {
                candidate: {
                  businessName: 'Native manufacturer organization',
                  evidenceRefs: ['native/manufacturer'],
                  officialIdentifiers: [{ identifierType: 'ICO', value: '27074358' }],
                  partyType: 'ORGANIZATION',
                  provenance: { method: 'DOCUMENT', source: 'native-manufacturer-proof' },
                  subjectEvidence: [
                    {
                      basis: 'REVIEWED_DOCUMENT',
                      evidenceRef: 'native/manufacturer',
                      kind: 'ACTOR_ATTESTATION',
                      observedSubject: 'ORGANIZATION',
                      statement: 'Reviewed this concrete external organization',
                      subjectKey: nativeManufacturerSubjectKey,
                    },
                  ],
                  validFrom: DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'),
                },
              },
              Redacted.value(partyAuthorization.authorization),
              {
                baseUrl: `${party.origin}${party.apiPrefix}`,
                compositionRevision: approved.composition.revision,
                correlationId: yield* crypto.uuidV4(),
                idempotencyKey: yield* crypto.uuidV4(),
              },
            );
            expect(createdParty.outcome).toBe('CREATED');
            if (createdParty.outcome !== 'CREATED') {
              return yield* new PackagedOwnerStartupError({ reason: 'Expected one Party after NO_MATCH' });
            }
            const { partyRef } = createdParty;
            const createAuthorization = yield* issueNativeApiKeyGatewayAuthorization({
              apiKey: personalKey.secret,
              audience: 'catalog',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: catalog.compiled.buildMarker,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            });
            const productResponse = yield* client.post(
              `${catalog.origin}${catalog.apiPrefix}/catalog/actions/create-product`,
              {
                body: yield* HttpBody.json({
                  classification: { kind: 'INDEPENDENT_PRODUCT' },
                  reason: 'Native manufacturer proof',
                }),
                headers: {
                  authorization: Redacted.value(createAuthorization.authorization),
                  'idempotency-key': yield* crypto.uuidV4(),
                  'x-correlation-id': yield* crypto.uuidV4(),
                  'x-ontos-composition-revision': approved.composition.revision,
                },
              },
            );
            yield* Effect.logInfo('Native Manufacturer Catalog product creation HTTP result', {
              status: productResponse.status,
            });
            if (productResponse.status !== 200) {
              yield* logCatalogActionProblem(productResponse, enrolledCatalog.diagnostics, 'create-product');
            }
            expect(productResponse.status).toBe(200);
            const productResult = yield* productResponse.json.pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.Struct({ product: Schema.Struct({ productRef: CoreSearchResourceRefSchema }) }),
                ),
              ),
            );
            const { productRef } = productResult.product;
            expect(productRef.moduleId).toBe('commerce.catalog');
            expect(productRef.resourceType).toBe('commerce.catalog.product');
            expect(productRef.tenantId).toBe(fixture.core.tenantId);
            yield* fixture.core.grantResourceAccess(productRef, fixture.core.manager.principalId, 'writer');
            yield* fixture.core.grantResourceAccess(productRef, fixture.core.manager.principalId, 'reader');
            const readsBefore = yield* database.query.dataAccessEvents.findMany({
              where: { servingModuleKey: PARTY_MODULE_KEY, tenantId: fixture.core.tenantId },
            });
            const previousReads = new Set(readsBefore.map((row) => row.dataAccessEventId));
            const relationId = yield* crypto.uuidV4();
            const setAuthorization = yield* issueNativeApiKeyGatewayAuthorization({
              apiKey: personalKey.secret,
              audience: 'catalog',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: catalog.compiled.buildMarker,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            });
            const setCorrelation = yield* crypto.uuidV4();
            const setResponse = yield* client.post(
              `${catalog.origin}${catalog.apiPrefix}/catalog/actions/set-product-manufacturer`,
              {
                body: yield* HttpBody.json({
                  effectivePeriod: {},
                  evidenceRefs: ['native/manufacturer'],
                  reason: 'Manufacturer identity verified through Party',
                  relationId,
                  subject: productRef,
                  target: { kind: 'PARTY', partyRef },
                }),
                headers: {
                  authorization: Redacted.value(setAuthorization.authorization),
                  'idempotency-key': yield* crypto.uuidV4(),
                  'x-correlation-id': setCorrelation,
                  'x-ontos-composition-revision': approved.composition.revision,
                },
              },
            );
            yield* Effect.logInfo('Native Manufacturer real server adapter HTTP result', {
              status: setResponse.status,
            });
            const sourceExchange = yield* fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
              where: { sourceJti: setAuthorization.sourceJti },
            });
            yield* Effect.logInfo('Native Manufacturer relay stage evidence', {
              sourceExchangeRecorded: sourceExchange !== undefined,
            });
            if (setResponse.status !== 200) {
              yield* logCatalogActionProblem(
                setResponse,
                [...enrolledCatalog.diagnostics, ...enrolledShell.diagnostics],
                'set-product-manufacturer',
              );
              yield* diagnoseOutsideManufacturerTransaction({
                compositionRevision: approved.composition.revision,
                explicitPartyScope: {
                  apiKey: personalKey.secret,
                  authBindingId: personalKey.authBindingId,
                  authContextRef: personalAuthContextRef,
                  buildMarker: party.compiled.buildMarker,
                  database,
                  legalEntityId: fixture.core.legalEntityId,
                  principalId: fixture.core.manager.principalId,
                  publicKey: signingKeyPair.publicKey,
                },
                partyRef,
                requestCorrelation: setCorrelation,
                shellOrigin: fixture.origin,
                sourceAssertion: setAuthorization.sourceAssertion,
                sourceWorkloadApiKey: issued.secret,
              }).pipe(Effect.timeout('20 seconds'));
            }

            expect(setResponse.status).toBe(200);
            const mutation = yield* setResponse.json.pipe(
              Effect.flatMap(
                Schema.decodeUnknownEffect(
                  Schema.Struct({
                    relationId: CoreSearchResourceRefSchema.fields.resourceId,
                    revision: Schema.Literal(1),
                    subject: CoreSearchResourceRefSchema,
                  }),
                ),
              ),
            );
            expect(mutation.relationId).toBe(relationId);
            expect(mutation.subject).toEqual(productRef);
            const readAuthorization = yield* issueNativeApiKeyGatewayAuthorization({
              apiKey: personalKey.secret,
              audience: 'catalog',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: catalog.compiled.buildMarker,
              legalEntityId: fixture.core.legalEntityId,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            });
            const readResponse = yield* client.post(
              `${catalog.origin}${catalog.apiPrefix}/reads/manufacturer-relation-current`,
              {
                body: yield* HttpBody.json({ subject: productRef }),
                headers: {
                  authorization: Redacted.value(readAuthorization.authorization),
                  'x-correlation-id': yield* crypto.uuidV4(),
                  'x-ontos-composition-revision': approved.composition.revision,
                },
              },
            );
            if (readResponse.status !== 200) {
              yield* logCatalogActionProblem(
                readResponse,
                enrolledCatalog.diagnostics,
                'manufacturer-relation-current',
              );
            }
            expect(readResponse.status).toBe(200);
            const relationView = yield* readResponse.json;
            expect(relationView).toMatchObject({
              claim: {
                evidenceRefs: ['native/manufacturer'],
                relationId,
                revision: 1,
                subject: productRef,
                target: { kind: 'PARTY', partyRef },
              },
              owner: { canonicalTarget: { kind: 'PARTY', partyRef }, kind: 'PARTY', state: 'CURRENT' },
            });
            yield* assertNativeManufacturerMutationAudit(fixture.core, database, {
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              correlationId: setCorrelation,
              principalId: fixture.core.manager.principalId,
              productRef,
              tenantId: fixture.core.tenantId,
            });
            expect(sourceExchange).toBeDefined();
            const readsAfter = yield* database.query.dataAccessEvents.findMany({
              where: { servingModuleKey: PARTY_MODULE_KEY, tenantId: fixture.core.tenantId },
            });
            const providerReads = readsAfter.filter(
              (row) =>
                !previousReads.has(row.dataAccessEventId) &&
                row.outcomeCode === 'read_allowed' &&
                row.outcome === 'allowed',
            );
            expect(providerReads.length).toBeGreaterThan(0);
            expect(providerReads.every((row) => row.principalId !== serviceId)).toBe(true);
            expect(providerReads.some((row) => row.legalEntityId === null)).toBe(true);
            expect(providerReads.some((row) => row.legalEntityId === fixture.core.legalEntityId)).toBe(true);
            expect(
              providerReads.every(
                (row) =>
                  row.principalId === fixture.core.manager.principalId &&
                  row.authBindingId === personalKey.authBindingId &&
                  row.authContextRef === Redacted.value(personalAuthContextRef) &&
                  row.authMethod === 'api_key',
              ),
            ).toBe(true);
            yield* Effect.logInfo('Native Manufacturer happy path verified', {
              actualProviderReadAuditRows: providerReads.length,
              catalogSourceDurablyGrantRedeemed: false,
              compositionRevision: approved.composition.revision,
              defaultServerFactoryAndGovernedPartyDestinationUsed: true,
              originalActorAuthMethod: 'api_key',
              originalActorPreserved: true,
              originalPersonalKeyReferencePreserved: true,
              partyReaderServicePrincipalDenied: true,
              sameOriginsAfterEnrolledRestarts: true,
            });
            yield* assertNativeRelayHttpSecurity({
              database,
              fixture,
              gateway: {
                apiKey: personalKey.secret,
                audience: 'catalog',
                authBindingId: personalKey.authBindingId,
                authContextRef: personalAuthContextRef,
                buildMarker: catalog.compiled.buildMarker,
                origin: fixture.origin,
                principalId: fixture.core.manager.principalId,
                publicKey: signingKeyPair.publicKey,
                revision: approved.composition.revision,
              },
              partyBuildMarker: party.compiled.buildMarker,
              privateKey: signingKeyPair.privateKey,
              signingKid,
              source: setAuthorization,
              workloadKey: issued.secret,
            });
            // The source workload is a module credential: it acts only through the delegated endpoint, never
            // with a gateway context of its own.
            const serviceIssuance = yield* Effect.flip(
              issueApiKeyGatewayContext(
                { audience: 'party-registry', compositionRevision: approved.composition.revision },
                {
                  apiKey: issued.secret,
                  baseUrl: `${fixture.origin}/shell-super-app-api`,
                  requestCorrelation: yield* crypto.uuidV4(),
                },
              ),
            );
            expect(Schema.is(Schema.Struct({ status: Schema.Literal(403) }))(serviceIssuance)).toBe(true);
            yield* Effect.scoped(
              Effect.gen(function* deniedManufacturerAttempt() {
                // Restore the original actor's Party read even if the denied-request assertion fails.
                yield* Effect.addFinalizer(() => partyRead.grant());
                yield* partyRead.revoke();
                const beforeDenial = yield* fixture.core.evidence(database);
                const previousAccesses = new Set(beforeDenial.accesses.map((row) => row.dataAccessEventId));
                const deniedAuthorization = yield* issueNativeApiKeyGatewayAuthorization({
                  apiKey: personalKey.secret,
                  audience: 'catalog',
                  authBindingId: personalKey.authBindingId,
                  authContextRef: personalAuthContextRef,
                  buildMarker: catalog.compiled.buildMarker,
                  origin: fixture.origin,
                  principalId: fixture.core.manager.principalId,
                  publicKey: signingKeyPair.publicKey,
                  revision: approved.composition.revision,
                });
                const deniedCorrelation = yield* crypto.uuidV4();
                const deniedResponse = yield* client.post(
                  `${catalog.origin}${catalog.apiPrefix}/catalog/actions/set-product-manufacturer`,
                  {
                    body: yield* HttpBody.json({
                      effectivePeriod: {},
                      evidenceRefs: ['native/manufacturer'],
                      reason: 'Current provider permission control',
                      relationId,
                      subject: productRef,
                      target: { kind: 'PARTY', partyRef },
                    }),
                    headers: {
                      authorization: Redacted.value(deniedAuthorization.authorization),
                      'idempotency-key': yield* crypto.uuidV4(),
                      'x-correlation-id': deniedCorrelation,
                      'x-ontos-composition-revision': approved.composition.revision,
                    },
                  },
                );
                const deniedBody = yield* deniedResponse.json;
                if (Schema.is(OutsideRelayProblemSchema)(deniedBody)) {
                  yield* Effect.logInfo('Native Manufacturer current permission public outcome', {
                    code: deniedBody.code,
                    status: deniedResponse.status,
                    title: deniedBody.title,
                    type: deniedBody.type,
                  });
                }
                expect(deniedResponse.status).toBe(403);
                expect(Schema.is(CatalogManufacturerForbiddenProblemSchema)(deniedBody)).toBe(true);
                const deniedEvidence = yield* fixture.core.evidence(database);
                const deniedInvocation = deniedEvidence.invocations.find(
                  (row) =>
                    row.actionKey === 'commerce.catalog.set-product-manufacturer' &&
                    row.correlationId === deniedCorrelation,
                );
                expect(deniedInvocation?.principalId).toBe(fixture.core.manager.principalId);
                expect(deniedInvocation?.principalId).not.toBe(serviceId);
                expect(deniedInvocation?.tenantId).toBe(fixture.core.tenantId);
                expect(deniedInvocation?.legalEntityId).toBeNull();
                expect(deniedInvocation?.authBindingId).toBe(personalKey.authBindingId);
                expect(deniedInvocation?.authContextRef).toBe(Redacted.value(personalAuthContextRef));
                expect(deniedInvocation?.authMethod).toBe('api_key');
                expect(deniedInvocation?.status).not.toBe('succeeded');
                expect(
                  deniedEvidence.audits.some(
                    (row) =>
                      row.actionInvocationId === deniedInvocation?.actionInvocationId &&
                      row.eventType === 'action.executed',
                  ),
                ).toBe(false);
                const providerDenials = deniedEvidence.accesses.filter(
                  (row) =>
                    !previousAccesses.has(row.dataAccessEventId) &&
                    row.servingModuleKey === PARTY_MODULE_KEY &&
                    row.outcome === 'denied',
                );
                expect(providerDenials).toHaveLength(1);
                for (const denial of providerDenials) {
                  expect(denial.principalId).toBe(fixture.core.manager.principalId);
                  expect(denial.principalId).not.toBe(serviceId);
                  expect(denial.authBindingId).toBe(personalKey.authBindingId);
                  expect(denial.authContextRef).toBe(Redacted.value(personalAuthContextRef));
                  expect(denial.authMethod).toBe('api_key');
                  expect(denial.tenantId).toBe(fixture.core.tenantId);
                  expect(denial.legalEntityId).toBeNull();
                }
                yield* Effect.logInfo('Native Manufacturer current permission denial verified', {
                  actualCanonicalStatus: deniedInvocation?.status,
                  originalActorPreserved: true,
                  providerDeniedAuditRows: providerDenials.length,
                  sourceWorkloadNeverSubstituted: true,
                });
                return yield* Effect.void;
              }),
            );
            const restoredAuthorization = yield* issueNativeApiKeyGatewayAuthorization({
              apiKey: personalKey.secret,
              audience: 'catalog',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: catalog.compiled.buildMarker,
              legalEntityId: fixture.core.legalEntityId,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            });
            const unchangedResponse = yield* client.post(
              `${catalog.origin}${catalog.apiPrefix}/reads/manufacturer-relation-current`,
              {
                body: yield* HttpBody.json({ subject: productRef }),
                headers: {
                  authorization: Redacted.value(restoredAuthorization.authorization),
                  'x-correlation-id': yield* crypto.uuidV4(),
                  'x-ontos-composition-revision': approved.composition.revision,
                },
              },
            );
            if (unchangedResponse.status !== 200) {
              yield* logCatalogActionProblem(
                unchangedResponse,
                enrolledCatalog.diagnostics,
                'manufacturer-relation-current',
              );
            }
            expect(unchangedResponse.status).toBe(200);
            expect(yield* unchangedResponse.json).toMatchObject({
              claim: {
                evidenceRefs: ['native/manufacturer'],
                relationId,
                revision: 1,
                subject: productRef,
                target: { kind: 'PARTY', partyRef },
              },
              owner: { canonicalTarget: { kind: 'PARTY', partyRef }, kind: 'PARTY', state: 'CURRENT' },
            });
            yield* Effect.logInfo('Native Manufacturer provider revocation controls verified', {
              endedPartyReadDeniedOriginalActor: true,
              savedRelationAndRevisionUnchangedAfterRestoringOriginalGrants: true,
              sourceWorkloadOwnGatewayContextRefused: true,
            });

            // The same build with no key handed over: served by the owners process, which claims its store copy but gets
            // no key on the channel, its delegated call fails closed with the reason; no environment variable can stand
            // in. Then it is served again with its key, as before, for the controls below.
            yield* enrolledCatalog.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            const keylessCatalog = yield* startPackagedApplication({
              appId: 'catalog',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/catalog',
            });
            children.push(keylessCatalog.child);
            expect(keylessCatalog.origin).toBe(catalog.origin);
            const keylessAuthorization = yield* issueNativeApiKeyGatewayAuthorization({
              apiKey: personalKey.secret,
              audience: 'catalog',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: catalog.compiled.buildMarker,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            });
            const keyless = yield* client.post(
              `${keylessCatalog.origin}${keylessCatalog.apiPrefix}/catalog/actions/set-product-manufacturer`,
              {
                body: yield* HttpBody.json({
                  effectivePeriod: {},
                  evidenceRefs: ['native/manufacturer'],
                  reason: 'Manufacturer identity verified through Party without a module credential',
                  relationId: yield* crypto.uuidV4(),
                  subject: productRef,
                  target: { kind: 'PARTY', partyRef },
                }),
                headers: {
                  authorization: Redacted.value(keylessAuthorization.authorization),
                  'idempotency-key': yield* crypto.uuidV4(),
                  'x-correlation-id': yield* crypto.uuidV4(),
                  'x-ontos-composition-revision': approved.composition.revision,
                },
              },
            );
            expect(keyless.status).not.toBe(200);
            expect(
              keylessCatalog.diagnostics.some((line) =>
                Redacted.value(line).includes('No module credential of catalog in this process'),
              ),
            ).toBe(true);
            yield* keylessCatalog.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            enrolledCatalog = yield* startPackagedApplication({
              appId: 'catalog',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/catalog',
              relaySource: { apiKey: issued.secret, shellBaseUrl: `${fixture.origin}/shell-super-app-api` },
            });
            children.push(enrolledCatalog.child);

            yield* assertNativeLegalEntityWithPartyStopped({
              catalog: enrolledCatalog,
              database,
              fixture,
              gateway: {
                apiKey: personalKey.secret,
                authBindingId: personalKey.authBindingId,
                authContextRef: personalAuthContextRef,
                origin: fixture.origin,
                publicKey: signingKeyPair.publicKey,
                revision: approved.composition.revision,
              },
              party,
            });
            yield* assertNativeManufacturerOutageAndOriginalKeyRevocation({
              catalog: enrolledCatalog,
              children,
              compositionUrl,
              cookie,
              database,
              fixture,
              gateway: {
                apiKey: personalKey.secret,
                audience: 'catalog',
                authBindingId: personalKey.authBindingId,
                authContextRef: personalAuthContextRef,
                buildMarker: catalog.compiled.buildMarker,
                origin: fixture.origin,
                principalId: fixture.core.manager.principalId,
                publicKey: signingKeyPair.publicKey,
                revision: approved.composition.revision,
              },
              party,
              partyRef,
              productRef,
              publicJwks: gatewayMaterial.publicJwks,
              relationId,
              workloadKey: issued.secret,
            });

            return yield* Effect.void;
          }),
        ),
      );
      for (const child of children) {
        expect(yield* child.isRunning).toBe(false);
      }
      if (Exit.isFailure(result)) {
        yield* Effect.failCause(result.cause).pipe(Effect.mapError(reportableOwnerFailure));
      }
    }).pipe(
      Effect.timeout('120 seconds'),
      Effect.provide(
        Layer.mergeAll(
          relayNativeServices,
          NodeHttpClient.layerNodeHttp,
          Reactivity.layer,
          makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT),
        ),
      ),
    ),
  150_000,
);

it.live(
  'completes the real CCC Guest attribution through Party with the original authenticated actor',
  () =>
    Effect.gen(function* realGuestAttribution() {
      const children: ChildProcessHandle[] = [];
      const result = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* completeRealGuestAttribution() {
            const signingKeyPair = yield* Effect.tryPromise(() =>
              generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
            );
            const signingCrypto = yield* SecureRandom.SecureRandom;
            const signingKid = `native-${yield* signingCrypto.uuidV4()}`;
            const privateJwk = yield* Effect.tryPromise(() => exportJWK(signingKeyPair.privateKey));
            const publicJwk = yield* Effect.tryPromise(() => exportJWK(signingKeyPair.publicKey));
            const gatewayMaterial = {
              privateJwk: Redacted.make(JSON.stringify({ ...privateJwk, alg: 'EdDSA', kid: signingKid, use: 'sig' })),
              publicJwks: JSON.stringify({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: signingKid, use: 'sig' }] }),
            };
            let encoded: string | null = null;
            const source = yield* startNativeHttpServer((request) => {
              if (new URL(request.url).pathname !== '/active') {
                return Promise.resolve(new Response(null, { status: 404 }));
              }
              if (encoded === null) {
                return Promise.resolve(new Response(null, { status: 503 }));
              }
              return Promise.resolve(
                new Response(encoded, { headers: { 'content-type': 'application/json' }, status: 200 }),
              );
            });
            const compositionUrl = `${source.origin}/active`;
            const fixture = yield* makePackagedShellUserFixture(
              compositionUrl,
              [
                'core.identity.bind-self-api-key',
                'party.registry.create-party',
                'party.registry.resolve-duplicate-candidate-create',
                'commerce.customer-context.attribute-guest-retail-customer',
              ],
              gatewayMaterial,
              ['party.registry', 'commerce.customer-context'],
            );
            yield* Effect.logInfo('Native Guest setup phase', { phase: 'initial-shell-fixture-returned' });
            const cleanupConnections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            yield* Effect.logInfo('Native Guest setup phase', { phase: 'cleanup-config-loaded' });
            const releaseDisposableGuestQueue = Effect.fn('ServerOwnerRelayNative.releaseDisposableGuestQueue')(
              function* releaseDisposableGuestQueue() {
                yield* Effect.logInfo('Disposable Guest queue release started', {
                  tenantId: fixture.core.tenantId,
                });
                const cleanupAdmin = yield* PgClient.make({
                  url: Redacted.make(cleanupConnections.admin.connectionString),
                });
                const cleanupDatabase = yield* testCoreDatabase.pipe(
                  Effect.provideService(PgClient.PgClient, cleanupAdmin),
                );
                yield* deleteTestCoreOutbox(cleanupAdmin, fixture.core.tenantId);
                const remaining = yield* cleanupDatabase.query.outboxMessages.findMany({
                  where: { tenantId: fixture.core.tenantId },
                });
                expect(remaining).toHaveLength(0);
                yield* Effect.logInfo('Disposable Guest fixture dispatch queue released', {
                  queueCount: 0,
                  tenantId: fixture.core.tenantId,
                });
              },
            );
            // Receivers stop before this fresh scoped cleanup; canonical/domain/access evidence remains retained.
            yield* Effect.addFinalizer(() =>
              releaseDisposableGuestQueue().pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.orDie),
            );
            yield* Effect.logInfo('Native Guest setup phase', { phase: 'cleanup-finalizer-registered' });

            const shell = fixture.application;
            children.push(shell.child);
            const party = yield* startPackagedApplication({
              appId: 'party-registry',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/party-registry',
            });
            children.push(party.child);
            const customerContext = yield* startPackagedApplication({
              appId: 'commerce-customer-context',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/commerce-customer-context',
            });
            children.push(customerContext.child);
            const client = yield* HttpClient.HttpClient;
            const observe = Effect.fn('ServerOwnerRelayNative.observeCompositionArtifact')(
              function* observeCompositionArtifact(url: string) {
                yield* Effect.logInfo('Native Guest artifact observation', { phase: 'request', url });
                const response = yield* client
                  .get(url, { headers: { 'cache-control': 'no-cache' } })
                  .pipe(Effect.timeout('10 seconds'));
                yield* Effect.logInfo('Native Guest artifact observation', {
                  phase: 'headers',
                  status: response.status,
                  url,
                });
                expect(response.status).toBe(200);
                const bytes = new Uint8Array(yield* response.arrayBuffer.pipe(Effect.timeout('10 seconds')));
                yield* Effect.logInfo('Native Guest artifact observation', {
                  byteCount: bytes.length,
                  phase: 'body',
                  url,
                });
                return { bytes, url };
              },
            );
            const snapshot = yield* deriveActiveApplicationCompositionSnapshot({
              environment: 'development',
              modules: [
                {
                  appId: 'party-registry',
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${party.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${party.origin}/mf-manifest.json`),
                },
                {
                  appId: 'commerce-customer-context',
                  backend: { baseUrl: `${customerContext.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${customerContext.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                },
              ],
              observedAt: yield* DateTime.now,
              shell: {
                federationManifest: yield* observe(`${shell.origin}/mf-manifest.json`),
                runtimeContract: yield* observe(`${shell.origin}${ONTOS_SHELL_RUNTIME_CONTRACT_PATH}`),
              },
              validity: Duration.minutes(15),
            });
            yield* Effect.logInfo('Native Guest setup phase', { phase: 'snapshot-derived' });
            const approved = yield* validateActiveApplicationCompositionSnapshot(snapshot);
            yield* Effect.logInfo('Native Guest setup phase', { phase: 'snapshot-validated' });
            const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) });
            const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
            yield* Effect.logInfo('Native Guest setup phase', { phase: 'authority-publication-start' });
            yield* database
              .transaction(
                Effect.fn('ServerOwnerRelayNative.drainPreviousAuthority')(
                  function* drainPreviousAuthority(transaction) {
                    yield* lockApplicationCompositionPublication(transaction);
                    const previous = yield* transaction.query.applicationCompositionAuthority.findFirst({
                      where: { authorityKey: 'active' },
                    });
                    if (previous !== undefined && previous.revision !== approved.composition.revision) {
                      if (
                        previous.phase !== 'active' &&
                        !(previous.phase === 'draining' && previous.durableWorkAdmission === 'closed')
                      ) {
                        return yield* new PackagedOwnerStartupError({
                          reason:
                            'Previous fixture authority is outside the supported active or closed-draining lifecycle states',
                        });
                      }
                      if (previous.phase === 'active') {
                        yield* closeApplicationCompositionDurableAdmission(transaction, previous.revision);
                      }
                      yield* drainApplicationCompositionAuthority(transaction, previous.revision);
                    }
                    return yield* Effect.void;
                  },
                ),
              )
              .pipe(
                Effect.tapError((error) =>
                  Schema.is(ApplicationCompositionAuthorityError)(error)
                    ? Effect.logInfo('Declared native Composition lifecycle failure before cleanup', {
                        code: error.code,
                        reason: error.reason,
                      })
                    : Effect.logInfo('Native Composition lifecycle failure before cleanup', {
                        declaredAuthorityError: false,
                      }),
                ),
              );
            yield* Effect.logInfo('Native Guest setup phase', { phase: 'previous-authority-drained' });
            yield* publishTestApplicationCompositionAuthority(database, approved).pipe(
              Effect.tapError((error) =>
                Schema.is(ApplicationCompositionAuthorityError)(error)
                  ? Effect.logInfo('Declared native Composition lifecycle failure before cleanup', {
                      code: error.code,
                      reason: error.reason,
                    })
                  : Effect.logInfo('Native Composition lifecycle failure before cleanup', {
                      declaredAuthorityError: false,
                    }),
              ),
            );
            yield* Effect.logInfo('Native Guest setup phase', { phase: 'authority-published' });
            encoded = yield* encodeActiveApplicationCompositionSnapshot(approved);
            const response = yield* client.get(compositionUrl);
            expect(response.status).toBe(200);
            const received = yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ActiveApplicationCompositionSnapshotSchema)),
            );
            const current = yield* validateActiveApplicationCompositionSnapshot(received);
            yield* provisionFixtureStaffSearch({
              principalId: fixture.core.manager.principalId,
              runtimeConnectionString: fixture.access.writerConnectionString,
              snapshot: current,
              tenantId: fixture.core.tenantId,
            });
            expect(current.composition.revision).toBe(approved.composition.revision);
            expect(current.composition.shell.deployment).toEqual({
              appId: 'shell-super-app',
              buildMarker: shell.compiled.buildMarker,
            });
            expect(current.composition.modules).toHaveLength(2);
            expect(current.composition.modules).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'party-registry', buildMarker: party.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                }),
                expect.objectContaining({
                  backend: { baseUrl: `${customerContext.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'commerce-customer-context', buildMarker: customerContext.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'server' }),
                }),
              ]),
            );
            const runtime = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) });
            const runtimeDatabase = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
            const authority = yield* runtimeDatabase.query.applicationCompositionAuthority.findFirst({
              where: { authorityKey: 'active' },
            });
            expect(authority?.revision).toBe(current.composition.revision);
            expect(authority?.phase).toBe('active');
            expect(authority?.durableWorkAdmission).toBe('open');

            yield* grantNativeIdentityAdministration(fixture.core);
            const crypto = yield* SecureRandom.SecureRandom;
            const signIn = yield* client.post(`${fixture.origin}${shell.apiPrefix}/auth/sign-in`, {
              body: yield* HttpBody.json({ email: fixture.email, password: Redacted.value(fixture.password) }),
              headers: { origin: fixture.origin },
            });
            expect(signIn.status).toBe(200);
            const cookie = Redacted.make(Cookies.toCookieHeader(signIn.cookies));
            const sessionResponse = yield* client.get(`${fixture.origin}${shell.apiPrefix}/auth/session`, {
              headers: { cookie: Redacted.value(cookie), origin: fixture.origin },
            });
            expect(sessionResponse.status).toBe(200);
            const sessionView = yield* sessionResponse.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(AuthenticatedSessionSchema)),
            );
            expect(sessionView.identity.principalId).toBe(fixture.core.manager.principalId);
            const realSession = yield* fixture.persistence.executor.query.session.findFirst({
              columns: { id: true },
              where: { userId: fixture.core.manager.authBindingId },
            });
            if (realSession === undefined) {
              return yield* new PackagedOwnerStartupError({ reason: 'Actual manager session was not persisted' });
            }
            const realAuthContextRef = `better-auth-session:${realSession.id}`;
            expect(realAuthContextRef).not.toBe(fixture.core.manager.authContextRef);
            // The source module's credential, provisioned by the platform exactly as on every boot; no person issues it.
            const issued = yield* provisionSourceModuleCredential({
              appId: 'commerce-customer-context',
              // Attested for the release the Shell serves.
              composition: current,
              configuration: fixture.configuration,
              database,
              persistence: fixture.persistence,
            });
            const { serviceId } = issued;
            expect(serviceId).not.toBe(fixture.core.manager.principalId);
            const keys = yield* makeApiKeyService().pipe(
              Effect.provideService(AuthConfig, fixture.configuration),
              Effect.provideService(AuthDatabase, fixture.persistence),
            );
            const provider = yield* keys.verify(Redacted.value(issued.secret));
            const service = yield* fixture.resolver.resolveBetterAuthApiKey(provider.providerKeyId);
            expect(service.principalId).toBe(serviceId);
            expect(service.authBindingId).toBe(issued.authBindingId);
            expect(service.tenantId).toBe(PLATFORM_TENANT.tenantId);
            expect(fixture.resolver.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
            const principal = yield* database.query.principals.findFirst({ where: { principalId: serviceId } });
            expect(
              Schema.is(
                Schema.Struct({
                  kind: Schema.Literal('service'),
                  status: Schema.Literal('active'),
                  tenantId: Schema.Literal(PLATFORM_TENANT.tenantId),
                }),
              )(principal),
            ).toBe(true);
            const binding = yield* database.query.principalAuthBindings.findFirst({
              where: { principalAuthBindingId: issued.authBindingId },
            });
            expect(binding?.principalId).toBe(serviceId);
            expect(
              Schema.is(
                Schema.Struct({ status: Schema.Literal('active'), tenantId: Schema.Literal(PLATFORM_TENANT.tenantId) }),
              )(binding),
            ).toBe(true);
            expect(binding?.subjectType).toBe('api_key');
            expect(binding?.providerSubjectId).toBe(provider.providerKeyId);
            expect(binding?.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
            const identityActionCount = yield* assertPlatformIssuedModuleCredential(database, {
              appId: 'commerce-customer-context',
              serviceId,
              tenantId: fixture.core.tenantId,
            });
            yield* Effect.logInfo('Real managed service credential independently verified', {
              actionCount: identityActionCount,
              compositionRevision: approved.composition.revision,
              namespaceMatches: true,
              originalActorPreservedInCanonicalActions: true,
              serviceDistinctFromActor: true,
            });

            const { personalAuthContextRef, personalKey } = yield* issueNativeOriginalHumanKey(
              fixture,
              database,
              keys,
              {
                cookie,
                sessionAuthContextRef: Redacted.make(realAuthContextRef),
                workloadBindingId: issued.authBindingId,
                workloadPrincipalId: serviceId,
              },
            );

            expect(yield* shell.child.isRunning).toBe(true);
            yield* shell.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            expect(yield* shell.child.isRunning).toBe(false);
            const enrolledShell = yield* startPackagedApplication({
              appId: 'shell-super-app',
              authentication: fixture.authentication,
              compositionUrl,
              gateway: {
                issuer: fixture.origin,
                privateJwk: gatewayMaterial.privateJwk,
                publicJwks: gatewayMaterial.publicJwks,
              },
              relativeDirectory: '.',
            });
            children.push(enrolledShell.child);
            expect(enrolledShell.origin).toBe(shell.origin);
            expect(enrolledShell.compiled).toEqual(shell.compiled);
            expect(yield* customerContext.child.isRunning).toBe(true);
            yield* customerContext.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            expect(yield* customerContext.child.isRunning).toBe(false);
            const enrolledCustomerContext = yield* startPackagedApplication({
              appId: 'commerce-customer-context',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              port: Number(new URL(customerContext.origin).port),
              relativeDirectory: '../../verticals/commerce-customer-context',
              relaySource: { apiKey: issued.secret, shellBaseUrl: `${fixture.origin}/shell-super-app-api` },
            });
            children.push(enrolledCustomerContext.child);
            expect(enrolledCustomerContext.origin).toBe(customerContext.origin);
            expect(enrolledCustomerContext.compiled).toEqual(customerContext.compiled);

            yield* grantNativeCatalogModuleAccess(fixture.core, 'commerce.customer-context');
            const guestEvidenceRef = `native/guest/${yield* crypto.uuidV4()}`;
            const correlationRoot = yield* crypto.uuidV4();
            const sellingLegalEntityRef: Parameters<
              typeof executeAttributeGuestRetailCustomerWithAuthorization
            >[0]['sellingLegalEntityRef'] = {
              moduleId: 'core.identity',
              resourceId: fixture.core.legalEntityId,
              resourceType: 'core.identity.legal-entity',
              tenantId: fixture.core.tenantId,
            };
            const partySeedAuthorizationInput: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0] = {
              apiKey: personalKey.secret,
              audience: 'party-registry',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: party.compiled.buildMarker,
              legalEntityId: fixture.core.legalEntityId,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            };
            const partyAuthorization = yield* issueNativeApiKeyGatewayAuthorization(partySeedAuthorizationInput);
            yield* Effect.logInfo('Native Guest Party seed started', { phase: 'actual-public-party-create' });
            const createdParty = yield* createPartyWithAuthorization(
              {
                candidate: {
                  businessName: 'Native Guest organization',
                  evidenceRefs: [guestEvidenceRef],
                  officialIdentifiers: [{ identifierType: 'ICO', value: '27074358' }],
                  partyType: 'ORGANIZATION',
                  provenance: { method: 'DOCUMENT', source: 'native-guest-proof' },
                  subjectEvidence: [
                    {
                      basis: 'REVIEWED_DOCUMENT',
                      evidenceRef: guestEvidenceRef,
                      guestBinding: { correlationRoot, legalEntityRef: sellingLegalEntityRef },
                      kind: 'ACTOR_ATTESTATION',
                      observedSubject: 'ORGANIZATION',
                      statement: 'Reviewed this concrete external organization',
                      subjectKey: nativeManufacturerSubjectKey,
                    },
                  ],
                  validFrom: DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'),
                },
              },
              Redacted.value(partyAuthorization.authorization),
              {
                baseUrl: `${party.origin}${party.apiPrefix}`,
                compositionRevision: approved.composition.revision,
                correlationId: yield* crypto.uuidV4(),
                idempotencyKey: yield* crypto.uuidV4(),
              },
            );
            expect(createdParty.outcome).toBe('CREATED');
            if (createdParty.outcome !== 'CREATED') {
              return yield* new PackagedOwnerStartupError({ reason: 'Expected one Party after NO_MATCH' });
            }
            const { partyRef } = createdParty;
            yield* setNativeTenantRole(
              {
                principalId: fixture.core.manager.principalId,
                relation: 'party_identity_manager',
                tenantId: fixture.core.tenantId,
              },
              false,
            );
            yield* Effect.acquireRelease(
              setNativeTenantRole(
                {
                  principalId: fixture.core.manager.principalId,
                  relation: 'party_identity_reader',
                  tenantId: fixture.core.tenantId,
                },
                true,
              ),
              () =>
                setNativeTenantRole(
                  {
                    principalId: fixture.core.manager.principalId,
                    relation: 'party_identity_reader',
                    tenantId: fixture.core.tenantId,
                  },
                  false,
                ).pipe(Effect.scoped, Effect.orDie),
            );
            expect(
              yield* checkNativeTenantPermission({
                permission: 'manage_party_identity',
                principalId: fixture.core.manager.principalId,
                tenantId: fixture.core.tenantId,
              }),
            ).toBe(false);
            expect(
              yield* checkNativeTenantPermission({
                permission: 'read_party_identity',
                principalId: fixture.core.manager.principalId,
                tenantId: fixture.core.tenantId,
              }),
            ).toBe(true);
            expect(
              yield* checkNativeTenantPermission({
                permission: 'read_party_identity',
                principalId: serviceId,
                tenantId: fixture.core.tenantId,
              }),
            ).toBe(false);

            const correlationId = yield* crypto.uuidV4();
            const issueGuestAuthorization = Effect.fn('ServerOwnerRelayNative.issueGuestAuthorization')(
              function* issueGuestAuthorization() {
                return yield* issueNativeApiKeyGatewayAuthorization({
                  apiKey: personalKey.secret,
                  audience: 'commerce-customer-context',
                  authBindingId: personalKey.authBindingId,
                  authContextRef: personalAuthContextRef,
                  buildMarker: customerContext.compiled.buildMarker,
                  legalEntityId: fixture.core.legalEntityId,
                  origin: fixture.origin,
                  principalId: fixture.core.manager.principalId,
                  publicKey: signingKeyPair.publicKey,
                  revision: approved.composition.revision,
                });
              },
            );
            const authorization = yield* issueGuestAuthorization();
            const attributed = yield* requireExecutedAction(
              parkedProposalRefusal,
              executeAttributeGuestRetailCustomerWithAuthorization(
                {
                  correlationRoot,
                  guestEvidenceRef,
                  requestedAt: DateTime.formatIso(yield* DateTime.now),
                  sellingLegalEntityRef,
                },
                Redacted.value(authorization.authorization),
                correlationId,
                {
                  baseUrl: `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}`,
                  compositionRevision: approved.composition.revision,
                  idempotencyKey: yield* crypto.uuidV4(),
                },
              ).pipe(
                Effect.tapError((error) =>
                  Schema.is(OutsideRelayProblemSchema)(error)
                    ? Effect.logInfo('Native Guest declared public failure', {
                        code: error.code,
                        status: error.status,
                        title: error.title,
                        type: error.type,
                      })
                    : Effect.logInfo('Native Guest failure', { declaredProblem: false }),
                ),
              ),
            );
            expect(attributed.outcome).toBe('ATTRIBUTED');
            if (attributed.outcome !== 'ATTRIBUTED') {
              return yield* new PackagedOwnerStartupError({
                reason: 'Real Guest Action did not attribute accepted Party evidence',
              });
            }
            expect(attributed.partyRef).toEqual(partyRef);
            expect(attributed.profileRef.tenantId).toBe(fixture.core.tenantId);
            const evidence = yield* fixture.core.evidence(database);
            const invocations = evidence.invocations.filter(
              (row) =>
                row.actionKey === 'commerce.customer-context.attribute-guest-retail-customer' &&
                row.correlationId === correlationId,
            );
            expect(invocations).toHaveLength(1);
            const [invocation] = invocations;
            if (invocation === undefined) {
              return yield* new PackagedOwnerStartupError({ reason: 'Guest canonical invocation absent' });
            }
            expect(invocation.status).toBe('succeeded');
            expect(invocation.principalId).toBe(fixture.core.manager.principalId);
            expect(invocation.authBindingId).toBe(personalKey.authBindingId);
            expect(invocation.authMethod).toBe('api_key');
            expect(invocation.authContextRef).toBe(Redacted.value(personalAuthContextRef));
            expect(invocation.legalEntityId).toBe(fixture.core.legalEntityId);
            const audits = evidence.audits.filter(
              (row) => row.actionInvocationId === invocation.actionInvocationId && row.eventType === 'action.executed',
            );
            expect(audits).toHaveLength(1);
            for (const audit of audits) {
              expect(audit.outcome).toBe('succeeded');
              expect(audit.principalId).toBe(fixture.core.manager.principalId);
              expect(audit.principalId).not.toBe(serviceId);
              expect(audit.authBindingId).toBe(personalKey.authBindingId);
              expect(audit.authMethod).toBe('api_key');
              expect(audit.authContextRef).toBe(Redacted.value(personalAuthContextRef));
              expect(audit.legalEntityId).toBe(fixture.core.legalEntityId);
            }
            expect(
              evidence.events.filter(
                (row) =>
                  row.eventType === 'commerce.customer-context.guest-retail-customer-attributed.v1' &&
                  row.subjectResourceId === attributed.profileRef.resourceId,
              ),
            ).toHaveLength(1);
            const providerReads = evidence.accesses.filter(
              (row) => row.servingModuleKey === PARTY_MODULE_KEY && row.outcomeCode === 'read_allowed',
            );
            expect(providerReads.length).toBeGreaterThan(0);
            for (const read of providerReads) {
              expect(read.principalId).toBe(fixture.core.manager.principalId);
              expect(read.principalId).not.toBe(serviceId);
              expect(read.authBindingId).toBe(personalKey.authBindingId);
              expect(read.authMethod).toBe('api_key');
              expect(read.authContextRef).toBe(Redacted.value(personalAuthContextRef));
              expect(read.legalEntityId).toBe(fixture.core.legalEntityId);
            }
            const exchange = yield* fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
              where: { sourceJti: authorization.sourceJti },
            });
            expect(exchange).toBeDefined();
            const readAuthorization = yield* issueGuestAuthorization();
            const readback = yield* client.post(
              `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}/reads/guest-attribution-status`,
              {
                body: yield* HttpBody.json({ attributionCorrelationId: correlationRoot, sellingLegalEntityRef }),
                headers: {
                  authorization: Redacted.value(readAuthorization.authorization),
                  'x-correlation-id': yield* crypto.uuidV4(),
                  'x-ontos-composition-revision': approved.composition.revision,
                },
              },
            );
            const saved = yield* readback.json;
            if (readback.status !== 200 && Schema.is(OutsideRelayProblemSchema)(saved)) {
              yield* Effect.logInfo('Native Guest readback public failure', {
                code: saved.code,
                status: saved.status,
                title: saved.title,
                type: saved.type,
              });
            }
            if (readback.status !== 200) {
              // Give the scoped stdout/stderr collectors one bounded delivery window; do not retry HTTP.
              yield* Effect.sleep(Duration.millis(100));
              const lines = enrolledCustomerContext.diagnostics.map((line) => Redacted.value(line));
              const diagnostic = lines.join('\n');
              const coreFailureEntries = lines.flatMap((line, index) =>
                line.includes('Governed-read HTTP Core failure') ? [lines.slice(index, index + 8).join('\n')] : [],
              );
              const permittedFailures = [
                {
                  categoryPattern: /["']?failureCategory["']?\s*[:=]\s*["']?evidence_validation\b/u,
                  failureCategory: 'evidence_validation',
                  reasonCode: 'read_evidence_invalid',
                  reasonPattern: /["']?reasonCode["']?\s*[:=]\s*["']?read_evidence_invalid\b/u,
                },
                {
                  categoryPattern: /["']?failureCategory["']?\s*[:=]\s*["']?core_execution\b/u,
                  failureCategory: 'core_execution',
                  reasonCode: 'read_handler_execution_failed',
                  reasonPattern: /["']?reasonCode["']?\s*[:=]\s*["']?read_handler_execution_failed\b/u,
                },
                {
                  categoryPattern: /["']?failureCategory["']?\s*[:=]\s*["']?result_validation\b/u,
                  failureCategory: 'result_validation',
                  reasonCode: 'read_result_invalid',
                  reasonPattern: /["']?reasonCode["']?\s*[:=]\s*["']?read_result_invalid\b/u,
                },
              ];
              const recognizedCoreFailures = permittedFailures
                .filter(({ categoryPattern, reasonPattern }) =>
                  coreFailureEntries.some((entry) => categoryPattern.test(entry) && reasonPattern.test(entry)),
                )
                .map(({ failureCategory, reasonCode }) => ({ failureCategory, reasonCode }));
              yield* Effect.logInfo('Safe native Guest status failure from combined captured diagnostics', {
                missingCryptoService:
                  diagnostic.includes('Service not found: effect/crypto/SecureRandom') ||
                  diagnostic.includes('Service not found: effect/crypto/Digest'),
                recognizedCoreFailures,
                unexpectedGovernedReadHttpDefect: diagnostic.includes('Unexpected governed-read HTTP defect'),
              });
            }
            expect(readback.status).toBe(200);
            expect(saved).toMatchObject({
              attributionCorrelationId: correlationRoot,
              outcome: {
                canAcceptOrder: true,
                outcome: 'ATTRIBUTION_COMPLETED',
                partyRef,
                portalAccessGranted: false,
                profile: attributed.profileRef,
              },
              partyRef,
              profileRef: attributed.profileRef,
              sellingLegalEntityRef,
            });
            yield* Effect.logInfo('Actual Guest attribution persisted with original authenticated actor', {
              actionSucceeded: true,
              compositionRevision: approved.composition.revision,
              originalActorPreserved: true,
              profileReadbackMatches: true,
              providerReadCount: providerReads.length,
            });
            return yield* Effect.void;
          }),
        ),
      );
      for (const child of children) {
        expect(yield* child.isRunning).toBe(false);
      }
      if (Exit.isFailure(result)) {
        yield* Effect.failCause(result.cause).pipe(Effect.mapError(reportableOwnerFailure));
      }
    }).pipe(
      Effect.timeout('120 seconds'),
      Effect.provide(
        Layer.mergeAll(
          relayNativeServices,
          NodeHttpClient.layerNodeHttp,
          Reactivity.layer,
          makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT),
        ),
      ),
    ),
  // This scenario bounds itself at 120 seconds above, exactly like the two packaged-Shell scenarios
  // around it, but it was the only one without the matching runner budget, so Rstest's 30 s project
  // default killed it before its own deadline could ever report a cause: 'test timed out in 30000ms
  // (completed 49 expect assertions)' in job 132803946990. Same 150_000 as its two siblings, which is
  // the internal deadline plus the margin the packaged children need to shut down and be asserted.
  150_000,
);

it.live(
  'completes the real CCC Retail Ensure and fresh state readback through Party with the original authenticated actor',
  () =>
    Effect.gen(function* realRetailEnsure() {
      const children: ChildProcessHandle[] = [];
      const result = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* completeRealRetailEnsure() {
            const signingKeyPair = yield* Effect.tryPromise(() =>
              generateKeyPair('EdDSA', { crv: 'Ed25519', extractable: true }),
            );
            const signingCrypto = yield* SecureRandom.SecureRandom;
            const signingKid = `native-${yield* signingCrypto.uuidV4()}`;
            const privateJwk = yield* Effect.tryPromise(() => exportJWK(signingKeyPair.privateKey));
            const publicJwk = yield* Effect.tryPromise(() => exportJWK(signingKeyPair.publicKey));
            const gatewayMaterial = {
              privateJwk: Redacted.make(JSON.stringify({ ...privateJwk, alg: 'EdDSA', kid: signingKid, use: 'sig' })),
              publicJwks: JSON.stringify({ keys: [{ ...publicJwk, alg: 'EdDSA', kid: signingKid, use: 'sig' }] }),
            };
            let encoded: string | null = null;
            const source = yield* startNativeHttpServer((request) => {
              if (new URL(request.url).pathname !== '/active') {
                return Promise.resolve(new Response(null, { status: 404 }));
              }
              if (encoded === null) {
                return Promise.resolve(new Response(null, { status: 503 }));
              }
              return Promise.resolve(
                new Response(encoded, { headers: { 'content-type': 'application/json' }, status: 200 }),
              );
            });
            const compositionUrl = `${source.origin}/active`;
            const fixture = yield* makePackagedShellUserFixture(
              compositionUrl,
              [
                'core.identity.bind-self-api-key',
                'party.registry.create-party',
                'party.registry.resolve-duplicate-candidate-create',
                'commerce.customer-context.ensure-retail-customer-profile',
                'commerce.customer-context.bind-retail-portal-profile',
                'commerce.customer-context.add-saved-address',
                'commerce.customer-context.update-saved-address',
                'party.registry.add-contact-point',
                'pricing.price-group-catalog.create-price-group',
                'commerce.customer-context.assign-customer-price-group',
              ],
              gatewayMaterial,
              ['party.registry', 'commerce.customer-context', 'commerce.market-catalog', 'pricing.price-group-catalog'],
              [contactPointAddCapability, ...subjectRestrictionsReadCapabilities, ...priceGroupReadCapabilities],
            );
            yield* Effect.logInfo('Native Retail setup phase', { phase: 'initial-shell-fixture-returned' });
            // The capabilities the exercises below flip are each a role of their own, assigned and ended
            // through Core's v2 access intent; the manager holds every other capability throughout.
            const roles = yield* makeTestTenantRoleAccess({
              ...fixture.access,
              principalId: fixture.core.manager.principalId,
              tenantId: fixture.core.tenantId,
            });
            const contactPointAdd = yield* roles.capabilityRole([contactPointAddCapability]);
            const subjectRestrictionsRead = yield* roles.capabilityRole(subjectRestrictionsReadCapabilities);
            const priceGroupRead = yield* roles.capabilityRole(priceGroupReadCapabilities);
            yield* subjectRestrictionsRead.grant();
            yield* priceGroupRead.grant();
            const cleanupConnections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            yield* Effect.logInfo('Native Retail setup phase', { phase: 'cleanup-config-loaded' });
            yield* migratePriceGroupCatalogNativeBaseline({
              adminConnectionString: Redacted.make(cleanupConnections.admin.connectionString),
              runtimeConnectionString: Redacted.make(cleanupConnections.runtime.connectionString),
            });
            const releaseDisposableRetailQueue = Effect.fn('ServerOwnerRelayNative.releaseDisposableRetailQueue')(
              function* releaseDisposableRetailQueue() {
                yield* Effect.logInfo('Disposable Retail queue release started', {
                  tenantId: fixture.core.tenantId,
                });
                const cleanupAdmin = yield* PgClient.make({
                  url: Redacted.make(cleanupConnections.admin.connectionString),
                });
                const cleanupDatabase = yield* testCoreDatabase.pipe(
                  Effect.provideService(PgClient.PgClient, cleanupAdmin),
                );
                yield* deleteTestCoreOutbox(cleanupAdmin, fixture.core.tenantId);
                const remaining = yield* cleanupDatabase.query.outboxMessages.findMany({
                  where: { tenantId: fixture.core.tenantId },
                });
                expect(remaining).toHaveLength(0);
                yield* Effect.logInfo('Disposable Retail fixture dispatch queue released', {
                  queueCount: 0,
                  tenantId: fixture.core.tenantId,
                });
              },
            );
            // Receivers stop before this fresh scoped cleanup; canonical/domain/access evidence remains retained.
            yield* Effect.addFinalizer(() =>
              releaseDisposableRetailQueue().pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.orDie),
            );
            yield* Effect.logInfo('Native Retail setup phase', { phase: 'cleanup-finalizer-registered' });

            const shell = fixture.application;
            children.push(shell.child);
            const party = yield* startPackagedApplication({
              appId: 'party-registry',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/party-registry',
            });
            children.push(party.child);
            const customerContext = yield* startPackagedApplication({
              appId: 'commerce-customer-context',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/commerce-customer-context',
            });
            children.push(customerContext.child);
            const priceGroupCatalog = yield* startPackagedApplication({
              appId: 'price-group-catalog',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/price-group-catalog',
            });
            children.push(priceGroupCatalog.child);
            const market = yield* startPackagedApplication({
              appId: 'commerce-market-catalog',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              relativeDirectory: '../../verticals/commerce-market-catalog',
            });
            children.push(market.child);
            // These two owners call each other. Without ONTOS_PROCESS_REPLICA they listen only on their shared
            // ports; serve-units routes 127.0.0.1 unit calls to replica ports, but leaves localhost unchanged.
            const customerContextBackend = `http://localhost:${new URL(customerContext.origin).port}/`;
            const marketBackend = `http://localhost:${new URL(market.origin).port}/`;
            const client = yield* HttpClient.HttpClient;
            const observe = Effect.fn('ServerOwnerRelayNative.observeCompositionArtifact')(
              function* observeCompositionArtifact(url: string) {
                yield* Effect.logInfo('Native Retail artifact observation', { phase: 'request', url });
                const response = yield* client
                  .get(url, { headers: { 'cache-control': 'no-cache' } })
                  .pipe(Effect.timeout('10 seconds'));
                yield* Effect.logInfo('Native Retail artifact observation', {
                  phase: 'headers',
                  status: response.status,
                  url,
                });
                expect(response.status).toBe(200);
                const bytes = new Uint8Array(yield* response.arrayBuffer.pipe(Effect.timeout('10 seconds')));
                yield* Effect.logInfo('Native Retail artifact observation', {
                  byteCount: bytes.length,
                  phase: 'body',
                  url,
                });
                return { bytes, url };
              },
            );
            const snapshot = yield* deriveActiveApplicationCompositionSnapshot({
              environment: 'development',
              modules: [
                {
                  appId: 'party-registry',
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${party.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${party.origin}/mf-manifest.json`),
                },
                {
                  appId: 'commerce-customer-context',
                  backend: { baseUrl: customerContextBackend, transport: 'node-http' },
                  contract: yield* observe(`${customerContext.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                },
                {
                  appId: 'price-group-catalog',
                  backend: { baseUrl: `${priceGroupCatalog.origin}/`, transport: 'node-http' },
                  contract: yield* observe(`${priceGroupCatalog.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                },
                {
                  appId: 'commerce-market-catalog',
                  backend: { baseUrl: marketBackend, transport: 'node-http' },
                  contract: yield* observe(`${market.origin}${ONTOS_MODULE_CONTRACT_PATH}`),
                  federationManifest: yield* observe(`${market.origin}/mf-manifest.json`),
                },
              ],
              observedAt: yield* DateTime.now,
              shell: {
                federationManifest: yield* observe(`${shell.origin}/mf-manifest.json`),
                runtimeContract: yield* observe(`${shell.origin}${ONTOS_SHELL_RUNTIME_CONTRACT_PATH}`),
              },
              validity: Duration.minutes(15),
            });
            yield* Effect.logInfo('Native Retail setup phase', { phase: 'snapshot-derived' });
            const approved = yield* validateActiveApplicationCompositionSnapshot(snapshot);
            yield* Effect.logInfo('Native Retail setup phase', { phase: 'snapshot-validated' });
            const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
            const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) });
            const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, admin));
            yield* Effect.logInfo('Native Retail setup phase', { phase: 'authority-publication-start' });
            yield* database
              .transaction(
                Effect.fn('ServerOwnerRelayNative.drainPreviousAuthority')(
                  function* drainPreviousAuthority(transaction) {
                    yield* lockApplicationCompositionPublication(transaction);
                    const previous = yield* transaction.query.applicationCompositionAuthority.findFirst({
                      where: { authorityKey: 'active' },
                    });
                    if (previous !== undefined && previous.revision !== approved.composition.revision) {
                      if (
                        previous.phase !== 'active' &&
                        !(previous.phase === 'draining' && previous.durableWorkAdmission === 'closed')
                      ) {
                        return yield* new PackagedOwnerStartupError({
                          reason:
                            'Previous fixture authority is outside the supported active or closed-draining lifecycle states',
                        });
                      }
                      if (previous.phase === 'active') {
                        yield* closeApplicationCompositionDurableAdmission(transaction, previous.revision);
                      }
                      yield* drainApplicationCompositionAuthority(transaction, previous.revision);
                    }
                    return yield* Effect.void;
                  },
                ),
              )
              .pipe(
                Effect.tapError((error) =>
                  Schema.is(ApplicationCompositionAuthorityError)(error)
                    ? Effect.logInfo('Declared native Composition lifecycle failure before cleanup', {
                        code: error.code,
                        reason: error.reason,
                      })
                    : Effect.logInfo('Native Composition lifecycle failure before cleanup', {
                        declaredAuthorityError: false,
                      }),
                ),
              );
            yield* Effect.logInfo('Native Retail setup phase', { phase: 'previous-authority-drained' });
            yield* publishTestApplicationCompositionAuthority(database, approved).pipe(
              Effect.tapError((error) =>
                Schema.is(ApplicationCompositionAuthorityError)(error)
                  ? Effect.logInfo('Declared native Composition lifecycle failure before cleanup', {
                      code: error.code,
                      reason: error.reason,
                    })
                  : Effect.logInfo('Native Composition lifecycle failure before cleanup', {
                      declaredAuthorityError: false,
                    }),
              ),
            );
            yield* Effect.logInfo('Native Retail setup phase', { phase: 'authority-published' });
            encoded = yield* encodeActiveApplicationCompositionSnapshot(approved);
            const response = yield* client.get(compositionUrl);
            expect(response.status).toBe(200);
            const received = yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ActiveApplicationCompositionSnapshotSchema)),
            );
            const current = yield* validateActiveApplicationCompositionSnapshot(received);
            yield* provisionFixtureStaffSearch({
              principalId: fixture.core.manager.principalId,
              runtimeConnectionString: fixture.access.writerConnectionString,
              snapshot: current,
              tenantId: fixture.core.tenantId,
            });
            expect(current.composition.revision).toBe(approved.composition.revision);
            expect(current.composition.shell.deployment).toEqual({
              appId: 'shell-super-app',
              buildMarker: shell.compiled.buildMarker,
            });
            expect(current.composition.modules).toHaveLength(4);
            expect(current.composition.modules).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  backend: { baseUrl: `${party.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'party-registry', buildMarker: party.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                  moduleId: 'party.registry',
                }),
                expect.objectContaining({
                  backend: { baseUrl: customerContextBackend, transport: 'node-http' },
                  deployment: { appId: 'commerce-customer-context', buildMarker: customerContext.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'server' }),
                  moduleId: 'commerce.customer-context',
                }),
                expect.objectContaining({
                  backend: { baseUrl: `${priceGroupCatalog.origin}/`, transport: 'node-http' },
                  deployment: { appId: 'price-group-catalog', buildMarker: priceGroupCatalog.compiled.buildMarker },
                  moduleId: 'pricing.price-group-catalog',
                }),
                expect.objectContaining({
                  backend: { baseUrl: marketBackend, transport: 'node-http' },
                  deployment: { appId: 'commerce-market-catalog', buildMarker: market.compiled.buildMarker },
                  federation: expect.objectContaining({ execution: 'browser' }),
                  moduleId: 'commerce.market-catalog',
                }),
              ]),
            );
            const runtime = yield* PgClient.make({ url: Redacted.make(connections.runtime.connectionString) });
            const runtimeDatabase = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
            const authority = yield* runtimeDatabase.query.applicationCompositionAuthority.findFirst({
              where: { authorityKey: 'active' },
            });
            expect(authority?.revision).toBe(current.composition.revision);
            expect(authority?.phase).toBe('active');
            expect(authority?.durableWorkAdmission).toBe('open');

            yield* grantNativeIdentityAdministration(fixture.core);
            const crypto = yield* SecureRandom.SecureRandom;
            const signIn = yield* client.post(`${fixture.origin}${shell.apiPrefix}/auth/sign-in`, {
              body: yield* HttpBody.json({ email: fixture.email, password: Redacted.value(fixture.password) }),
              headers: { origin: fixture.origin },
            });
            expect(signIn.status).toBe(200);
            const cookie = Redacted.make(Cookies.toCookieHeader(signIn.cookies));
            const sessionResponse = yield* client.get(`${fixture.origin}${shell.apiPrefix}/auth/session`, {
              headers: { cookie: Redacted.value(cookie), origin: fixture.origin },
            });
            expect(sessionResponse.status).toBe(200);
            const sessionView = yield* sessionResponse.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(AuthenticatedSessionSchema)),
            );
            expect(sessionView.identity.principalId).toBe(fixture.core.manager.principalId);
            const realSession = yield* fixture.persistence.executor.query.session.findFirst({
              columns: { id: true },
              where: { userId: fixture.core.manager.authBindingId },
            });
            if (realSession === undefined) {
              return yield* new PackagedOwnerStartupError({ reason: 'Actual manager session was not persisted' });
            }
            const realAuthContextRef = `better-auth-session:${realSession.id}`;
            expect(realAuthContextRef).not.toBe(fixture.core.manager.authContextRef);
            // The source module's credential, provisioned by the platform exactly as on every boot; no person issues it.
            const issued = yield* provisionSourceModuleCredential({
              appId: 'commerce-customer-context',
              // Attested for the release the Shell serves.
              composition: current,
              configuration: fixture.configuration,
              database,
              persistence: fixture.persistence,
            });
            const { serviceId } = issued;
            expect(serviceId).not.toBe(fixture.core.manager.principalId);
            const keys = yield* makeApiKeyService().pipe(
              Effect.provideService(AuthConfig, fixture.configuration),
              Effect.provideService(AuthDatabase, fixture.persistence),
            );
            const provider = yield* keys.verify(Redacted.value(issued.secret));
            // Market's own credential: every module holds its own platform principal and key.
            const marketIssued = yield* provisionSourceModuleCredential({
              appId: 'commerce-market-catalog',
              // Attested for the release the Shell serves.
              composition: current,
              configuration: fixture.configuration,
              database,
              persistence: fixture.persistence,
            });
            const marketProvider = yield* keys.verify(Redacted.value(marketIssued.secret));
            expect(marketProvider.providerKeyId).not.toBe(provider.providerKeyId);
            const marketService = yield* fixture.resolver.resolveBetterAuthApiKey(marketProvider.providerKeyId);
            expect(marketService.principalId).toBe(marketIssued.serviceId);
            expect(marketService.authBindingId).toBe(marketIssued.authBindingId);
            expect(marketIssued.serviceId).not.toBe(serviceId);
            const service = yield* fixture.resolver.resolveBetterAuthApiKey(provider.providerKeyId);
            expect(service.principalId).toBe(serviceId);
            expect(service.authBindingId).toBe(issued.authBindingId);
            expect(service.tenantId).toBe(PLATFORM_TENANT.tenantId);
            expect(fixture.resolver.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
            const principal = yield* database.query.principals.findFirst({ where: { principalId: serviceId } });
            expect(
              Schema.is(
                Schema.Struct({
                  kind: Schema.Literal('service'),
                  status: Schema.Literal('active'),
                  tenantId: Schema.Literal(PLATFORM_TENANT.tenantId),
                }),
              )(principal),
            ).toBe(true);
            const binding = yield* database.query.principalAuthBindings.findFirst({
              where: { principalAuthBindingId: issued.authBindingId },
            });
            expect(binding?.principalId).toBe(serviceId);
            expect(
              Schema.is(
                Schema.Struct({ status: Schema.Literal('active'), tenantId: Schema.Literal(PLATFORM_TENANT.tenantId) }),
              )(binding),
            ).toBe(true);
            expect(binding?.subjectType).toBe('api_key');
            expect(binding?.providerSubjectId).toBe(provider.providerKeyId);
            expect(binding?.authenticationNamespaceId).toBe(STAFF_AUTHENTICATION_NAMESPACE_ID);
            const identityActionCount = yield* assertPlatformIssuedModuleCredential(database, {
              appId: 'commerce-customer-context',
              serviceId,
              tenantId: fixture.core.tenantId,
            });
            yield* Effect.logInfo('Real managed service credential independently verified', {
              actionCount: identityActionCount,
              compositionRevision: approved.composition.revision,
              namespaceMatches: true,
              originalActorPreservedInCanonicalActions: true,
              serviceDistinctFromActor: true,
            });

            const { personalAuthContextRef, personalKey } = yield* issueNativeOriginalHumanKey(
              fixture,
              database,
              keys,
              {
                cookie,
                sessionAuthContextRef: Redacted.make(realAuthContextRef),
                workloadBindingId: issued.authBindingId,
                workloadPrincipalId: serviceId,
              },
            );

            expect(yield* shell.child.isRunning).toBe(true);
            yield* shell.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            expect(yield* shell.child.isRunning).toBe(false);
            const enrolledShell = yield* startPackagedApplication({
              appId: 'shell-super-app',
              authentication: fixture.authentication,
              compositionUrl,
              gateway: {
                issuer: fixture.origin,
                privateJwk: gatewayMaterial.privateJwk,
                publicJwks: gatewayMaterial.publicJwks,
              },
              relativeDirectory: '.',
            });
            children.push(enrolledShell.child);
            expect(enrolledShell.origin).toBe(shell.origin);
            expect(enrolledShell.compiled).toEqual(shell.compiled);
            expect(yield* customerContext.child.isRunning).toBe(true);
            yield* customerContext.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            expect(yield* customerContext.child.isRunning).toBe(false);
            const enrolledCustomerContext = yield* startPackagedApplication({
              appId: 'commerce-customer-context',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              port: Number(new URL(customerContext.origin).port),
              relativeDirectory: '../../verticals/commerce-customer-context',
              relaySource: { apiKey: issued.secret, shellBaseUrl: `${fixture.origin}/shell-super-app-api` },
            });
            children.push(enrolledCustomerContext.child);
            expect(enrolledCustomerContext.origin).toBe(customerContext.origin);
            expect(enrolledCustomerContext.compiled).toEqual(customerContext.compiled);
            yield* market.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
            expect(yield* market.child.isRunning).toBe(false);
            const enrolledMarket = yield* startPackagedApplication({
              appId: 'commerce-market-catalog',
              compositionUrl,
              gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
              port: Number(new URL(market.origin).port),
              relativeDirectory: '../../verticals/commerce-market-catalog',
              relaySource: { apiKey: marketIssued.secret, shellBaseUrl: `${fixture.origin}/shell-super-app-api` },
            });
            children.push(enrolledMarket.child);
            expect(enrolledMarket.origin).toBe(market.origin);
            expect(enrolledMarket.compiled).toEqual(market.compiled);

            yield* grantNativeCatalogModuleAccess(fixture.core, 'commerce.customer-context');
            const retailEvidenceRef = `native/retail/${yield* crypto.uuidV4()}`;
            const sellingLegalEntityRef: Parameters<
              typeof executeEnsureRetailCustomerProfileWithAuthorization
            >[0]['subject']['sellingLegalEntityRef'] = {
              moduleId: 'core.identity',
              resourceId: fixture.core.legalEntityId,
              resourceType: 'core.identity.legal-entity',
              tenantId: fixture.core.tenantId,
            };
            const partySeedAuthorizationInput: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0] = {
              apiKey: personalKey.secret,
              audience: 'party-registry',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: party.compiled.buildMarker,
              legalEntityId: fixture.core.legalEntityId,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            };
            const partyAuthorization = yield* issueNativeApiKeyGatewayAuthorization(partySeedAuthorizationInput);
            yield* Effect.logInfo('Native Retail Party seed started', { phase: 'actual-public-party-create' });
            const createdParty = yield* createPartyWithAuthorization(
              {
                candidate: {
                  businessName: 'Native Retail organization',
                  evidenceRefs: [retailEvidenceRef],
                  officialIdentifiers: [{ identifierType: 'ICO', value: '27074358' }],
                  partyType: 'ORGANIZATION',
                  provenance: { method: 'DOCUMENT', source: 'native-retail-proof' },
                  subjectEvidence: [
                    {
                      basis: 'REVIEWED_DOCUMENT',
                      evidenceRef: retailEvidenceRef,
                      kind: 'ACTOR_ATTESTATION',
                      observedSubject: 'ORGANIZATION',
                      statement: 'Reviewed this concrete external organization',
                      subjectKey: nativeManufacturerSubjectKey,
                    },
                  ],
                  validFrom: DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'),
                },
              },
              Redacted.value(partyAuthorization.authorization),
              {
                baseUrl: `${party.origin}${party.apiPrefix}`,
                compositionRevision: approved.composition.revision,
                correlationId: yield* crypto.uuidV4(),
                idempotencyKey: yield* crypto.uuidV4(),
              },
            );
            expect(createdParty.outcome).toBe('CREATED');
            if (createdParty.outcome !== 'CREATED') {
              return yield* new PackagedOwnerStartupError({ reason: 'Expected one Party after NO_MATCH' });
            }
            const { partyRef } = createdParty;
            yield* setNativeTenantRole(
              {
                principalId: fixture.core.manager.principalId,
                relation: 'party_identity_manager',
                tenantId: fixture.core.tenantId,
              },
              false,
            );
            yield* Effect.acquireRelease(
              setNativeTenantRole(
                {
                  principalId: fixture.core.manager.principalId,
                  relation: 'party_identity_reader',
                  tenantId: fixture.core.tenantId,
                },
                true,
              ),
              () =>
                setNativeTenantRole(
                  {
                    principalId: fixture.core.manager.principalId,
                    relation: 'party_identity_reader',
                    tenantId: fixture.core.tenantId,
                  },
                  false,
                ).pipe(Effect.scoped, Effect.orDie),
            );
            expect(
              yield* checkNativeTenantPermission({
                permission: 'manage_party_identity',
                principalId: fixture.core.manager.principalId,
                tenantId: fixture.core.tenantId,
              }),
            ).toBe(false);
            expect(
              yield* checkNativeTenantPermission({
                permission: 'read_party_identity',
                principalId: fixture.core.manager.principalId,
                tenantId: fixture.core.tenantId,
              }),
            ).toBe(true);
            expect(
              yield* checkNativeTenantPermission({
                permission: 'read_party_identity',
                principalId: serviceId,
                tenantId: fixture.core.tenantId,
              }),
            ).toBe(false);

            const payload: Parameters<typeof executeEnsureRetailCustomerProfileWithAuthorization>[0] = {
              effectiveAt: DateTime.formatIso(yield* DateTime.now),
              subject: { kind: 'RETAIL', partyRef, sellingLegalEntityRef },
              trigger: 'AUTHORIZED_ONBOARDING',
            };
            const ensure = Effect.fn('ServerOwnerRelayNative.ensureRetailWithFreshProof')(
              function* ensureRetailWithFreshProof() {
                const authorization = yield* issueNativeApiKeyGatewayAuthorization({
                  apiKey: personalKey.secret,
                  audience: 'commerce-customer-context',
                  authBindingId: personalKey.authBindingId,
                  authContextRef: personalAuthContextRef,
                  buildMarker: customerContext.compiled.buildMarker,
                  legalEntityId: fixture.core.legalEntityId,
                  origin: fixture.origin,
                  principalId: fixture.core.manager.principalId,
                  publicKey: signingKeyPair.publicKey,
                  revision: approved.composition.revision,
                });
                const correlationId = yield* crypto.uuidV4();
                const idempotencyKey = yield* crypto.uuidV4();
                const ensureResult = yield* requireExecutedAction(
                  parkedProposalRefusal,
                  executeEnsureRetailCustomerProfileWithAuthorization(
                    payload,
                    Redacted.value(authorization.authorization),
                    correlationId,
                    {
                      baseUrl: `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}`,
                      compositionRevision: approved.composition.revision,
                      idempotencyKey,
                    },
                  ).pipe(
                    Effect.tapError((error) =>
                      Schema.is(OutsideRelayProblemSchema)(error)
                        ? Effect.logInfo('Native Retail Ensure declared public failure', {
                            code: error.code,
                            status: error.status,
                            title: error.title,
                            type: error.type,
                          })
                        : Effect.logInfo('Native Retail Ensure failure', { declaredProblem: false }),
                    ),
                  ),
                );
                return { authorization, correlationId, idempotencyKey, result: ensureResult };
              },
            );
            const created = yield* ensure();
            expect(created.result.outcome).toBe('PROFILE_CREATED');
            expect(created.result.state).toBe('ACTIVE');
            expect(created.result.revision).toBe(1);
            expect(created.result.profileRef.tenantId).toBe(fixture.core.tenantId);
            const repeated = yield* ensure();
            expect(repeated.result.outcome).toBe('PROFILE_ALREADY_EXISTS_ACTIVE');
            expect(repeated.result.state).toBe('ACTIVE');
            expect(repeated.result.profileRef).toEqual(created.result.profileRef);
            expect(repeated.result.revision).toBe(created.result.revision);
            expect(created.idempotencyKey).not.toBe(repeated.idempotencyKey);
            expect(created.correlationId).not.toBe(repeated.correlationId);
            expect(created.authorization.sourceJti).not.toBe(repeated.authorization.sourceJti);
            const evidence = yield* fixture.core.evidence(database);
            const invocations = evidence.invocations.filter(
              (row) => row.actionKey === 'commerce.customer-context.ensure-retail-customer-profile',
            );
            expect(invocations).toHaveLength(2);
            for (const call of [created, repeated]) {
              const matches = invocations.filter((row) => row.correlationId === call.correlationId);
              expect(matches).toHaveLength(1);
              const [invocation] = matches;
              if (invocation === undefined) {
                return yield* new PackagedOwnerStartupError({ reason: 'Retail Ensure canonical invocation absent' });
              }
              expect(invocation.status).toBe('succeeded');
              expect(invocation.principalId).toBe(fixture.core.manager.principalId);
              expect(invocation.authBindingId).toBe(personalKey.authBindingId);
              expect(invocation.authMethod).toBe('api_key');
              expect(invocation.authContextRef).toBe(Redacted.value(personalAuthContextRef));
              expect(invocation.legalEntityId).toBe(fixture.core.legalEntityId);
              const audits = evidence.audits.filter(
                (row) =>
                  row.actionInvocationId === invocation.actionInvocationId && row.eventType === 'action.executed',
              );
              expect(audits).toHaveLength(1);
              for (const audit of audits) {
                expect(audit.outcome).toBe('succeeded');
                expect(audit.tenantId).toBe(fixture.core.tenantId);
                expect(audit.principalId).toBe(fixture.core.manager.principalId);
                expect(audit.principalId).not.toBe(serviceId);
                expect(audit.authBindingId).toBe(personalKey.authBindingId);
                expect(audit.authMethod).toBe('api_key');
                expect(audit.authContextRef).toBe(Redacted.value(personalAuthContextRef));
                expect(audit.legalEntityId).toBe(fixture.core.legalEntityId);
              }
              const lookups = evidence.accesses.filter(
                (row) =>
                  row.actionInvocationId === invocation.actionInvocationId && row.outcomeCode === 'action_read_allowed',
              );
              expect(lookups).toHaveLength(2);
              expect(
                lookups.some(
                  (row) =>
                    row.targetResourceId === partyRef.resourceId &&
                    row.queryHash === `retail-profile-subject:${partyRef.resourceId}:${created.result.revision}`,
                ),
              ).toBe(true);
              expect(
                lookups.some(
                  (row) =>
                    row.targetResourceId === created.result.profileRef.resourceId &&
                    row.queryHash ===
                      `retail-profile-current:${created.result.profileRef.resourceId}:${created.result.revision}`,
                ),
              ).toBe(true);
              const exchange = yield* fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
                where: { sourceJti: call.authorization.sourceJti },
              });
              expect(exchange).toBeDefined();
            }
            const events = evidence.events.filter(
              (row) =>
                row.eventType === 'commerce.customer-context.retail-customer-profile-created.v1' &&
                row.subjectResourceId === created.result.profileRef.resourceId,
            );
            expect(events).toHaveLength(1);
            const partyReads = evidence.accesses.filter(
              (row) => row.servingModuleKey === PARTY_MODULE_KEY && row.outcomeCode === 'read_allowed',
            );
            const providerReads = partyReads.filter(
              (row) => row.evidencePolicyKey === 'party.registry.api.party-detail.evidence.v1',
            );
            expect(partyReads).toHaveLength(2);
            expect(providerReads).toHaveLength(2);
            for (const read of partyReads) {
              expect(read.principalId).toBe(fixture.core.manager.principalId);
              expect(read.principalId).not.toBe(serviceId);
              expect(read.authBindingId).toBe(personalKey.authBindingId);
              expect(read.authMethod).toBe('api_key');
              expect(read.authContextRef).toBe(Redacted.value(personalAuthContextRef));
              expect(read.legalEntityId).toBe(fixture.core.legalEntityId);
            }
            yield* Effect.logInfo('Actual Retail Ensure persisted and independently read back by fresh Ensure', {
              canonicalInvocationCount: invocations.length,
              compositionRevision: approved.composition.revision,
              originalActorPreserved: true,
              profileCreatedThenAlreadyExists: true,
              providerReadCount: providerReads.length,
              sameProfileAndRevision: true,
              sourceExchangeCount: 2,
            });

            const personalBindingActor: Parameters<typeof issueNativeApiKeyGatewayAuthorization>[0] = {
              apiKey: personalKey.secret,
              audience: 'commerce-customer-context',
              authBindingId: personalKey.authBindingId,
              authContextRef: personalAuthContextRef,
              buildMarker: customerContext.compiled.buildMarker,
              legalEntityId: fixture.core.legalEntityId,
              origin: fixture.origin,
              principalId: fixture.core.manager.principalId,
              publicKey: signingKeyPair.publicKey,
              revision: approved.composition.revision,
            };
            const activateBinding = Effect.fn('ServerOwnerRelayNative.activateRealRetailBinding')(
              function* activateRealRetailBinding() {
                const bindingActor = personalBindingActor;
                const recordedEnsure = invocations.find((row) => row.correlationId === created.correlationId);
                if (recordedEnsure === undefined) {
                  return yield* new PackagedOwnerStartupError({
                    reason: 'Recorded Ensure evidence absent before binding',
                  });
                }
                const bindingEvidenceRef = `core-action-invocation:${recordedEnsure.actionInvocationId}`;
                const bindingCorrelation = yield* crypto.uuidV4();
                const issueBindingProof = Effect.fn('ServerOwnerRelayNative.issueBindingProof')(
                  function* issueBindingProof() {
                    return yield* issueNativeApiKeyGatewayAuthorization(bindingActor);
                  },
                );
                const bindProof = yield* issueBindingProof();
                const bound = yield* executeBindRetailPortalProfileWithAuthorization(
                  {
                    effectiveAt: DateTime.formatIso(yield* DateTime.now),
                    enrollmentEvidenceRef: bindingEvidenceRef,
                    expectedRevision: null,
                    expectedState: null,
                    principalRef: {
                      moduleId: 'core.identity',
                      resourceId: yield* Schema.decodeUnknownEffect(PrincipalIdSchema)(bindingActor.principalId),
                      resourceType: 'core.identity.principal',
                      tenantId: yield* Schema.decodeUnknownEffect(TenantIdSchema)(fixture.core.tenantId),
                    },
                    profileRef: created.result.profileRef,
                    reason: 'Bind current authenticated native Principal to its actual Retail profile',
                    sellingLegalEntityRef,
                  },
                  Redacted.value(bindProof.authorization),
                  bindingCorrelation,
                  {
                    baseUrl: `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}`,
                    compositionRevision: approved.composition.revision,
                    idempotencyKey: yield* crypto.uuidV4(),
                  },
                ).pipe(
                  Effect.tapError((error) =>
                    Schema.is(OutsideRelayProblemSchema)(error)
                      ? Effect.logInfo('Native binding declared public failure', {
                          code: error.code,
                          status: error.status,
                          title: error.title,
                          type: error.type,
                        })
                      : Effect.logInfo('Native binding failure', { declaredProblem: false }),
                  ),
                );
                expect(bound.outcome).toBe('BINDING_ACTIVATED');
                expect(bound.state).toBe('ACTIVE');
                expect(bound.revision).toBe(1);
                expect(bound.authorizationOperation).toBe('grant');
                // The owner transaction writes the binding and its portal access final together.
                expect(bound.authorizationState).toBe('ACTIVE');
                const probeJtis = new Set<string>();
                const readBinding = Effect.fn('ServerOwnerRelayNative.readBindingWithFreshProof')(
                  function* readBindingWithFreshProof() {
                    const proof = yield* issueBindingProof();
                    expect(probeJtis.has(proof.sourceJti)).toBe(false);
                    probeJtis.add(proof.sourceJti);
                    const bindingResponse = yield* client.post(
                      `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}/reads/retail-portal-profile-binding-read`,
                      {
                        body: yield* HttpBody.json({
                          bindingRef: bound.bindingRef,
                          profileRef: created.result.profileRef,
                        }),
                        headers: {
                          authorization: Redacted.value(proof.authorization),
                          'x-correlation-id': yield* crypto.uuidV4(),
                          'x-ontos-composition-revision': approved.composition.revision,
                        },
                      },
                    );
                    return { body: yield* bindingResponse.json, status: bindingResponse.status };
                  },
                );
                const activeBindingProjection = Schema.Struct({
                  _tag: Schema.Literal('BINDING_AVAILABLE'),
                  authorizationFreshness: Schema.Struct({ status: Schema.Literal('CURRENT') }),
                  binding: Schema.Struct({
                    authorizationState: Schema.Literal('ACTIVE'),
                    bindingRef: Schema.Struct({ resourceId: Schema.Literal(bound.bindingRef.resourceId) }),
                    enrollmentEvidenceRef: Schema.Literal(bindingEvidenceRef),
                    principalRef: Schema.Struct({
                      resourceId: Schema.Literal(bindingActor.principalId),
                      tenantId: Schema.Literal(fixture.core.tenantId),
                    }),
                    profileRef: Schema.Struct({
                      resourceId: Schema.Literal(created.result.profileRef.resourceId),
                      tenantId: Schema.Literal(fixture.core.tenantId),
                    }),
                    sellingLegalEntityRef: Schema.Struct({ resourceId: Schema.Literal(fixture.core.legalEntityId) }),
                    state: Schema.Literal('ACTIVE'),
                  }),
                  completeness: Schema.Literal('FULL'),
                  grantedPermissions: Schema.Array(Schema.String),
                  permissionsFreshness: Schema.Struct({ status: Schema.Literal('CURRENT') }),
                });
                const bindingRead = yield* readBinding();
                if (bindingRead.status !== 200 && Schema.is(OutsideRelayProblemSchema)(bindingRead.body)) {
                  yield* Effect.logInfo('Native binding read public failure', {
                    code: bindingRead.body.code,
                    status: bindingRead.body.status,
                    title: bindingRead.body.title,
                    type: bindingRead.body.type,
                  });
                }
                expect(bindingRead.status).toBe(200);
                const activeBinding = yield* Schema.decodeUnknownEffect(activeBindingProjection)(bindingRead.body);
                expect(activeBinding.grantedPermissions).toContain('retail.profile.read');
                const accessProof = yield* issueBindingProof();
                expect(probeJtis.has(accessProof.sourceJti)).toBe(false);
                probeJtis.add(accessProof.sourceJti);
                const accessResponse = yield* client.post(
                  `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}/reads/retail-access-decision`,
                  {
                    body: yield* HttpBody.json({
                      profileRef: created.result.profileRef,
                      requiredPermission: 'retail.profile.read',
                    }),
                    headers: {
                      authorization: Redacted.value(accessProof.authorization),
                      'x-correlation-id': yield* crypto.uuidV4(),
                      'x-ontos-composition-revision': approved.composition.revision,
                    },
                  },
                );
                const access = yield* accessResponse.json;
                if (accessResponse.status !== 200 && Schema.is(OutsideRelayProblemSchema)(access)) {
                  yield* Effect.logInfo('Native activated Retail access public failure', {
                    code: access.code,
                    status: access.status,
                    title: access.title,
                    type: access.type,
                  });
                }
                expect(accessResponse.status).toBe(200);
                expect(access).toMatchObject({
                  authorizationFreshness: { status: 'CURRENT' },
                  bindingRef: bound.bindingRef,
                  bindingState: 'ACTIVE',
                  decision: { allowed: true, outcome: 'ALLOWED' },
                  profileRef: created.result.profileRef,
                  requiredPermission: 'retail.profile.read',
                });
                const bindingEvidence = yield* fixture.core.evidence(database);
                const bindingInvocations = bindingEvidence.invocations.filter(
                  (row) =>
                    row.actionKey === 'commerce.customer-context.bind-retail-portal-profile' &&
                    row.correlationId === bindingCorrelation,
                );
                expect(bindingInvocations).toHaveLength(1);
                const [bindingInvocation] = bindingInvocations;
                if (bindingInvocation === undefined) {
                  return yield* new PackagedOwnerStartupError({ reason: 'Actual binding canonical invocation absent' });
                }
                expect(bindingInvocation.status).toBe('succeeded');
                expect(bindingInvocation.principalId).toBe(bindingActor.principalId);
                expect(bindingInvocation.authBindingId).toBe(bindingActor.authBindingId);
                expect(bindingInvocation.authMethod).toBe('api_key');
                expect(bindingInvocation.authContextRef).toBe(Redacted.value(bindingActor.authContextRef));
                expect(bindingInvocation.legalEntityId).toBe(fixture.core.legalEntityId);
                const bindingAudits = bindingEvidence.audits.filter(
                  (row) =>
                    row.actionInvocationId === bindingInvocation.actionInvocationId &&
                    row.eventType === 'action.executed',
                );
                expect(bindingAudits).toHaveLength(1);
                for (const audit of bindingAudits) {
                  expect(audit.outcome).toBe('succeeded');
                  expect(audit.principalId).toBe(bindingActor.principalId);
                  expect(audit.authBindingId).toBe(bindingActor.authBindingId);
                  expect(audit.authMethod).toBe('api_key');
                  expect(audit.authContextRef).toBe(Redacted.value(bindingActor.authContextRef));
                  expect(audit.legalEntityId).toBe(fixture.core.legalEntityId);
                }
                const activationTopic = 'commerce.customer-context.retail-portal-profile-binding-activated.v1';
                const activationEvents = bindingEvidence.events.filter(
                  (row) => row.eventType === activationTopic && row.subjectResourceId === bound.bindingRef.resourceId,
                );
                expect(activationEvents).toHaveLength(1);
                const [activationEvent] = activationEvents;
                if (activationEvent === undefined) {
                  return yield* new PackagedOwnerStartupError({ reason: 'Binding activation event absent' });
                }
                expect(
                  bindingEvidence.outbox.filter(
                    (row) => row.topic === activationTopic && row.domainEventId === activationEvent.domainEventId,
                  ),
                ).toHaveLength(1);
                yield* Effect.logInfo('Actual Retail binding activated in its owner transaction', {
                  authorizationCurrent: true,
                  bindingFull: true,
                  compositionRevision: approved.composition.revision,
                  originalActorPreserved: true,
                  permissionAccessAllowed: true,
                });
                return yield* Effect.void;
              },
            );
            yield* activateBinding();
            // #1287: use the actual mounted Read and its default factory with owner-complete
            // zero assignments with installed PGC; the branch must not acquire its issuer or call it.
            const exerciseCompleteZeroPriceGroup = Effect.fn('ServerOwnerRelayNative.completeZeroPriceGroup')(
              function* completeZeroPriceGroup() {
                expect(
                  approved.composition.modules.some((member) => member.deployment.appId === 'price-group-catalog'),
                ).toBe(true);
                const proof = yield* issueNativeApiKeyGatewayAuthorization({
                  apiKey: personalKey.secret,
                  audience: 'commerce-customer-context',
                  authBindingId: personalKey.authBindingId,
                  authContextRef: personalAuthContextRef,
                  buildMarker: customerContext.compiled.buildMarker,
                  legalEntityId: fixture.core.legalEntityId,
                  origin: fixture.origin,
                  principalId: fixture.core.manager.principalId,
                  publicKey: signingKeyPair.publicKey,
                  revision: approved.composition.revision,
                });
                const requestCorrelation = yield* crypto.uuidV4();
                const beforePriceGroupRead = yield* fixture.core.evidence(database);
                const previousAccesses = new Set(beforePriceGroupRead.accesses.map((row) => row.dataAccessEventId));
                const resolved = yield* executeCustomerPriceGroupResolutionWithAuthorization(
                  {
                    authorizationSubject: { kind: 'RETAIL' },
                    effectiveAt: DateTime.formatIso(yield* DateTime.now),
                    profile: { ...created.result.profileRef, kind: 'RETAIL' },
                  },
                  Redacted.value(proof.authorization),
                  requestCorrelation,
                  {
                    baseUrl: `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}`,
                    compositionRevision: approved.composition.revision,
                  },
                );
                expect(Schema.is(Schema.Struct({ _tag: Schema.Literal('NONE') }))(resolved.resolution)).toBe(true);
                expect(resolved.profile).toEqual({ ...created.result.profileRef, kind: 'RETAIL' });
                expect(resolved.currentnessEvidence.verificationMode).toBe('OWNER_CURRENT_SET_REVALIDATED');
                expect(resolved.completenessEvidence.scope).toEqual({
                  kind: 'EXACT_PREDICATE',
                  predicateRef: resolved.currentnessEvidence.predicateRef,
                });
                expect(resolved.completenessEvidence.ownerRevision).toBe(resolved.currentnessEvidence.ownerRevision);
                expect(resolved.verificationReceipt.ownerModuleId).toBe('commerce.customer-context');
                expect(resolved.verificationReceipt.generation).toBe(resolved.currentnessEvidence.generation);
                const exchange = yield* fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
                  where: { sourceJti: proof.sourceJti },
                });
                expect(exchange).toBeUndefined();
                const readEvidence = yield* fixture.core.evidence(database);
                const allowed = readEvidence.accesses.filter(
                  (row) =>
                    !previousAccesses.has(row.dataAccessEventId) &&
                    row.evidencePolicyKey ===
                      'commerce.customer-context.api.customer-price-group-resolution.evidence.v1' &&
                    row.outcomeCode === 'read_allowed',
                );
                expect(allowed).toHaveLength(1);
                expect(allowed[0]?.principalId).toBe(fixture.core.manager.principalId);
                expect(allowed[0]?.authBindingId).toBe(personalKey.authBindingId);
                expect(allowed[0]?.servingModuleKey).toBe('commerce.customer-context');
                expect(allowed[0]?.legalEntityId).toBe(fixture.core.legalEntityId);
                return yield* Effect.logInfo('Native CCC complete-zero PriceGroup Read', {
                  compositionRevision: approved.composition.revision,
                  noneFromOwnerCompleteCurrentSet: true,
                  originalActorPreserved: true,
                  pgcCompositionMembership: 'INSTALLED_NO_TARGET_CALL_REQUIRED',
                  sourceRelayExchangeAbsent: true,
                });
              },
            );
            yield* exerciseCompleteZeroPriceGroup();
            const exerciseSavedAddresses = Effect.fn('ServerOwnerRelayNative.exerciseActualSavedAddresses')(
              function* exerciseActualSavedAddresses() {
                const issuePostalProof = Effect.fn('ServerOwnerRelayNative.issuePostalProof')(
                  function* issuePostalProof(
                    audience: 'commerce-customer-context' | 'party-registry',
                    buildMarker: string,
                  ) {
                    return yield* issueNativeApiKeyGatewayAuthorization({
                      apiKey: personalKey.secret,
                      audience,
                      authBindingId: personalKey.authBindingId,
                      authContextRef: personalAuthContextRef,
                      buildMarker,
                      legalEntityId: fixture.core.legalEntityId,
                      origin: fixture.origin,
                      principalId: fixture.core.manager.principalId,
                      publicKey: signingKeyPair.publicKey,
                      revision: approved.composition.revision,
                    });
                  },
                );
                // The manager adds the Party contact point while it holds that capability, and the saved
                // addresses below rely only on reading it once the capability is gone.
                yield* contactPointAdd.grant();
                const contactInput: Parameters<typeof addContactPointWithAuthorization>[0] = {
                  contactPoint: {
                    address: {
                      addressLine1: 'Native postal fixture 1',
                      city: 'Praha',
                      countryCode: 'CZ',
                      postalCode: '11000',
                    },
                    purposes: [
                      { preferred: false, purpose: 'BILLING' },
                      { preferred: false, purpose: 'DELIVERY' },
                    ],
                    type: 'ADDRESS',
                  },
                  partyRef,
                  privacyClassification: 'BUSINESS_SENSITIVE',
                  provenance: { authoritative: false, method: 'MANUAL_CONFIRMATION', source: 'USER_ASSERTION' },
                  validFrom: DateTime.makeUnsafe('2020-01-01T00:00:00.000Z'),
                };
                const addContact = Effect.fn('ServerOwnerRelayNative.addContactWithFreshProof')(
                  function* addContactWithFreshProof(correlationId: string) {
                    const proof = yield* issuePostalProof('party-registry', party.compiled.buildMarker);
                    return yield* addContactPointWithAuthorization(contactInput, Redacted.value(proof.authorization), {
                      baseUrl: `${party.origin}${party.apiPrefix}`,
                      compositionRevision: approved.composition.revision,
                      correlationId,
                      idempotencyKey: yield* crypto.uuidV4(),
                    });
                  },
                );
                const contactCorrelation = yield* crypto.uuidV4();
                const contact = yield* addContact(contactCorrelation);
                expect(contact.partyRef).toEqual(partyRef);
                expect(contact.contactPointRef.tenantId).toBe(fixture.core.tenantId);
                expect(contact.revision).toBeGreaterThan(0);
                yield* contactPointAdd.revoke();
                const refusedContact = yield* Effect.flip(addContact(yield* crypto.uuidV4()));
                expect(Schema.is(Schema.Struct({ status: Schema.Literal(403) }))(refusedContact)).toBe(true);
                const postalBefore = yield* fixture.core.evidence(database);
                const priorPartyReads = new Set(
                  postalBefore.accesses
                    .filter((row) => row.servingModuleKey === PARTY_MODULE_KEY)
                    .map((row) => row.dataAccessEventId),
                );
                const profileSelector: Parameters<typeof executeAddSavedAddressWithAuthorization>[0]['profile'] = {
                  kind: 'RETAIL',
                  profileRef: created.result.profileRef,
                };
                const partyOrigin: Parameters<typeof executeAddSavedAddressWithAuthorization>[0]['origin'] = {
                  contactPointRef: contact.contactPointRef,
                  kind: 'PARTY_BACKED',
                  partyRef,
                  sourceRevision: contact.revision,
                };
                const addAddress = Effect.fn('ServerOwnerRelayNative.addAddressWithFreshProof')(
                  function* addAddressWithFreshProof(
                    addressPayload: Parameters<typeof executeAddSavedAddressWithAuthorization>[0],
                  ) {
                    const proof = yield* issuePostalProof(
                      'commerce-customer-context',
                      customerContext.compiled.buildMarker,
                    );
                    const requestCorrelation = yield* crypto.uuidV4();
                    const addressResult = yield* requireExecutedAction(
                      parkedProposalRefusal,
                      executeAddSavedAddressWithAuthorization(
                        addressPayload,
                        Redacted.value(proof.authorization),
                        requestCorrelation,
                        {
                          baseUrl: `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}`,
                          compositionRevision: approved.composition.revision,
                          idempotencyKey: yield* crypto.uuidV4(),
                        },
                      ).pipe(Effect.tapError(observePostalAddFailure)),
                    );
                    return { addressResult, proof, requestCorrelation };
                  },
                );
                const partyAddress = yield* addAddress({
                  label: 'Native Party-backed address',
                  origin: partyOrigin,
                  profile: profileSelector,
                  purposes: ['BILLING', 'DELIVERY'],
                  reason: 'Save actual Party-produced postal source',
                });
                expect(partyAddress.addressResult.outcome).toBe('ADDED');
                expect(partyAddress.addressResult.address.revision).toBe(1);
                expect(partyAddress.addressResult.address.origin).toEqual(partyOrigin);
                const updateProof = yield* issuePostalProof(
                  'commerce-customer-context',
                  customerContext.compiled.buildMarker,
                );
                const updateCorrelation = yield* crypto.uuidV4();
                const updatedAddress = yield* requireExecutedAction(
                  parkedProposalRefusal,
                  executeUpdateSavedAddressWithAuthorization(
                    {
                      expectedRevision: partyAddress.addressResult.address.revision,
                      label: 'Native Party-backed address revalidated',
                      origin: partyOrigin,
                      profile: profileSelector,
                      reason: 'Revalidate the complete actual Party origin',
                      savedAddressRef: partyAddress.addressResult.address.savedAddressRef,
                    },
                    Redacted.value(updateProof.authorization),
                    updateCorrelation,
                    {
                      baseUrl: `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}`,
                      compositionRevision: approved.composition.revision,
                      idempotencyKey: yield* crypto.uuidV4(),
                    },
                  ).pipe(
                    Effect.tapError((error) =>
                      Schema.is(OutsideRelayProblemSchema)(error)
                        ? Effect.logInfo('Native saved-address Update public failure', {
                            code: error.code,
                            status: error.status,
                            title: error.title,
                            type: error.type,
                          })
                        : Effect.logInfo('Native saved-address Update failure', { declaredProblem: false }),
                    ),
                  ),
                );
                expect(updatedAddress.outcome).toBe('UPDATED');
                expect(updatedAddress.address.revision).toBe(2);
                expect(updatedAddress.address.savedAddressRef).toEqual(
                  partyAddress.addressResult.address.savedAddressRef,
                );
                expect(updatedAddress.address.origin).toEqual(partyOrigin);
                const listAddresses = Effect.fn('ServerOwnerRelayNative.listAddressesWithFreshProof')(
                  function* listAddressesWithFreshProof() {
                    const proof = yield* issuePostalProof(
                      'commerce-customer-context',
                      customerContext.compiled.buildMarker,
                    );
                    const listResponse = yield* client.post(
                      `${enrolledCustomerContext.origin}${enrolledCustomerContext.apiPrefix}/reads/saved-address-list`,
                      {
                        body: yield* HttpBody.json({ profile: profileSelector }),
                        headers: {
                          authorization: Redacted.value(proof.authorization),
                          'x-correlation-id': yield* crypto.uuidV4(),
                          'x-ontos-composition-revision': approved.composition.revision,
                        },
                      },
                    );
                    const listed = yield* listResponse.json;
                    if (listResponse.status !== 200 && Schema.is(OutsideRelayProblemSchema)(listed)) {
                      yield* Effect.logInfo('Native saved-address List public failure', {
                        code: listed.code,
                        status: listed.status,
                        title: listed.title,
                        type: listed.type,
                      });
                    }
                    expect(listResponse.status).toBe(200);
                    return { listed, proof };
                  },
                );
                const partyList = yield* listAddresses();
                expect(partyList.listed).toMatchObject({ addresses: expect.arrayContaining([updatedAddress.address]) });
                const postalValidated = yield* fixture.core.evidence(database);
                const postalProviderReads = postalValidated.accesses.filter(
                  (row) =>
                    row.servingModuleKey === PARTY_MODULE_KEY &&
                    !priorPartyReads.has(row.dataAccessEventId) &&
                    row.outcomeCode === 'read_allowed',
                );
                expect(postalProviderReads).toHaveLength(2);
                for (const postalRead of postalProviderReads) {
                  expect(postalRead.principalId).toBe(fixture.core.manager.principalId);
                  expect(postalRead.principalId).not.toBe(serviceId);
                  expect(postalRead.authBindingId).toBe(personalKey.authBindingId);
                  expect(postalRead.authMethod).toBe('api_key');
                  expect(postalRead.authContextRef).toBe(Redacted.value(personalAuthContextRef));
                  expect(postalRead.legalEntityId).toBe(fixture.core.legalEntityId);
                }
                for (const proof of [partyAddress.proof, updateProof]) {
                  const claimed = yield* fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
                    where: { sourceJti: proof.sourceJti },
                  });
                  expect(claimed).toBeDefined();
                }
                yield* exerciseFactoryOnlyPostalRejection({
                  compositionRevision: approved.composition.revision,
                  compositionUrl,
                  customerContext: enrolledCustomerContext,
                  database,
                  fixture,
                  gateway: { issuer: fixture.origin, publicJwks: gatewayMaterial.publicJwks },
                  issueProof: () =>
                    issuePostalProof('commerce-customer-context', enrolledCustomerContext.compiled.buildMarker),
                  personalAuthBindingId: personalKey.authBindingId,
                  personalAuthContextRef,
                  relaySource: { apiKey: issued.secret, shellBaseUrl: `${enrolledShell.origin}/shell-super-app-api` },
                  savedAddress: updatedAddress.address,
                });
                const beforePartyDown = yield* fixture.core.evidence(database);
                expect(yield* party.child.isRunning).toBe(true);
                yield* party.child.kill({ forceKillAfter: '3 seconds', killSignal: 'SIGTERM' });
                expect(yield* party.child.isRunning).toBe(false);
                const partyTransport = yield* Effect.exit(client.get(`${party.origin}${ONTOS_MODULE_CONTRACT_PATH}`));
                expect(Exit.isFailure(partyTransport)).toBe(true);
                const commerceOrigin: Parameters<typeof executeAddSavedAddressWithAuthorization>[0]['origin'] = {
                  kind: 'COMMERCE_ONLY',
                  postalAddress: {
                    addressLine1: 'Commerce fixture 2',
                    city: 'Praha',
                    countryCode: 'CZ',
                    postalCode: '11000',
                  },
                };
                const commerceAddress = yield* addAddress({
                  label: 'Native Commerce-only address',
                  origin: commerceOrigin,
                  profile: profileSelector,
                  purposes: ['BILLING', 'DELIVERY'],
                  reason: 'Persist owner postal data while actual Party receiver is down',
                });
                expect(commerceAddress.addressResult.outcome).toBe('ADDED');
                expect(commerceAddress.addressResult.address.revision).toBe(1);
                expect(commerceAddress.addressResult.address.origin).toEqual(commerceOrigin);
                const commerceList = yield* listAddresses();
                expect(commerceList.listed).toMatchObject({
                  addresses: expect.arrayContaining([updatedAddress.address, commerceAddress.addressResult.address]),
                });
                for (const proof of [commerceAddress.proof, commerceList.proof]) {
                  const claimed = yield* fixture.persistence.executor.query.gatewayRelayExchanges.findFirst({
                    where: { sourceJti: proof.sourceJti },
                  });
                  expect(claimed).toBeUndefined();
                }
                const postalAfter = yield* fixture.core.evidence(database);
                expect(
                  postalAfter.accesses
                    .filter((row) => row.servingModuleKey === PARTY_MODULE_KEY)
                    .map((row) => row.dataAccessEventId),
                ).toEqual(
                  beforePartyDown.accesses
                    .filter((row) => row.servingModuleKey === PARTY_MODULE_KEY)
                    .map((row) => row.dataAccessEventId),
                );
                for (const operation of [
                  { actionKey: 'party.registry.add-contact-point', correlation: contactCorrelation },
                  {
                    actionKey: 'commerce.customer-context.add-saved-address',
                    correlation: partyAddress.requestCorrelation,
                  },
                  { actionKey: 'commerce.customer-context.update-saved-address', correlation: updateCorrelation },
                  {
                    actionKey: 'commerce.customer-context.add-saved-address',
                    correlation: commerceAddress.requestCorrelation,
                  },
                ]) {
                  const actions = postalAfter.invocations.filter(
                    (row) => row.actionKey === operation.actionKey && row.correlationId === operation.correlation,
                  );
                  expect(actions).toHaveLength(1);
                  const [postalInvocation] = actions;
                  if (postalInvocation === undefined) {
                    return yield* new PackagedOwnerStartupError({ reason: 'Postal canonical invocation absent' });
                  }
                  expect(postalInvocation.status).toBe('succeeded');
                  expect(postalInvocation.principalId).toBe(fixture.core.manager.principalId);
                  expect(postalInvocation.authBindingId).toBe(personalKey.authBindingId);
                  expect(postalInvocation.authMethod).toBe('api_key');
                  expect(postalInvocation.authContextRef).toBe(Redacted.value(personalAuthContextRef));
                  expect(postalInvocation.legalEntityId).toBe(fixture.core.legalEntityId);
                  const executed = postalAfter.audits.filter(
                    (row) =>
                      row.actionInvocationId === postalInvocation.actionInvocationId &&
                      row.eventType === 'action.executed',
                  );
                  expect(executed).toHaveLength(1);
                  for (const audit of executed) {
                    expect(audit.outcome).toBe('succeeded');
                    expect(audit.principalId).toBe(fixture.core.manager.principalId);
                    expect(audit.authBindingId).toBe(personalKey.authBindingId);
                    expect(audit.authMethod).toBe('api_key');
                    expect(audit.authContextRef).toBe(Redacted.value(personalAuthContextRef));
                    expect(audit.legalEntityId).toBe(fixture.core.legalEntityId);
                  }
                }
                yield* Effect.logInfo('Actual saved-address Party-backed and Commerce-only branches verified', {
                  commerceOnlyPartyDown: true,
                  commerceOnlySourceExchangeAbsent: true,
                  currentRevision: approved.composition.revision,
                  exactSavedReferencePreserved: true,
                  originalActorPreserved: true,
                  partyBackedProviderReads: postalProviderReads.length,
                  savedAddressAddAndUpdateRevisions: [1, 2],
                  savedListMatches: true,
                });
                return yield* Effect.void;
              },
            );
            yield* exerciseSavedAddresses();

            yield* grantNativeCatalogModuleAccess(fixture.core, 'commerce.market-catalog');
            yield* exerciseMarketBootstrap({
              compositionRevision: approved.composition.revision,
              compositionUrl,
              customerContext: enrolledCustomerContext,
              database,
              fixture,
              gateway: {
                issuer: fixture.origin,
                privateJwk: gatewayMaterial.privateJwk,
                publicKey: signingKeyPair.publicKey,
              },
              personalAuthBindingId: personalKey.authBindingId,
              personalAuthContextRef,
              personalProof: issueNativeApiKeyGatewayAuthorization({
                apiKey: personalKey.secret,
                audience: 'commerce-customer-context',
                authBindingId: personalKey.authBindingId,
                authContextRef: personalAuthContextRef,
                buildMarker: enrolledCustomerContext.compiled.buildMarker,
                legalEntityId: fixture.core.legalEntityId,
                origin: fixture.origin,
                principalId: fixture.core.manager.principalId,
                publicKey: signingKeyPair.publicKey,
                revision: approved.composition.revision,
              }),
              serviceId,
            });

            yield* exerciseNativeMarketSubjectRelay({
              compositionUrl,
              customerContext: enrolledCustomerContext,
              database,
              fixture,
              gateway: { issuer: fixture.origin, privateJwk: gatewayMaterial.privateJwk },
              market: enrolledMarket,
              personal: {
                apiKey: personalKey.secret,
                audience: 'commerce-market-catalog',
                authBindingId: personalKey.authBindingId,
                authContextRef: personalAuthContextRef,
                buildMarker: enrolledMarket.compiled.buildMarker,
                legalEntityId: fixture.core.legalEntityId,
                origin: fixture.origin,
                principalId: fixture.core.manager.principalId,
                publicKey: signingKeyPair.publicKey,
                revision: approved.composition.revision,
              },
              privateKey: signingKeyPair.privateKey,
              profile: created.result.profileRef,
              signingKid,
              subjectRestrictionsRead,
              workloadKey: marketIssued.secret,
            });

            const priceGroupMember = approved.composition.modules.find(
              (member) => member.deployment.appId === 'price-group-catalog',
            );
            if (priceGroupMember === undefined) {
              return yield* new PackagedOwnerStartupError({
                reason: 'Pinned PGC member missing from actual native Composition',
              });
            }
            yield* exerciseNativePriceGroupRelay({
              children,
              compositionUrl,
              customerContext: enrolledCustomerContext,
              database,
              fixture,
              gatewayPublicJwks: gatewayMaterial.publicJwks,
              personal: {
                apiKey: personalKey.secret,
                audience: 'commerce-customer-context',
                authBindingId: personalKey.authBindingId,
                authContextRef: personalAuthContextRef,
                buildMarker: enrolledCustomerContext.compiled.buildMarker,
                legalEntityId: fixture.core.legalEntityId,
                origin: fixture.origin,
                principalId: fixture.core.manager.principalId,
                publicKey: signingKeyPair.publicKey,
                revision: approved.composition.revision,
              },
              priceGroupCatalog,
              priceGroupContractSha256: priceGroupMember.contract.sha256,
              priceGroupRead,
              privateKey: signingKeyPair.privateKey,
              profile: { ...created.result.profileRef, kind: 'RETAIL' },
              profileRevision: created.result.revision,
              shell: enrolledShell.child,
              signingKid,
              workloadKey: issued.secret,
            });

            return yield* Effect.void;
          }),
        ),
      );
      for (const child of children) {
        expect(yield* child.isRunning).toBe(false);
      }
      if (Exit.isFailure(result)) {
        yield* Effect.failCause(result.cause).pipe(Effect.mapError(reportableOwnerFailure));
      }
    }).pipe(
      Effect.timeout('120 seconds'),
      Effect.provide(
        Layer.mergeAll(
          relayNativeServices,
          NodeHttpClient.layerNodeHttp,
          Reactivity.layer,
          makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT),
        ),
      ),
    ),
  150_000,
);
