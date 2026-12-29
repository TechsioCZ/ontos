import {
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Array as Arr, Context, Effect, FileSystem, Layer, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, rs } from 'effect-rstest';

import { TenantAccessBootstrapLive } from '../../../../packages/core-runtime/src/access/bootstrap/bootstrap-tenant-access.ts';
import { AccessCatalogModulesSchema } from '../../../../packages/core-runtime/src/access/catalog/module-schema.ts';
import {
  AccessChangesCommands,
  AccessChangesCommandsLive,
} from '../../../../packages/core-runtime/src/access/changes/commands.ts';
import { AccessChangesStoreLive } from '../../../../packages/core-runtime/src/access/changes/persistence/drizzle-store.ts';
import { AccessReleasePublicationStoreLive } from '../../../../packages/core-runtime/src/access/changes/persistence/publication-store.ts';
import { publishAccessCatalogRelease } from '../../../../packages/core-runtime/src/access/changes/release-publication.ts';
import { AccessChangesStore } from '../../../../packages/core-runtime/src/access/changes/persistence/store.ts';
import { followsFullAccess } from '../../../../packages/core-runtime/src/access/changes/release-roles.ts';
import type { RoleWithRevision } from '../../../../packages/core-runtime/src/access/changes/role-edits.ts';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '../../../../packages/core-runtime/src/access/compiler/spice-db-compiler.ts';
import { AccessCatalogSnapshotWriterLive } from '../../../../packages/core-runtime/src/access/intent/catalog-snapshot-writer.ts';
import { AccessMembershipStoreLive } from '../../../../packages/core-runtime/src/access/intent/memberships.ts';
import { AccessPeopleStoreLive } from '../../../../packages/core-runtime/src/access/intent/people-store.ts';
import { AccessProjectionCompiler } from '../../../../packages/core-runtime/src/access/intent/projection-compiler.ts';
import { AccessProjectionWriterLive } from '../../../../packages/core-runtime/src/access/intent/projection-writer.ts';
import { AccessTeamStoreLive } from '../../../../packages/core-runtime/src/access/intent/teams.ts';
import { TenantIntentLoaderLive } from '../../../../packages/core-runtime/src/access/intent/tenant-intent-loader.ts';
import { AccessWriteJournalStoreLive } from '../../../../packages/core-runtime/src/access/lifecycle/persistence/journal-store.ts';
import {
  AccessPeopleCommands,
  AccessPeopleCommandsLive,
} from '../../../../packages/core-runtime/src/access/lifecycle/people-service.ts';
import { TrustedPrincipalContextSchema } from '../../../../packages/core-runtime/src/actions/principal-context.ts';
import type { AccessCatalogModule } from '../../../../packages/core-runtime/src/authorization/access-declaration.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { STAGE_ACCOUNT_ROLE_FULL_ACCESS } from '../../../../packages/core-runtime/src/install/stage-access-holders.ts';
import { reconcileStageContextBootstraps } from '../../../../packages/core-runtime/src/install/stage-context-bootstrap.ts';
import type { OperationalScope } from '../../../../packages/core-runtime/src/operations/context.ts';
import { loadSpiceDbConfig } from '../../../../packages/core-runtime/src/permissions/config.ts';
import { createTemplateDatabase } from '../../../../packages/core-runtime/tests/support/access-scenarios/database.ts';
import { makeTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { SetRefreshIntervalPayloadSchema } from '../../shared/operator-contracts.ts';
import { SetRefreshIntervalResultSchema } from '../../shared/operator-contracts.ts';
import { storedState } from './operator-targets.fixture.ts';
import { mountChannelPublication } from './operator-http.fixture.ts';
import type { Caller } from './operator-http.fixture.ts';
import type { Mounted } from './operator-targets.fixture.ts';
import { scratchDatabase } from './scratch-database.fixture.ts';

/*
 * Tenants that existed before D27 (#1746, #2388): bootstrapped by Core's own operator path on a release that has no D27
 * entry, with D27 installed and its routes mounted afterwards. REAL: Core's access writers and commands, publication of
 * the checked catalog artifact, PostgreSQL, SpiceDB and the mounted routes. LABELLED TEST SETUP: the people, the gateway
 * key and the seeded targets. Each run keeps its own database, because a published release is global to one, and one
 * test file mounts it once, because a process reads its configuration once.
 */

const MODULE_KEY = 'commerce.channel-publication';
export const LIST_TARGETS = `${MODULE_KEY}.list-targets.read`;
const SET_INTERVAL = `${MODULE_KEY}.refresh-interval.set`;

/** The D27 module and Core's own Shell as the checked catalog artifact ships them. */
const releaseModules = Effect.gen(function* loadCatalog() {
  const fileSystem = yield* FileSystem.FileSystem;
  const source = yield* fileSystem.readFileString(
    new URL('../../../../topology/authorization-catalog.json', import.meta.url).pathname,
  );
  const artifact = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ modules: AccessCatalogModulesSchema })),
  )(source);
  const moduleOf = (moduleId: string) =>
    Effect.fromOption(Option.fromUndefinedOr(artifact.modules.find((module) => module.moduleId === moduleId)));
  const [shell, party, publication] = yield* Effect.all([
    moduleOf('core.shell'),
    moduleOf('party.registry'),
    moduleOf(MODULE_KEY),
  ]);
  const before: readonly AccessCatalogModule[] = [party, shell];
  return { after: [...before, publication], before };
}).pipe(Effect.orDie);

