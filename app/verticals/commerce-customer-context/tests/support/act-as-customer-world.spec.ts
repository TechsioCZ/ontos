import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { v1 } from '@authzed/authzed-node';
import { HttpApiBuilder, HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import {
  CUSTOMER_OPERATION_HEADER,
  SHOPPER_CLIENT_HEADERS,
} from '@app/commerce-customer-context-contracts/portal-session';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeTestBoundAccessGate, testAccessSpecOf } from '@app/core-runtime/testing/access-gate';
import { UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { captureRequestEvidence, CurrentRequestEvidence } from '@app/core-runtime/http/request-evidence';
import { ConfigProvider, Context, DateTime, Effect, Layer, Option, Redacted, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess } from 'effect/process';

import {
  TenantAccessBootstrap,
  TenantAccessBootstrapLive,
} from '../../../../packages/core-runtime/src/access/bootstrap/index.ts';
import { AccessChangesStoreLive } from '../../../../packages/core-runtime/src/access/changes/persistence/drizzle-store.ts';
import {
  planRoleRevision,
  planRoleRevisionPreview,
  writeRoleCreation,
  writeRoleRevision,
} from '../../../../packages/core-runtime/src/access/changes/role-revision.ts';
import { AccessChangesStore } from '../../../../packages/core-runtime/src/access/changes/persistence/store.ts';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '../../../../packages/core-runtime/src/access/compiler/spice-db-compiler.ts';
import { DecisionCheck } from '../../../../packages/core-runtime/src/access/decision/engine.ts';
import { enginePortOf } from '../../../../packages/core-runtime/src/access/enforcement/enforcement-live.ts';
import { AccessDecisionGate } from '../../../../packages/core-runtime/src/access/enforcement/index.ts';
import {
  AccessScopeIdSchema,
  AssignmentIncarnationIdSchema,
  CapabilityKeySchema,
  LegalEntityIdSchema,
  PrincipalIdSchema,
  RecordKeySchema,
  RoleIdSchema,
  RoleRevisionIdSchema,
  TenantIdSchema,
} from '../../../../packages/core-runtime/src/access/ids.ts';
import { AccessCatalogSnapshotWriterLive } from '../../../../packages/core-runtime/src/access/intent/catalog-snapshot-writer.ts';
import { AccessMembershipStoreLive } from '../../../../packages/core-runtime/src/access/intent/memberships.ts';
import { AccessPeopleStoreLive } from '../../../../packages/core-runtime/src/access/intent/people-store.ts';
import { AccessProjectionCompiler } from '../../../../packages/core-runtime/src/access/intent/projection-compiler.ts';
import { AccessProjectionWriterLive } from '../../../../packages/core-runtime/src/access/intent/projection-writer.ts';
import { AccessTeamStoreLive } from '../../../../packages/core-runtime/src/access/intent/teams.ts';
import {
  AccessPeopleCommands,
  AccessPeopleCommandsLive,
} from '../../../../packages/core-runtime/src/access/lifecycle/people-service.ts';
import { AccessWriteJournalStoreLive } from '../../../../packages/core-runtime/src/access/lifecycle/persistence/journal-store.ts';
import type { Cell } from '../../../../packages/core-runtime/src/access/model.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import {
  AccessDecisionLive,
  AccessEnforcementPortsLive,
  TenantIntentLoaderLive,
} from '../../../../packages/core-runtime/src/actions/runtime-wiring.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../../../packages/core-runtime/src/db/config.ts';
import { DatabaseIdentityEnrollmentContext } from '../../../../packages/core-runtime/src/db/database-identities.ts';
import { defineDatabaseIdentityEnrollment } from '../../../../packages/core-runtime/src/db/database-identity-manifest.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { bindLiveActionAccessGate } from '../../../../packages/core-runtime/src/operations/access-gate.ts';
import { SPICEDB_CHECK_TIMEOUT_MS } from '../../../../packages/core-runtime/src/permissions/client.ts';
import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import { ONTOS_SPICEDB_SCHEMA } from '../../../../packages/core-runtime/src/permissions/schema.ts';
import { newSpiceDbGrpcClient } from '../../../../packages/core-runtime/src/permissions/spicedb-grpc-rpc.ts';
import { openSpiceDbRpc } from '../../../../packages/core-runtime/src/permissions/spicedb-transaction-guard.ts';
import { testOperationalScopeResolver } from '../../../../packages/core-runtime/tests/fixtures/operational-scope.ts';
import {
  createTemplateDatabase,
  dropDatabase,
  replacedDatabase,
} from '../../../../packages/core-runtime/tests/support/access-scenarios/database.ts';
import {
  insertMembership,
  legalEntityScopeIdOf,
  scopeOf,
  seedTenantRows,
  tenantScopeIdOf,
} from '../../../../packages/core-runtime/tests/support/access-scenarios/scenario.ts';
import { openActionRuntimeOptions } from '../../../../packages/core-runtime/tests/support/action-runtime-options.ts';
import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { makeCommercePortalAuth } from '../../api/portal-auth/provider/auth.ts';
import { CommercePortalAuthConfig } from '../../api/portal-auth/provider/config-service.ts';
import { parseCommercePortalAuthConfig } from '../../api/portal-auth/provider/config.ts';
import { StaffSessionReader } from '../../api/portal-auth/provider/staff-session-reader-service.ts';
import { CommercePortalAuthRecoveryRateLimitService } from '../../api/portal-auth/rate-limit-service.ts';
import { CommercePortalAuthService } from '../../api/portal-auth/session/auth-service.ts';
import { portalAuthSessionStandaloneApiLive } from '../../api/portal-auth/session/http.ts';
import {
  CommercePortalAuthSessionLifecycle,
  makeCommercePortalAuthSessionLifecycle,
} from '../../api/portal-auth/session/lifecycle.ts';
import { makeCommercePortalAuthSessionProvider } from '../../api/portal-auth/session/provider.ts';
import { StaffServingShop } from '../../api/portal-auth/session/staff-serving-shop-service.ts';
import { commercePortalAuthRuntimeTableGrants } from '../../scripts/bootstrap-portal-auth-runtime-role.mts';
import { StartCustomerImpersonationPayloadSchema } from '../../shared/actions/start-customer-impersonation.ts';
import { CommercePortalAuthSessionApi } from '../../shared/portal-auth/session-api.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { addSavedAddressAction } from '../../src/actions/add-saved-address.action.ts';
import { startCustomerImpersonationAction } from '../../src/actions/start-customer-impersonation.action.ts';
import { CommercePortalAuthAudit, makeCommercePortalAuthAuditRecorder } from '../../src/portal-auth/audit/audit.ts';
import { StaffImpersonations } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import type { StaffShop } from '../../src/portal-auth/impersonation/staff-impersonation-service.ts';
import { StaffStandingLive } from '../../src/portal-auth/impersonation/staff-impersonation-standing.ts';
import { makeStaffImpersonationStore } from '../../src/portal-auth/impersonation/staff-impersonation-store.ts';
import { StaffSessionReaderLive } from '../../src/portal-auth/impersonation/staff-session-reader.ts';
import { StaffStanding } from '../../src/portal-auth/impersonation/staff-standing-service.ts';
import { CommercePortalAuthDatabase } from '../../src/portal-auth/persistence/portal-auth-database-service.ts';
import { makeCommercePortalAuthDatabase } from '../../src/portal-auth/persistence/portal-auth-database.ts';
import { makeCommercePortalAuthSessionStore } from '../../src/portal-auth/persistence/portal-auth-session-store.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * One throwaway database with Core, the staff sign-ins (`auth`), Customer Context and the portal realm in it, the
 * production access layers over the integration SpiceDB, the real start Action and the realm's own session routes. No
 * shared database, no stage, no real customer.
 */