/** Core's access services over one database and the environment's SpiceDB, as the Shell composes them. */
const coreAccess = Effect.fnUntraced(function* coreAccess(runtime: PgClient.PgClient) {
  const spiceDb = yield* loadSpiceDbConfig().pipe(Effect.orDie);
  const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
  const transport = makeAccessProjectionTransport(spiceDb);
  yield* Effect.addFinalizer(() => Effect.sync(transport.close));
  const platforms = Layer.mergeAll(
    makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([])),
    Layer.succeed(CoreDatabase, { executor }),
    Layer.succeed(AccessProjectionCompiler, makeAccessProjectionCompiler(transport)),
    NodeServices.layer,
  );
  const stores = Layer.mergeAll(
    platforms,
    TenantIntentLoaderLive.pipe(Layer.provide(platforms)),
    AccessWriteJournalStoreLive.pipe(Layer.provide(platforms)),
    AccessChangesStoreLive.pipe(Layer.provide(platforms)),
    AccessMembershipStoreLive.pipe(Layer.provide(platforms)),
    AccessPeopleStoreLive.pipe(Layer.provide(platforms)),
    AccessTeamStoreLive.pipe(Layer.provide(platforms)),
    AccessReleasePublicationStoreLive.pipe(Layer.provide(platforms)),
  );
  const catalog = AccessCatalogSnapshotWriterLive.pipe(Layer.provide(stores));
  const writer = AccessProjectionWriterLive.pipe(Layer.provide(stores));
  const context: Core = yield* Layer.build(
    Layer.mergeAll(
      catalog,
      writer,
      TenantAccessBootstrapLive.pipe(Layer.provide(Layer.mergeAll(stores, catalog, writer))),
      AccessChangesCommandsLive.pipe(Layer.provide(Layer.mergeAll(stores, writer))),
      AccessPeopleCommandsLive.pipe(Layer.provide(Layer.mergeAll(stores, writer))),
      stores,
    ),
  );
  return context;
});

export type Core = Context.Context<
  | CoreDatabase
  | Layer.Success<
      | ReturnType<typeof makeDatabaseIdentityEnrollmentLive>
      | typeof AccessCatalogSnapshotWriterLive
      | typeof AccessProjectionWriterLive
      | typeof TenantAccessBootstrapLive
      | typeof AccessChangesCommandsLive
      | typeof AccessPeopleCommandsLive
      | typeof TenantIntentLoaderLive
      | typeof AccessChangesStoreLive
      | typeof AccessMembershipStoreLive
      | typeof AccessPeopleStoreLive
      | typeof AccessTeamStoreLive
      | typeof AccessReleasePublicationStoreLive
    >
>;

export const newId = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4()).pipe(Effect.orDie);

/** One person of a Tenant as the gateway names them. */
const newPerson = Effect.fnUntraced(function* newPerson(tenantId: string, displayName: string) {
  const caller: Caller = {
    authBindingId: yield* newId,
    authContextRef: `session:existing-tenant:${displayName}`,
    authMethod: 'session',
    principalId: yield* newId,
    tenantId,
  };
  return { caller, displayName };
});

type Person = Effect.Success<ReturnType<typeof newPerson>>;

const accountOf = ({ caller, displayName }: Person, roles: readonly (typeof STAGE_ACCOUNT_ROLE_FULL_ACCESS)[]) => ({
  authBindingId: caller.authBindingId,
  displayName,
  owner: false,
  principalId: caller.principalId,
  providerUserId: `auth-${caller.principalId}`,
  roles,
});