export const actAsCustomerKey = CapabilityKeySchema.make('commerce.customer-context.customer-session.act-as-customer');
const ORIGIN = 'http://localhost:3020';
const COMPOSITION_REVISION = 'c'.repeat(64);
const MODULE = 'commerce.customer-context';
export const STAFF_BROWSER = {
  [SHOPPER_CLIENT_HEADERS.address]: '203.0.113.7',
  [SHOPPER_CLIENT_HEADERS.agent]: 'Mozilla/5.0 (Macintosh) Chrome/140',
  [SHOPPER_CLIENT_HEADERS.device]: '7c0f7f3e-5f0e-4c55-9f0a-0a4cf7a1b2c3',
} as const;
const uuid = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const migrate = Effect.fn('ActAsCustomerWorld.migrate')(function* migrate(
  unit: string,
  config: string,
  urls: { readonly admin: string; readonly runtime: string },
) {
  const cwd = fileURLToPath(new URL(`../../../../${unit}/`, import.meta.url));
  const migration = yield* ChildProcess.make(
    fileURLToPath(new URL(`../../../../${unit}/node_modules/.bin/drizzle-kit`, import.meta.url)),
    ['migrate', '--config', config],
    {
      cwd,
      env: {
        COMMERCE_PORTAL_AUTH_DATABASE_ADMIN_URL: urls.admin,
        COMMERCE_PORTAL_AUTH_DATABASE_URL: urls.runtime,
        DATABASE_ADMIN_URL: urls.admin,
        DATABASE_URL: urls.runtime,
      },
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [exit, said] = yield* Effect.all(
    [
      migration.exitCode,
      migration.stderr.pipe(Stream.decodeText(), Stream.mkString),
      Stream.runDrain(migration.stdout),
    ],
    { concurrency: 3 },
  );
  if (Number(exit) !== 0) {
    return yield* Effect.die(`${unit} ${config} did not migrate: ${said}`);
  }
  return yield* Effect.void;
});

const throwawayDatabase = Effect.gen(function* throwawayDatabase() {
  const connections = yield* loadDatabaseConnectionPair();
  const name = `act_as_customer_${(yield* uuid).replaceAll('-', '')}`;
  const cluster = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 });
  yield* Effect.acquireRelease(cluster.unsafe(`create database "${name}"`), () => dropDatabase(cluster, name));
  const urls = {
    admin: replacedDatabase(connections.admin.connectionString, name),
    runtime: replacedDatabase(connections.runtime.connectionString, name),
  };
  const admin = yield* makeTestPgClient(urls.admin);
  yield* createTemplateDatabase(admin);
  yield* migrate('apps/shell-super-app', 'drizzle.auth.config.ts', urls);
  yield* migrate('verticals/commerce-customer-context', 'drizzle.config.ts', urls);
  yield* migrate('verticals/commerce-customer-context', 'drizzle.portal-auth.config.ts', urls);
  // The realm reads and writes its own schema. Of the staff sign-ins it may run the one published routine, no table.
  for (const statement of [
    'grant usage on schema commerce_auth, auth to ontos_runtime',
    // What an earlier release left: the realm's own grants must take the change of its trail back.
    'grant select, insert, update, delete on all tables in schema commerce_auth to ontos_runtime',
    ...commercePortalAuthRuntimeTableGrants('ontos_runtime'),
  ]) {
    yield* admin.unsafe(statement);
  }
  return { admin, urls };
});