const ownerTenant = Effect.fnUntraced(function* ownerTenant() {
  const tenantId = yield* newId;
  const owner = yield* newPerson(tenantId, 'Owner');
  const bootstrap = {
    accounts: [{ ...accountOf(owner, []), owner: true }],
    tenant: {
      defaultLocale: 'cs',
      displayName: 'Existing tenant',
      legalEntity: {
        legalEntityId: yield* newId,
        legalName: 'Existing tenant s.r.o.',
        registrationCountry: 'CZ',
        registrationNumber: 'D27-1',
      },
      moduleKey: 'party.registry',
      moduleStateId: yield* newId,
      slug: `existing-${tenantId}`,
      tenantId,
    },
  };
  return { bootstrap, owner: owner.caller, tenantId };
});

export const scopeOf = (caller: Caller) =>
  Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authBindingId: caller.authBindingId,
    authContextRef: caller.authContextRef,
    authMethod: 'session',
    principalId: caller.principalId,
    tenantId: caller.tenantId,
  }).pipe(
    Effect.map((context): OperationalScope => ({ ...context, correlationId: 'existing-tenant' })),
    Effect.orDie,
  );

/** The Tenant's Role that still is the full-access template, known by its provenance and never by its name. */
export const fullAccessOf = (core: Core, scope: OperationalScope) =>
  Context.get(core, AccessChangesStore)
    .loadTenantChanges(scope)
    .pipe(
      Effect.flatMap(({ roles }) =>
        Effect.fromOption(Option.fromUndefinedOr(roles.find((role) => followsFullAccess(role)))),
      ),
      Effect.orDie,
    );

export const endTenantAssignment = Effect.fnUntraced(function* endTenantAssignment(
  core: Core,
  owner: OperationalScope,
  person: Caller,
  { role }: RoleWithRevision,
) {
  const people = Context.get(core, AccessPeopleCommands);
  const { assignments, scopes, tenantScopeId } = yield* people.read(owner);
  const held = assignments.filter(
    ({ holder, roleId, status }) =>
      status === 'active' &&
      roleId === role.id &&
      Predicate.isTagged(holder, 'Principal') &&
      holder.principalId === person.principalId,
  );
  const companyScope = scopes.find(({ legalEntityId }) => legalEntityId !== undefined);
  const tenant = yield* Effect.fromOption(Arr.findFirst(held, ({ scopeId }) => scopeId === tenantScopeId));
  const company = yield* Effect.fromOption(Arr.findFirst(held, ({ scopeId }) => scopeId === companyScope?.scopeId));
  yield* people.unassignRole(owner, { incarnationId: tenant.incarnationId });
  const after = yield* people.read(owner);
  expect(after.assignments).toContainEqual(
    expect.objectContaining({ incarnationId: tenant.incarnationId, status: 'revoked' }),
  );
  expect(after.assignments).toContainEqual(company);
}, Effect.orDie);

/** Every stored revision of one Role, oldest first. */
export const revisionsOf = (mounted: Mounted, { role }: RoleWithRevision) =>
  mounted.administrator`
    SELECT revision::int, provenance, template_key, created_by::text AS author, catalog_snapshot_id::text AS catalog
      FROM core.access_role_revisions
     WHERE tenant_id = ${role.tenantId} AND role_id = ${role.id}
     ORDER BY revision
  `.pipe(Effect.orDie);

type Interval = typeof SetRefreshIntervalPayloadSchema.Type;

export const askedBy = Effect.fnUntraced(function* askedBy(mounted: Mounted, caller: Caller, interval: Interval) {
  const list = yield* mounted.read(caller, 'list-targets', {});
  const change = yield* mounted.post(caller, 'set-refresh-interval', interval);
  return { change, list };
});

export const REFUSED = { change: { body: { code: 'action_permission_denied' }, status: 403 }, list: { status: 403 } };
export const listed = (targetId: string) => ({
  body: { items: expect.arrayContaining([expect.objectContaining({ targetId })]) },
  status: 200,
});