const accessServices = Effect.fn('ActAsCustomerWorld.access')(function* accessServices(runtimeUrl: string) {
  const configuration = yield* loadSpiceDbConfig();
  yield* Effect.acquireUseRelease(
    Effect.sync(() => newSpiceDbGrpcClient(configuration)),
    (client) =>
      Effect.promise(() => client.promises.writeSchema(v1.WriteSchemaRequest.create({ schema: ONTOS_SPICEDB_SCHEMA }))),
    (client) => Effect.sync(() => client.close()),
  );
  const database = yield* makeTestDatabaseFromClient(yield* makeTestPgClient(runtimeUrl), coreRelations);
  const platform = Layer.mergeAll(
    Layer.succeed(CoreDatabase, { executor: database }),
    Layer.succeed(DatabaseIdentityEnrollmentContext, defineDatabaseIdentityEnrollment([])),
    Layer.succeed(AccessProjectionCompiler, makeAccessProjectionCompiler(makeAccessProjectionTransport(configuration))),
  );
  const stores = Layer.mergeAll(
    TenantIntentLoaderLive,
    AccessWriteJournalStoreLive,
    AccessChangesStoreLive,
    AccessMembershipStoreLive,
    AccessPeopleStoreLive,
    AccessTeamStoreLive,
  ).pipe(Layer.provideMerge(platform));
  const writers = Layer.mergeAll(AccessCatalogSnapshotWriterLive, AccessProjectionWriterLive).pipe(
    Layer.provideMerge(stores),
  );
  const gate = AccessDecisionLive.pipe(Layer.provideMerge(AccessEnforcementPortsLive));
  const services = yield* Layer.build(
    Layer.mergeAll(TenantAccessBootstrapLive, AccessPeopleCommandsLive, gate).pipe(Layer.provideMerge(writers)),
  );
  // The same gate over an engine nobody answers at: what an outage of SpiceDB really looks like.
  const silentCheck = Layer.effect(
    DecisionCheck,
    Effect.acquireRelease(
      Effect.sync(() => openSpiceDbRpc({ ...configuration, endpoint: 'localhost:1' }, SPICEDB_CHECK_TIMEOUT_MS)),
      (rpc) => Effect.sync(() => rpc.close()),
    ).pipe(Effect.map(enginePortOf)),
  );
  const silent = yield* Layer.build(
    AccessDecisionLive.pipe(
      Layer.provideMerge(silentCheck.pipe(Layer.provideMerge(AccessEnforcementPortsLive))),
      Layer.provideMerge(writers),
    ),
  );
  return { database, services, silent };
});

/** A completed customer of the company, with exactly the rows the admission of a portal session asks for. */
const customerRows = (row: {
  readonly company: string;
  readonly principalId: string;
  readonly subject: string;
  readonly tenantId: string;
}) => `
do $seed$
declare
  profile uuid := gen_random_uuid(); attempt uuid := gen_random_uuid(); binding uuid := gen_random_uuid();
  auth_binding uuid := gen_random_uuid(); digest text := repeat('a', 64);
begin
  set local session_replication_role = replica;
  insert into commerce_customer_context.customer_profiles (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle)
    values (profile, '${row.tenantId}', '${row.company}', 'RETAIL', 'ACTIVE');
  insert into commerce_customer_context.retail_customer_profiles (retail_customer_profile_id, tenant_id, legal_entity_id, party_resource_id)
    values (profile, '${row.tenantId}', '${row.company}', gen_random_uuid()::text);
  insert into commerce_customer_context.retail_portal_profile_bindings
    (retail_portal_profile_binding_id, tenant_id, legal_entity_id, principal_id, auth_binding_id, retail_customer_profile_id,
     action_invocation_id, actor_principal_id, enrollment_evidence_ref, lifecycle, authorization_state, authorization_operation)
    values (binding, '${row.tenantId}', '${row.company}', '${row.principalId}', auth_binding, profile,
     gen_random_uuid(), '${row.principalId}', 'evidence', 'ACTIVE', 'ACTIVE', 'grant');
  insert into commerce_customer_context.portal_enrollment_attempts
    (portal_enrollment_attempt_id, tenant_id, target_legal_entity_id, composition_revision, created_by_principal_id,
     intent_digest, intent_key, journey, state, authentication_namespace_id, subject_type, provider_subject_id)
    values (attempt, '${row.tenantId}', '${row.company}', digest, '${row.principalId}', digest, attempt::text,
     'RETAIL_SELF_ENROLLMENT', 'COMPLETE', 'ontos.commerce.portal.better-auth.v1', 'user', '${row.subject}');
  insert into commerce_customer_context.portal_enrollment_owner_operations
    (actor_principal_id, owner_invocation_id, owner_module_key, portal_enrollment_attempt_id, request_digest, tenant_id,
     transition_key, status, completed_at, result_reference)
    values ('${row.principalId}', gen_random_uuid(), 'commerce.customer-context', attempt, digest, '${row.tenantId}',
     'commerce.customer-context.bind-retail-portal-profile', 'SUCCEEDED', now(), binding::text),
    ('${row.principalId}', gen_random_uuid(), 'core.identity', attempt, digest, '${row.tenantId}',
     'core.principal-binding.activate', 'SUCCEEDED', now(), auth_binding::text);
end $seed$`;

const environmentOf =
  (company: string) =>
  (enabled = 'true') =>
    ConfigProvider.fromUnknown({
      ONTOS_AKROS_STOREFRONT_APP_ID: 'shop-a',
      ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: company,
      ONTOS_STAFF_IMPERSONATION_ENABLED: enabled,
      ONTOS_STOREFRONT_ORIGIN: 'https://shop.example.test',
    });
const gateOnly = () => Effect.die('The start must ask the real Core gate');
const compositionRevision = () => Effect.succeed(COMPOSITION_REVISION);
const cookieOf = (value: string) => value.split(';')[0];
const redeemed = (response: Response) => ({
  cookie: response.headers.getSetCookie().map(cookieOf).join('; '),
  status: response.status,
});
const answered = (response: Response) =>
  Effect.promise(() => response.json()).pipe(
    Effect.map((body: { readonly code?: string; readonly state?: string }) => ({
      said: body.state ?? body.code,
      status: response.status,
    })),
  );