/** A successful change must advance this feed and leave the other target untouched. */
export const updateInterval = Effect.fnUntraced(function* updateInterval(
  mounted: Mounted,
  caller: Caller,
  interval: Interval,
  before: Effect.Success<ReturnType<typeof storedState>>,
) {
  const { expectedScheduleVersion, intervalSeconds, targetId } = interval;
  expect(before).toHaveLength(2);
  expect(before[0]).toMatchObject({ schedule_version: expectedScheduleVersion, target_id: targetId });
  expect(before[0]?.interval_seconds).not.toBe(intervalSeconds);
  const { change, list } = yield* askedBy(mounted, caller, interval);
  expect(list).toMatchObject(listed(targetId));
  expect(change.status).toBe(200);
  const result = yield* Schema.decodeUnknownEffect(SetRefreshIntervalResultSchema)(change.body);
  expect(result).toEqual({ intervalSeconds, outcome: 'UPDATED', scheduleVersion: expectedScheduleVersion + 1 });
  const stored = yield* storedState(mounted, caller.tenantId);
  expect(stored).toEqual([
    { ...before[0], interval_seconds: intervalSeconds, schedule_version: result.scheduleVersion },
    before[1],
  ]);
  return { scheduleVersion: result.scheduleVersion, stored };
}, Effect.orDie);

/** Tenants bootstrapped on the release before D27, with D27 installed and mounted, in a database of their own. */
export const existingTenants = Effect.fnUntraced(function* existingTenants() {
  const local = yield* ownerTenant();
  const other = yield* ownerTenant();
  const colleague = yield* newPerson(local.tenantId, 'Colleague');
  const former = yield* newPerson(local.tenantId, 'Former colleague');
  const reader = yield* newPerson(local.tenantId, 'Reader');
  for (const person of [colleague, former, reader]) {
    local.bootstrap.accounts.push(accountOf(person, [STAGE_ACCOUNT_ROLE_FULL_ACCESS]));
  }
  const tenants = [local, other];
  const tenant = { ...local, colleague: colleague.caller, former: former.caller, reader: reader.caller };

  const database = yield* scratchDatabase;
  yield* createTemplateDatabase(database.admin);
  yield* Effect.addFinalizer(() => Effect.sync(() => rs.unstubAllEnvs()));
  rs.stubEnv('DATABASE_ADMIN_URL', database.adminUrl);
  rs.stubEnv('DATABASE_URL', database.runtimeUrl);
  expect((yield* loadDatabaseConnectionPair()).runtime.connectionString).toBe(database.runtimeUrl);

  const release = yield* releaseModules;
  const core = yield* coreAccess(database.runtime);
  yield* reconcileStageContextBootstraps(
    {
      attachedLogins: [],
      retiredPrincipals: [],
      retiredTenants: [],
      tenants: tenants.map(({ bootstrap }) => bootstrap),
    },
    {
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      composition: { contracts: [] },
      modules: release.before,
    },
  ).pipe(Effect.provide(core));
  for (const { tenantId } of tenants) {
    yield* database.admin.unsafe(
      `insert into core.tenant_module_states (tenant_module_state_id, tenant_id, module_key, state)
       values (gen_random_uuid(), '${tenantId}', '${MODULE_KEY}', 'active')`,
    );
  }

  // Loaded afresh after the database is named: Core's layers take the environment when their module loads.
  rs.resetModules();
  const api = yield* Effect.promise(async () => await import('../../api/index.ts'));
  const mounted = yield* mountChannelPublication(api.makeChannelPublicationApiRuntime);
  /** The promotion step: the later release is published and each Tenant's Novinky items are recorded. */
  const publish = publishAccessCatalogRelease({ modules: release.after }).pipe(
    Effect.provide(core),
    Effect.tap((report) =>
      Effect.sync(() =>
        expect(report).toMatchObject({ incompleteTenants: [], outcome: 'published', tenants: tenants.length }),
      ),
    ),
    Effect.flatMap(({ catalogSnapshotId }) => Effect.fromOption(Option.fromUndefinedOr(catalogSnapshotId))),
    Effect.orDie,
  );
  return { core, mounted, other, publish, tenant };
}, Effect.orDie);

/** The Novinky items of the two D27 operations. */
export const itemsOf = Effect.fnUntraced(function* itemsOf(core: Core, scope: OperationalScope) {
  const { decisions, items } = yield* Context.get(core, AccessChangesCommands).read(scope);
  const itemOf = (key: string) =>
    Effect.fromOption(Option.fromUndefinedOr(items.find(({ capabilityKey }) => capabilityKey === key)));
  return { change: yield* itemOf(SET_INTERVAL), decisions, list: yield* itemOf(LIST_TARGETS) };
}, Effect.orDie);