const makeWorld = Effect.gen(function* makeWorld() {
  const { admin, urls } = yield* throwawayDatabase;
  const { database, services, silent } = yield* accessServices(urls.runtime);
  const random = yield* SecureRandom.SecureRandom;
  const configuration = yield* parseCommercePortalAuthConfig({
    COMMERCE_PORTAL_AUTH_DATABASE_URL: urls.runtime,
    COMMERCE_PORTAL_AUTH_SECRET: 's'.repeat(64),
    COMMERCE_PORTAL_AUTH_URL: ORIGIN,
  });
  const realm = yield* makeCommercePortalAuthDatabase(configuration);
  const staffWriters = yield* Layer.build(UnrecordedStaffWritersLive);
  const store = makeStaffImpersonationStore(realm.executor, random);
  const recorder = makeCommercePortalAuthAuditRecorder(realm.executor);
  const auth = yield* makeCommercePortalAuth({
    configuration,
    databaseAdapter: realm.adapter,
    emailDelivery: {
      sendOTP: () => Promise.resolve(),
      sendResetPassword: () => Promise.resolve(),
      sendVerificationEmail: () => Promise.resolve(),
    },
  });
  const lifecycle = makeCommercePortalAuthSessionLifecycle(
    makeCommercePortalAuthSessionStore(realm.executor, random),
    makeCommercePortalAuthSessionProvider(auth),
    recorder,
  );
  /** The shop's workload stands behind its assertion; its verification is the gateway's own subject, tested there. */
  const shops = new Map<string, StaffShop>();
  const shopOf = (authorization: Redacted.Redacted<string | undefined>) =>
    Effect.succeed(Option.fromUndefinedOr(shops.get(Redacted.value(authorization) ?? '')));
  const core = Context.get(services, AccessDecisionGate);
  const standingOver = (gate: typeof core) =>
    Layer.build(
      Layer.mergeAll(StaffStandingLive, StaffSessionReaderLive.pipe(Layer.provide(StaffStandingLive))).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(AccessDecisionGate, gate),
            Layer.succeed(CoreDatabase, { executor: database }),
            Layer.succeed(DatabaseIdentityEnrollmentContext, defineDatabaseIdentityEnrollment([])),
            Layer.succeed(CommercePortalAuthDatabase, realm),
            Layer.succeed(StaffImpersonations, store),
          ),
        ),
      ),
    );
  const standing = yield* standingOver(core);
  const silentStanding = yield* standingOver(Context.get(silent, AccessDecisionGate));
  const realmRoutes = (standingService: typeof standing) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(CommercePortalAuthSessionApi).pipe(
            Layer.provide(portalAuthSessionStandaloneApiLive),
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(StaffImpersonations, store),
                Layer.succeed(StaffStanding, Context.get(standingService, StaffStanding)),
                Layer.succeed(StaffServingShop, { redeem: shopOf, verify: shopOf }),
                Layer.succeed(CommercePortalAuthSessionLifecycle, lifecycle),
                Layer.succeed(CommercePortalAuthService, { api: auth.api }),
                Layer.succeed(CommercePortalAuthAudit, recorder),
                Layer.succeed(CommercePortalAuthConfig, configuration),
                Layer.succeed(CommercePortalAuthRecoveryRateLimitService, { consume: () => Effect.succeed(true) }),
              ),
            ),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      (routes) => Effect.promise(routes.dispose.bind(routes)).pipe(Effect.orDie),
    );
  const routes = yield* realmRoutes(standing);
  const silentRoutes = yield* realmRoutes(silentStanding);

  const makeTenant = Effect.fn('ActAsCustomerWorld.tenant')(function* makeTenant() {
    const ids = yield* Effect.all(
      {
        akros: uuid,
        companyAdmin: uuid,
        customer: uuid,
        foreignCustomer: uuid,
        otherCompany: uuid,
        owner: uuid,
        shoppingEmployee: uuid,
        staff: uuid,
        tenant: uuid,
      },
      { concurrency: 1 },
    );
    const tenantId = TenantIdSchema.make(ids.tenant);
    const principals = [
      ids.owner,
      ids.companyAdmin,
      ids.staff,
      ids.customer,
      ids.foreignCustomer,
      ids.shoppingEmployee,
    ];
    yield* seedTenantRows(admin, {
      legalEntityIds: [ids.akros, ids.otherCompany],
      moduleKeys: [MODULE],
      principals: principals.map((principalId) => ({ kind: 'human', principalId })),
      tenantId,
    });
    const owner = yield* scopeOf({ principalId: ids.owner, tenantId });
    const { catalogSnapshotId } = yield* Context.get(services, TenantAccessBootstrap).bootstrapTenantAccess({
      legalEntityIds: [LegalEntityIdSchema.make(ids.akros), LegalEntityIdSchema.make(ids.otherCompany)],
      modules: [{ descriptors: [startCustomerImpersonationAction.descriptor], moduleId: MODULE }],
      scope: owner,
    });
    const tenantScopeId = yield* tenantScopeIdOf(admin, tenantId);
    const akrosScopeId = yield* legalEntityScopeIdOf(admin, tenantId, ids.akros);
    for (const [principalId, kind] of [
      [ids.staff, 'member'],
      [ids.companyAdmin, 'access_admin'],
    ] as const) {
      yield* insertMembership(admin, tenantId, {
        kind: 'member',
        principalId,
        recordedBy: ids.owner,
        scopeId: tenantScopeId,
      });
      yield* insertMembership(admin, tenantId, {
        kind: 'member',
        principalId,
        recordedBy: ids.owner,
        scopeId: akrosScopeId,
      });
      if (kind !== 'member') {
        yield* insertMembership(admin, tenantId, { kind, principalId, recordedBy: ids.owner, scopeId: akrosScopeId });
      }
    }
    for (const principalId of [ids.owner, ids.companyAdmin, ids.staff]) {
      yield* admin.unsafe(
        `insert into core.principal_company_memberships (tenant_id, legal_entity_id, principal_id, affiliation, status)
           values ('${tenantId}', '${ids.akros}', '${principalId}', 'employee', 'active')`,
      );
    }
    yield* admin.unsafe(
      `insert into core.principal_auth_bindings
         (tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
       values ('${tenantId}', '${ids.shoppingEmployee}', '${STAFF_AUTHENTICATION_NAMESPACE_ID}', 'better-auth', 'user', gen_random_uuid()::text, 'active')`,
    );
    for (const [principalId, company] of [
      [ids.customer, ids.akros],
      [ids.shoppingEmployee, ids.akros],
      [ids.foreignCustomer, ids.otherCompany],
    ] as const) {
      const subject = `customer-${principalId}`;
      yield* admin.unsafe(
        `insert into commerce_auth."user" (id, name, email, email_verified) values ('${subject}', 'Jan Zákazník', '${subject}@example.test', true)`,
      );
      yield* admin.unsafe(customerRows({ company, principalId, subject, tenantId }));
    }
    const staffUser = `staff-${ids.staff}`;
    yield* admin.unsafe(
      `insert into auth."user" (id, name, email) values ('${staffUser}', 'Obsluha', '${staffUser}@example.test')`,
    );
    yield* admin.unsafe(
      `insert into auth.account (id, account_id, provider_id, user_id, password, updated_at)
         values ('${staffUser}', '${staffUser}', 'credential', '${staffUser}', 'hash-1', now())`,
    );
    const signIn = Effect.fn('ActAsCustomerWorld.signIn')(function* signIn() {
      const sessionId = (yield* uuid).replaceAll('-', '');
      yield* admin.unsafe(
        `insert into auth.session (id, expires_at, token, updated_at, user_id)
           values ('${sessionId}', now() + interval '8 hours', '${sessionId}', now(), '${staffUser}')`,
      );
      return sessionId;
    });
    const bearer = (shop: string) => `Bearer ${shop}:${tenantId}`;
    const shopIn = (company: string, storefrontAppId: string, tenant: string = tenantId): StaffShop => ({
      legalEntityId: company,
      storefrontAppId,
      tenantId: tenant,
    });
    shops.set(bearer('shop-a'), shopIn(ids.akros, 'shop-a'));
    shops.set(bearer('shop-b'), shopIn(ids.akros, 'shop-b'));
    shops.set(bearer('other-company'), shopIn(ids.otherCompany, 'shop-a'));
    shops.set(bearer('other-tenant'), shopIn(ids.akros, 'shop-a', yield* uuid));

    /** The operator's own steps: an empty company role, its one cell, one assignment; and taking that one away. */
    const grant = Effect.fn('ActAsCustomerWorld.grant')(function* grant(principalId: string, shop: string) {
      const [roleId, firstId, secondId, incarnation] = yield* Effect.all([uuid, uuid, uuid, uuid], { concurrency: 1 });
      const decidedAt = yield* DateTime.nowAsDate;
      yield* writeRoleCreation({
        catalogSnapshotId,
        cells: [],
        decidedAt,
        legalEntityId: LegalEntityIdSchema.make(ids.akros),
        name: `Zástup zákazníka ${shop}`,
        scope: owner,
        targetRevisionId: RoleRevisionIdSchema.make(firstId),
        targetRoleId: RoleIdSchema.make(roleId),
      });
      const changes = yield* AccessChangesStore;
      const state = yield* changes.loadTenantChanges(owner);
      const catalog = Option.getOrThrow(yield* changes.loadPublishedCatalog());
      const role = state.roles.find((one) => one.role.id === roleId);
      if (role === undefined) {
        return yield* Effect.die('the created role is not there');
      }
      const cell: Cell = {
        capabilityKey: actAsCustomerKey,
        mode: 'run',
        selector: { _tag: 'targets', recordKeys: [RecordKeySchema.make(shop)] },
      };
      const request = {
        catalog,
        cells: [cell],
        confirmedEffects: [],
        expectedRoleRevisionId: role.revision.id,
        role,
        targetRevisionId: RoleRevisionIdSchema.make(secondId),
      };
      const shown = yield* planRoleRevisionPreview(request);
      const planned = yield* planRoleRevision({
        ...request,
        confirmedEffects: shown.dangerous.map(({ effect, slot }) => ({ effect, slot })),
      });
      yield* writeRoleRevision({ catalogSnapshotId, decidedAt, edit: Option.getOrThrow(planned.edit), scope: owner });
      const people = yield* AccessPeopleCommands;
      const incarnationId = AssignmentIncarnationIdSchema.make(incarnation);
      yield* people.assignRole(owner, {
        holder: { _tag: 'Principal', principalId: PrincipalIdSchema.make(principalId) },
        incarnationId,
        roleId: RoleIdSchema.make(roleId),
        roleRevisionId: RoleRevisionIdSchema.make(secondId),
        scopeId: AccessScopeIdSchema.make(akrosScopeId),
      });
      return { revoke: people.unassignRole(owner, { incarnationId }) };
    }, Effect.provideContext(services));

    const environment = environmentOf(ids.akros);
    const runtimeOver = Effect.fn('ActAsCustomerWorld.runtime')(function* runtimeOver(
      access: typeof services | typeof silent,
    ) {
      return makeActionRuntime(
        { executor: database },
        makeActionRepository(random),
        { checkActionPermission: gateOnly },
        testOperationalScopeResolver,
        {
          ...openActionRuntimeOptions,
          accessDecision: yield* bindLiveActionAccessGate.pipe(Effect.provideContext(access)),
          ownerRegistration: commerceCustomerContextRegistration,
          resolveCompositionRevision: compositionRevision,
        },
      );
    });
    const runtime = yield* runtimeOver(services);
    const silentRuntime = yield* runtimeOver(silent);
    const newCode = Effect.sync(() => randomBytes(32).toString('base64url'));
    const start = Effect.fn('ActAsCustomerWorld.start')(function* start(
      input: {
        readonly as?: string;
        readonly customer?: string;
        readonly engine?: 'silent';
        readonly reason?: string;
        readonly shop?: string;
        readonly switchedTo?: string;
        readonly unarmed?: true;
        readonly via?: Partial<Parameters<typeof trustVerifiedGatewayPrincipalContext>[0]>;
      },
      sessionId: string,
    ) {
      const code = yield* newCode;
      const principalId = input.as ?? ids.staff;
      const payload = yield* Schema.decodeUnknownEffect(StartCustomerImpersonationPayloadSchema)({
        customerPrincipalId: input.customer ?? ids.customer,
        handoffDigest: createHash('sha256').update(code).digest('hex'),
        reason: input.reason ?? 'Ověření cen',
        storefrontAppId: input.shop ?? 'shop-a',
        testOrders: true,
      });
      const evidence = yield* captureRequestEvidence({
        cookies: { 'ontos-device': STAFF_BROWSER[SHOPPER_CLIENT_HEADERS.device] },
        headers: { 'user-agent': 'Mozilla/5.0 (admin) Chrome/140', 'x-real-ip': '203.0.113.9' },
        method: 'POST',
        peerAddress: Option.none(),
        url: '/commerce-customer-context/actions/start-customer-impersonation',
      });
      const { impersonationId } = yield* (input.engine === 'silent' ? silentRuntime : runtime)
        .runAction({
          payload,
          principal: trustVerifiedGatewayPrincipalContext(
            {
              authBindingId: principalId,
              authContextRef: `better-auth-session:${sessionId}`,
              authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
              authMethod: 'session',
              legalEntityId: ids.akros,
              principalId,
              tenantId,
              ...input.via,
            },
            COMPOSITION_REVISION,
          ),
          registration: startCustomerImpersonationAction,
          transport: { correlationId: yield* uuid, idempotencyKey: yield* uuid },
        })
        .pipe(
          Effect.provideService(StaffImpersonations, store),
          Effect.provideService(CurrentRequestEvidence, evidence),
          Effect.provideService(ConfigProvider.ConfigProvider, environment(input.switchedTo)),
        );
      // What the endpoint does once the Action has answered, which is after Core committed it.
      if (input.unarmed !== true) {
        yield* store.arm(impersonationId);
      }
      return { code, impersonationId };
    });

    const ask = (
      path: string,
      input: {
        readonly body?: Schema.JsonObject;
        readonly cookie?: string;
        /** The correlation the edge sends with every request; `none` leaves it out. */
        readonly correlation?: string;
        readonly engine?: 'silent';
        readonly operation?: string;
        readonly shop?: string;
        readonly switchedTo?: string;
      },
    ) =>
      Effect.promise(() => {
        const headers = new Headers({ 'content-type': 'application/json', origin: ORIGIN, ...STAFF_BROWSER });
        if (input.shop !== 'none') {
          headers.set('authorization', bearer(input.shop ?? 'shop-a'));
        }
        if (input.correlation !== 'none') {
          headers.set('x-correlation-id', input.correlation ?? randomUUID());
        }
        if (input.cookie !== undefined) {
          headers.set('cookie', input.cookie);
        }
        if (input.operation !== undefined) {
          headers.set(CUSTOMER_OPERATION_HEADER, input.operation);
        }
        const init =
          input.body === undefined ? { headers } : { body: JSON.stringify(input.body), headers, method: 'POST' };
        return (input.engine === 'silent' ? silentRoutes : routes).handler(
          new Request(`${ORIGIN}/api/portal-auth${path}`, init),
          Context.makeUnsafe<unknown>(new Map([[ConfigProvider.ConfigProvider.key, environment(input.switchedTo)]])),
        );
      });
    const redeem = (code: string, input: Omit<Parameters<typeof ask>[1], 'body'> = {}) =>
      ask('/sign-in/staff-impersonation', { ...input, body: { code } }).pipe(Effect.map(redeemed));
    /** One read of the session by the shop, as `/get-session` answers it: the status, or `anonymous` for no session. */
    const read = (cookie: string, input: Omit<Parameters<typeof ask>[1], 'body' | 'cookie'> = {}) =>
      ask('/get-session', { operation: 'me.read', ...input, cookie }).pipe(Effect.flatMap(answered));
    /**
     * One change of the customer's address book as the edge makes it: the session admitted for the route, then the
     * owner's real Action, both under the request's one correlation. The customer's own right is not this file's subject.
     */
    const customerRuntime = makeActionRuntime(
      { executor: database },
      makeActionRepository(random),
      { checkActionPermission: () => Effect.succeed('allowed') },
      testOperationalScopeResolver,
      {
        ...openActionRuntimeOptions,
        accessDecision: makeTestBoundAccessGate(testAccessSpecOf('allowed')).bound,
        ownerRegistration: commerceCustomerContextRegistration,
        resolveCompositionRevision: compositionRevision,
      },
    );
    const changeAddress = Effect.fn('ActAsCustomerWorld.changeAddress')(function* changeAddress(staff?: {
      readonly cookie: string;
      readonly operation: string;
    }) {
      const correlationId = yield* uuid;
      if (staff !== undefined) {
        const { status } = yield* read(staff.cookie, { correlation: correlationId, operation: staff.operation });
        if (status !== 200) {
          return yield* Effect.die(`the realm answered ${status}`);
        }
      }
      const [profile] = yield* admin.unsafe<{ readonly id: string }>(
        `select retail_customer_profile_id as id from commerce_customer_context.retail_portal_profile_bindings where principal_id = '${ids.customer}'`,
      );
      yield* customerRuntime
        .runAction({
          payload: {
            origin: {
              kind: 'COMMERCE_ONLY',
              postalAddress: { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' },
            },
            profile: {
              kind: 'RETAIL',
              profileRef: {
                moduleId: MODULE,
                resourceId: profile?.id ?? '',
                resourceType: 'commerce.customer-context.retail-customer-profile',
                tenantId,
              },
            },
            purposes: ['DELIVERY'],
            reason: 'Nová adresa',
          },
          principal: trustVerifiedGatewayPrincipalContext(
            {
              authBindingId: ids.customer,
              authContextRef: `better-auth-session:${COMMERCE_AUTHENTICATION_NAMESPACE_ID}:any`,
              authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
              authMethod: 'session',
              legalEntityId: ids.akros,
              principalId: ids.customer,
              tenantId,
            },
            COMPOSITION_REVISION,
          ),
          registration: addSavedAddressAction,
          transport: { correlationId, idempotencyKey: yield* uuid },
        })
        .pipe(Effect.provideContext(staffWriters));
      return correlationId;
    });
    /** Core's record of each change next to the realm's record of the staff request it was made in. */
    const joinedChanges = admin.unsafe<Readonly<Record<string, string>>>(
      `select i.correlation_id as correlation, i.action_invocation_id as invocation, i.action_key as action,
              a.principal_id as core_principal, p.acting_staff_principal_id as staff, p.staff_session_ref,
              p.customer_principal_id as customer, p.operation
         from core.audit_events a
         join core.action_invocations i on i.tenant_id = a.tenant_id and i.action_invocation_id = a.action_invocation_id
         join commerce_auth.portal_auth_audit_event p on p.tenant_id = i.tenant_id and p.correlation_id = i.correlation_id
        where a.tenant_id = '${tenantId}'
        order by i.started_at`,
    );
    const records = admin.unsafe<{
      readonly end_reason: string | null;
      readonly live_sessions: number;
      readonly session_id: string;
    }>(
      `select end_reason, session_id,
              (select count(*)::int from commerce_auth.session s where s.id = session_id) as live_sessions
         from commerce_auth.staff_impersonation where tenant_id = '${tenantId}' order by started_at`,
    );
    const audit = admin.unsafe<Readonly<Record<string, string | null>>>(
      `select replace(replace(event_type, 'commerce.portal-auth.staff-impersonation-', ''), '.v1', '') as event, operation,
              refusal_code, acting_staff_principal_id as staff, staff_session_ref, customer_principal_id as customer,
              storefront_app_id as shop, legal_entity_id as company, reason, ip, user_agent, device_id
         from commerce_auth.portal_auth_audit_event
        where tenant_id = '${tenantId}'
        order by recorded_at`,
    );
    const run = (statement: string) => admin.unsafe(statement).pipe(Effect.orDie, Effect.asVoid);
    /** What Core's own verification of the session finds, told only a Tenant. */
    const verify = (sessionId: string, askedTenant: string) =>
      Context.get(standing, StaffSessionReader)
        .readStanding(sessionId, askedTenant)
        .pipe(Effect.provideService(ConfigProvider.ConfigProvider, environment()));
    return {
      ...ids,
      admin,
      ask,
      audit,
      changeAddress,
      grant,
      joinedChanges,
      read,
      records,
      redeem,
      run,
      signIn,
      staffUser,
      start,
      tenantId,
      verify,
    };
  });
  /** The very login the realm runs as. */
  const runtime = yield* makeTestPgClient(urls.runtime, { maxConnections: 1 });
  return { makeTenant, runtime, store };
});

export class ActAsCustomerWorld extends Context.Service<ActAsCustomerWorld, Effect.Success<typeof makeWorld>>()(
  '@app/commerce-customer-context/tests/support/act-as-customer-world/ActAsCustomerWorld',
) {}

export const ActAsCustomerWorldLive = Layer.effect(ActAsCustomerWorld, makeWorld);
