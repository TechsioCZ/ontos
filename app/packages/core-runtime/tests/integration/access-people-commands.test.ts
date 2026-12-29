import { publishAccessCatalogRelease } from '../../src/access/changes/release-publication.ts';
import type { PublishAccessReleaseInput } from '../../src/access/changes/release-publication.ts';
import { AccessReleasePublicationStoreLive } from '../../src/access/changes/persistence/publication-store.ts';
import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { AccessEnforcementPortsLive } from '../../src/actions/runtime-wiring.ts';
import { TenantAccessBootstrap, TenantAccessBootstrapLive } from '../../src/access/bootstrap/index.ts';
import { compileFullAccessRole } from '../../src/access/bootstrap/full-access-role.ts';
import { buildAccessCatalogRelease } from '../../src/access/catalog/release.ts';
import { legalEntityScopeId, tenantContextScopeId } from '../../src/access/bootstrap/persistence.ts';
import { AccessChangesStoreLive } from '../../src/access/changes/persistence/drizzle-store.ts';
import { AccessChangesStore } from '../../src/access/changes/persistence/store.ts';
import { writeRoleCreation } from '../../src/access/changes/role-revision.ts';
import { CoreAuthorizationProjectionCompilerLive } from '../../src/access/compiler/spice-db-compiler.ts';
import type { AccessDecision } from '../../src/access/decision/contract.ts';
import { AccessDecisionGate } from '../../src/access/enforcement/contract.ts';
import { AccessDecisionLive } from '../../src/access/enforcement/service.ts';
import {
  AssignmentIncarnationIdSchema,
  CapabilityKeySchema,
  CurrencyCodeSchema,
  DelegationIdSchema,
  LegalEntityIdSchema,
  ModuleKeySchema,
  PrincipalIdSchema,
  RoleIdSchema,
  RoleRevisionIdSchema,
  TenantIdSchema,
} from '../../src/access/ids.ts';
import type {
  AssignmentIncarnationId,
  LegalEntityId,
  PrincipalId,
  RoleId,
  RoleRevisionId,
  TenantId,
} from '../../src/access/ids.ts';
import type { CatalogSnapshot, CatalogSnapshotEntry, Cell } from '../../src/access/model.ts';
import { AssignmentSchema } from '../../src/access/model.ts';
import { AccessCatalogSnapshotWriterLive } from '../../src/access/intent/catalog-snapshot-writer.ts';
import { AccessMembershipIdSchema, AccessMembershipStoreLive } from '../../src/access/intent/memberships.ts';
import { AccessPeopleDirectory, AccessPeopleDirectoryLive } from '../../src/access/intent/people-directory.ts';
import {
  AccessPeopleStore,
  AccessPeopleStoreLive,
  PEOPLE_CHANGE_LOCK_NAMESPACE,
} from '../../src/access/intent/people-store.ts';
import { AccessProjectionWriter, AccessProjectionWriterLive } from '../../src/access/intent/projection-writer.ts';
import { AccessTeamStore, makeAccessTeamDrizzleStore } from '../../src/access/intent/teams.ts';
import { TenantIntentLoader, TenantIntentLoaderLive } from '../../src/access/intent/tenant-intent-loader.ts';
import { AccessWriteJournalStoreLive } from '../../src/access/lifecycle/persistence/journal-store.ts';
import { AccessPeopleCommands, AccessPeopleCommandsLive } from '../../src/access/lifecycle/people-service.ts';
import type { GrantDelegationCommand } from '../../src/access/lifecycle/people-service.ts';
import { decodeAccessDeclarationOrThrow } from '../../src/authorization/access-declaration.ts';
import type { AccessCatalogModule, AccessDeclarationInput } from '../../src/authorization/access-declaration.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import { coreRelations } from '../../src/db/schema.ts';
import {
  RELEASE_ACTOR_DISPLAY_NAME,
  RELEASE_ACTOR_WORKLOAD_KEY,
  followReleaseFullAccess,
  releaseActorId,
} from '../../src/install/release-full-access.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { insertTenantStatement } from '../support/access-scenarios/database.ts';
import { acquireScenarioDatabase, projectionScenarioLayer } from '../support/access-scenarios/template.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

/*
 * The people commands (`lifecycle/people-service.ts`) on the real stores, the single projection writer and
 * the real gate. A role the owner creates and then assigns through the people commands grants its cells
 * once reconciled, because the assignment writes the role's grant incarnations in its scope; and a
 * delegation is granted by the acting person to the manager it names, never by a person to themselves.
 */
const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;

const MODULE = 'desk.notes';
const NOTE_READ = 'desk.notes.note.read';
const NOTE_DELETE = 'desk.notes.note.delete';
const NOTE_ARCHIVE = 'desk.notes.note.archive';

const entrypoint = (key: string, access: 'read' | 'write') =>
  defineTenantModuleEntrypoint({
    access,
    authorization: { kind: 'protected' },
    entrypointKey: key,
    moduleKey: MODULE,
    role: access === 'read' ? 'api' : 'action',
  });
const declaration = (key: string, kind: 'action' | 'read'): AccessDeclarationInput => ({
  key,
  kind,
  modes: kind === 'read' ? ['run'] : ['run', 'propose'],
  placement: { group: 'desk', level: 'basic' },
  risk: 'sensitive',
  selectors: [],
});

const noteRead = declaration(NOTE_READ, 'read');
const noteDelete = declaration(NOTE_DELETE, 'action');
const noteReadEntrypoint = entrypoint('desk.notes.api.note-read', 'read');
const noteDeleteEntrypoint = entrypoint('desk.notes.note-delete', 'write');
const modules: readonly AccessCatalogModule[] = [
  {
    descriptors: [
      { accessDeclaration: noteRead, entrypoint: noteReadEntrypoint },
      { accessDeclaration: noteDelete, entrypoint: noteDeleteEntrypoint },
    ],
    moduleId: MODULE,
  },
];
/** The module's next release: everything it published before, plus one new action. */
const nextModules: readonly AccessCatalogModule[] = [
  {
    descriptors: [
      ...modules.flatMap(({ descriptors }) => descriptors),
      {
        accessDeclaration: declaration(NOTE_ARCHIVE, 'action'),
        entrypoint: entrypoint('desk.notes.note-archive', 'write'),
      },
    ],
    moduleId: MODULE,
  },
];
const noteReadCarrier = { accessDeclaration: decodeAccessDeclarationOrThrow(noteRead, noteReadEntrypoint) };
const noteDeleteCarrier = { accessDeclaration: decodeAccessDeclarationOrThrow(noteDelete, noteDeleteEntrypoint) };

const noteArchiveCarrier = {
  accessDeclaration: decodeAccessDeclarationOrThrow(
    declaration(NOTE_ARCHIVE, 'action'),
    entrypoint('desk.notes.note-archive', 'write'),
  ),
};

const owner = PrincipalIdSchema.make(uid(2));
const colleague = PrincipalIdSchema.make(uid(3));
const teammate = PrincipalIdSchema.make(uid(4));
const company = LegalEntityIdSchema.make(uid(6));
/** A second company of the tenant, so a case can show authority staying where it was granted. */
const otherCompany = LegalEntityIdSchema.make(uid(7));

/** The tenant as the product creates it: identity rows and one installed module, never any access. */
const seedTenant = (admin: PgClient.PgClient, tenantId: TenantId) =>
  Effect.forEach(
    [
      insertTenantStatement(tenantId),
      `insert into core.legal_entities
         (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status) values
         ('${company}', '${tenantId}', 'Kancelář s.r.o.', 'CZ', '12345678', 'active'),
         ('${otherCompany}', '${tenantId}', 'Sklad s.r.o.', 'CZ', '87654321', 'active')`,
      `insert into core.principals (tenant_id, principal_id, kind, display_name, status) values
         ('${tenantId}', '${owner}', 'human', 'Vlastník', 'active'),
         ('${tenantId}', '${colleague}', 'human', 'Kolegyně', 'active'),
         ('${tenantId}', '${teammate}', 'human', 'Kolega', 'active')`,
      `insert into core.tenant_module_states (tenant_module_state_id, tenant_id, module_key, state) values
         ('${uid(8)}', '${tenantId}', '${MODULE}', 'active')`,
    ],
    (statement) => admin.unsafe(statement).pipe(Effect.orDie),
    { concurrency: 1, discard: true },
  );

/** The owner made both colleagues members of the tenant and the company before any of this. */
const seedMembers = (admin: PgClient.PgClient, tenantId: TenantId) =>
  admin
    .unsafe(
      `insert into core.access_memberships
         (membership_id, tenant_id, scope_id, principal_id, kind, status, valid_from, recorded_by) values
         ('${uid(20)}', '${tenantId}', '${tenantContextScopeId(tenantId)}', '${colleague}', 'member', 'active',
          now() - interval '1 day', '${owner}'),
         ('${uid(21)}', '${tenantId}', '${legalEntityScopeId(tenantId, company)}', '${colleague}', 'member', 'active',
          now() - interval '1 day', '${owner}'),
         ('${uid(22)}', '${tenantId}', '${tenantContextScopeId(tenantId)}', '${teammate}', 'member', 'active',
          now() - interval '1 day', '${owner}'),
         ('${uid(23)}', '${tenantId}', '${legalEntityScopeId(tenantId, company)}', '${teammate}', 'member', 'active',
          now() - interval '1 day', '${owner}')`,
    )
    .pipe(Effect.orDie);

/** One trusted request scope: the acting principal, the tenant and, when given, the selected company (O66). */
const scopeFor = (tenantId: TenantId, principalId: PrincipalId, legalEntityId?: LegalEntityId) => {
  const session = {
    authBindingId: uid(300),
    authContextRef: 'session:access-people-commands:1',
    authMethod: 'session' as const,
    principalId,
    tenantId,
  };
  return Schema.decodeEffect(TrustedPrincipalContextSchema)(
    legalEntityId === undefined ? session : { ...session, legalEntityId },
  ).pipe(
    Effect.map((context) => ({ ...context, correlationId: 'access-people-commands' }) satisfies OperationalScope),
    Effect.orDie,
  );
};

interface Tenant {
  readonly admin: PgClient.PgClient;
  /** The cells the full-access role compiles for one capability of the first release. */
  readonly cellsOf: (capabilityKey: string) => readonly Cell[];
  readonly changes: (typeof AccessChangesStore)['Service'];
  readonly context: Context.Context<
    AccessChangesStore | AccessProjectionWriter | CoreDatabase | TenantIntentLoader | DatabaseIdentityEnrollmentContext
  >;
  /** Creates a company role of exactly the named capability, as the role editor does, by the owner. */
  readonly createRole: (
    capabilityKey: string,
    legalEntityId?: LegalEntityId,
  ) => Effect.Effect<{ roleId: RoleId; roleRevisionId: RoleRevisionId }>;
  readonly directory: (typeof AccessPeopleDirectory)['Service'];
  readonly gate: (typeof AccessDecisionGate)['Service'];
  /** The runtime login's intent reader: a successor's publication re-plans every tenant through it. */
  readonly intent: (typeof TenantIntentLoader)['Service'];
  readonly newIncarnationId: Effect.Effect<AssignmentIncarnationId>;
  /** Two fresh membership ids, as the BFF mints them for one admission. */
  readonly newMembershipIds: Effect.Effect<{
    readonly companyMembershipId: typeof AccessMembershipIdSchema.Type;
    readonly tenantMembershipId: typeof AccessMembershipIdSchema.Type;
  }>;
  readonly owner: OperationalScope;
  readonly people: (typeof AccessPeopleCommands)['Service'];
  readonly peopleStore: (typeof AccessPeopleStore)['Service'];
  readonly projection: (typeof AccessProjectionWriter)['Service'];
  readonly release: CatalogSnapshot;
  readonly runtime: PgClient.PgClient;
  readonly tenantId: TenantId;
}

/**
 * One tenant of this suite's own: a database with the committed schema, the identity rows of a real tenant
 * bootstrapped by its owner, two plain members, and a SpiceDB carrying the v2 schema.
 */
const withTenant = <Value, Failure>(run: (tenant: Tenant) => Effect.Effect<Value, Failure>) =>
  Effect.gen(function* tenantScenario() {
    const crypto = yield* SecureRandom.SecureRandom;
    const { admin, runtimeUrl } = yield* acquireScenarioDatabase(2);
    const tenantId = TenantIdSchema.make(yield* crypto.uuidV4());
    yield* seedTenant(admin, tenantId);
    const runtime = yield* makeTestPgClient(runtimeUrl, {
      maxConnections: 3,
    });
    const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
    const platforms = Layer.mergeAll(
      Layer.succeed(CoreDatabase, { executor }),
      Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
      CoreAuthorizationProjectionCompilerLive,
      NodeServices.layer,
    );
    const stores = Layer.mergeAll(
      platforms,
      TenantIntentLoaderLive.pipe(Layer.provide(platforms)),
      AccessWriteJournalStoreLive.pipe(Layer.provide(platforms)),
      AccessChangesStoreLive.pipe(Layer.provide(platforms)),
      AccessMembershipStoreLive.pipe(Layer.provide(platforms)),
      AccessPeopleStoreLive.pipe(Layer.provide(platforms)),
      AccessPeopleDirectoryLive.pipe(Layer.provide(platforms)),
      Layer.succeed(
        AccessTeamStore,
        makeAccessTeamDrizzleStore({ enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT, executor }),
      ),
    );
    const base = Layer.mergeAll(
      stores,
      AccessCatalogSnapshotWriterLive.pipe(Layer.provide(stores)),
      AccessProjectionWriterLive.pipe(Layer.provide(stores)),
    );
    const context = yield* Layer.build(
      Layer.mergeAll(
        base,
        TenantAccessBootstrapLive.pipe(Layer.provide(base)),
        AccessDecisionLive.pipe(Layer.provide(AccessEnforcementPortsLive), Layer.provide(base)),
        AccessPeopleCommandsLive.pipe(Layer.provide(base)),
      ),
    );
    const ownerScope = yield* scopeFor(tenantId, owner);
    // The owner's bootstrap is the only access the tenant starts with: the release, the scopes and its role.
    yield* Context.get(context, TenantAccessBootstrap)
      .bootstrapTenantAccess({ legalEntityIds: [company, otherCompany], modules, scope: ownerScope })
      .pipe(
        Effect.mapError((cause) => new Error(`${cause.code}: ${cause.reason}`)),
        Effect.orDie,
      );
    yield* seedMembers(admin, tenantId);
    const release = Option.getOrThrow(
      yield* Context.get(context, AccessPeopleStore).loadCatalogSnapshot(ownerScope).pipe(Effect.orDie),
    );
    const { cells } = yield* Effect.fromResult(compileFullAccessRole(release)).pipe(Effect.orDie);
    const cellsOf = (capabilityKey: string) => cells.filter((cell) => cell.capabilityKey === capabilityKey);
    const createRole = (capabilityKey: string, legalEntityId: LegalEntityId = company) => {
      const roleCells = cellsOf(capabilityKey);
      return Effect.gen(function* createRoleEffect() {
        const [roleUuid, revisionUuid] = yield* Effect.all([crypto.uuidV4(), crypto.uuidV4()]);
        const created = yield* writeRoleCreation({
          catalogSnapshotId: release.id,
          cells: roleCells,
          decidedAt: yield* DateTime.nowAsDate,
          legalEntityId,
          name: `Role of ${capabilityKey}`,
          scope: ownerScope,
          targetRevisionId: RoleRevisionIdSchema.make(revisionUuid),
          targetRoleId: RoleIdSchema.make(roleUuid),
        });
        return { roleId: created.roleId, roleRevisionId: created.roleRevisionId };
      }).pipe(Effect.provideContext(context), Effect.orDie);
    };
    const newMembershipId = crypto.uuidV4().pipe(
      Effect.map((uuid) => AccessMembershipIdSchema.make(uuid)),
      Effect.orDie,
    );
    return yield* run({
      admin,
      cellsOf,
      changes: Context.get(context, AccessChangesStore),
      context,
      createRole,
      directory: Context.get(context, AccessPeopleDirectory),
      gate: Context.get(context, AccessDecisionGate),
      intent: Context.get(context, TenantIntentLoader),
      newIncarnationId: crypto.uuidV4().pipe(
        Effect.map((uuid) => AssignmentIncarnationIdSchema.make(uuid)),
        Effect.orDie,
      ),
      newMembershipIds: Effect.all({ companyMembershipId: newMembershipId, tenantMembershipId: newMembershipId }),
      owner: ownerScope,
      people: Context.get(context, AccessPeopleCommands),
      peopleStore: Context.get(context, AccessPeopleStore),
      projection: Context.get(context, AccessProjectionWriter),
      release,
      runtime,
      tenantId,
    });
  }).pipe(Effect.scoped);

/** The engine tokens the tenant's committed projection writes published: at most one row per tenant. */
const projectionTokensOf = (tenant: Tenant) =>
  tenant.admin
    .unsafe<{ readonly projection_token: string }>(
      `select projection_token from core.access_projection_tokens where tenant_id = '${tenant.tenantId}'`,
    )
    .pipe(
      Effect.map((rows) => rows.map((row) => row.projection_token)),
      Effect.orDie,
    );

/** The instant the gate decides at: after every row the write path records, so no case reads a clock. */
const decisionAt = DateTime.toDateUtc(DateTime.makeUnsafe('2030-01-01T00:00:00Z'));

const decide = (
  tenant: Tenant,
  carrier: typeof noteReadCarrier,
  principalId: PrincipalId,
  legalEntityId: LegalEntityId = company,
): Effect.Effect<AccessDecision> =>
  Effect.flatMap(scopeFor(tenant.tenantId, principalId, legalEntityId), (scope) =>
    tenant.gate.decide({ carrier, legalEntityScope: 'required', now: decisionAt, scope }),
  );

const incarnationsOf = (tenant: Tenant, roleId: RoleId) =>
  tenant.admin
    .unsafe<{ readonly capability_key: string; readonly scope_id: string; readonly status: string }>(
      `select capability_key, scope_id::text, status from core.access_grant_incarnations
        where tenant_id = '${tenant.tenantId}' and role_id = '${roleId}' order by capability_key, mode`,
    )
    .pipe(Effect.orDie);

/**
 * How many backends of the suite's database wait on a lock another transaction holds. The query pauses
 * on the server first, so polling it paces itself without an Effect timer.
 */
const blockedBackends = (tenant: Tenant) =>
  tenant.admin
    .unsafe<{ readonly blocked: number }>(
      `select count(*)::int as blocked from pg_stat_activity, pg_sleep(0.02)
        where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`,
    )
    .pipe(
      Effect.map(([row]) => row?.blocked ?? 0),
      Effect.orDie,
    );

/** Polls, for at most about ten seconds, until the database reaches the interleaving a case needs. */
const eventually = (check: Effect.Effect<boolean>, attempts = 500): Effect.Effect<void> =>
  check.pipe(
    Effect.flatMap((reached) => {
      if (reached) {
        return Effect.void;
      }
      return attempts > 1
        ? eventually(check, attempts - 1)
        : Effect.die(new Error('the expected lock interleaving was never reached'));
    }),
  );

type CreatedRole = Effect.Success<ReturnType<Tenant['createRole']>>;

/** One company assignment by the acting person, under a fresh incarnation. */
const assignInCompany = (
  tenant: Tenant,
  actor: OperationalScope,
  principalId: PrincipalId,
  role: CreatedRole,
  legalEntityId: LegalEntityId = company,
) =>
  Effect.gen(function* assignInCompanyEffect() {
    return yield* tenant.people.assignRole(actor, {
      holder: { _tag: 'Principal', principalId },
      incarnationId: yield* tenant.newIncarnationId,
      roleId: role.roleId,
      roleRevisionId: role.roleRevisionId,
      scopeId: legalEntityScopeId(tenant.tenantId, legalEntityId),
    });
  });

/** A person of the tenant, as the identity module creates them; nobody grants them access here. */
const seedPerson = (tenant: Tenant, principalId: PrincipalId, status: 'active' | 'disabled' = 'active') =>
  tenant.admin
    .unsafe(
      `insert into core.principals (tenant_id, principal_id, kind, display_name, status) values
         ('${tenant.tenantId}', '${principalId}', 'human', 'Nováček ${principalId.slice(-4)}', '${status}')`,
    )
    .pipe(Effect.orDie);

/** The person's company directory membership, as `core.identity.set-company-membership` records it. */
const seedDirectory = (
  tenant: Tenant,
  principalId: PrincipalId,
  status: 'invited' | 'active' | 'disabled' | 'departed',
  legalEntityId: LegalEntityId = company,
) =>
  tenant.admin
    .unsafe(
      `insert into core.principal_company_memberships (tenant_id, legal_entity_id, principal_id, affiliation, status)
         values ('${tenant.tenantId}', '${legalEntityId}', '${principalId}', 'employee', '${status}')`,
    )
    .pipe(Effect.orDie);

/** One admission by the acting person, under two fresh membership ids. */
const admit = (
  tenant: Tenant,
  actor: OperationalScope,
  principalId: PrincipalId,
  legalEntityId: LegalEntityId = company,
) =>
  tenant.newMembershipIds.pipe(
    Effect.flatMap((minted) =>
      tenant.people.admitMember(actor, { ...minted, holder: { _tag: 'Principal', principalId }, legalEntityId }),
    ),
  );

/** The code an admission by the owner is refused with. */
const admissionRefusal = (tenant: Tenant, principalId: PrincipalId) =>
  Effect.flip(admit(tenant, tenant.owner, principalId)).pipe(Effect.map(({ code }) => code));

interface MembershipRow {
  readonly ended_at: Date | null;
  readonly ended_by: string | null;
  readonly ended_reason: string | null;
  readonly membership_id: string;
  readonly recorded_by: string;
  readonly scope_id: string;
  readonly status: string;
}

const membershipsOf = (tenant: Tenant, principalId: PrincipalId) =>
  tenant.admin
    .unsafe<MembershipRow>(
      `select membership_id::text, scope_id::text, status, recorded_by::text, ended_by::text, ended_at, ended_reason
         from core.access_memberships
        where tenant_id = '${tenant.tenantId}' and principal_id = '${principalId}' and kind = 'member'
        order by created_at, scope_id`,
    )
    .pipe(Effect.orDie);

/** The principals holding a live tenant ownership row, in one order. */
const liveOwnersOf = (tenant: Tenant) =>
  tenant.admin
    .unsafe<{ readonly principal_id: string }>(
      `select principal_id::text from core.access_memberships
        where tenant_id = '${tenant.tenantId}' and kind = 'owner' and status = 'active'`,
    )
    .pipe(
      Effect.map((rows) => rows.map(({ principal_id }) => principal_id).toSorted()),
      Effect.orDie,
    );

/** The refusal code of a failed people command, or nothing for one that committed. */
const refusalCodeOf = <Value>(outcome: Exit.Exit<Value, { readonly code: string }>): readonly string[] =>
  Exit.isFailure(outcome)
    ? outcome.pipe(
        Exit.findErrorOption,
        Option.map(({ code }) => code),
        Option.toArray,
      )
    : [];

/** The capability keys of a release, in one order. */
const keysOf = (entries: readonly CatalogSnapshotEntry[]) => entries.map(({ key }) => key).toSorted();

/** The next release is published after the bootstrap's, whatever the clock reads. */
const publishBuild = (tenant: Tenant, input: PublishAccessReleaseInput) =>
  Effect.gen(function* publishBuildEffect() {
    const executor = yield* makeTestDatabaseFromClient(tenant.admin, coreRelations);
    const stores = Layer.mergeAll(
      AccessChangesStoreLive,
      AccessReleasePublicationStoreLive,
      Layer.succeed(TenantIntentLoader, tenant.intent),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(CoreDatabase, { executor }),
          Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
        ),
      ),
    );
    const context = yield* Layer.build(stores);
    return yield* publishAccessCatalogRelease({ ...input, superseded: 'keep' }).pipe(Effect.provideContext(context));
  }).pipe(Effect.scoped);

const deployRelease = (
  tenant: Tenant,
  deployed: readonly AccessCatalogModule[],
  retired: PublishAccessReleaseInput['retired'] = [],
) =>
  Effect.gen(function* deployReleaseEffect() {
    const publication = yield* publishBuild(tenant, { modules: deployed, retired });
    if (publication.catalogSnapshotId === undefined || publication.unpublished.length > 0) {
      return yield* Effect.die('expected a current release');
    }
    return yield* followReleaseFullAccess(publication.catalogSnapshotId, [tenant.tenantId]);
  }).pipe(Effect.provideContext(tenant.context), Effect.orDie);

/** A deployment's modules without one capability's declaration. */
const keepsDeclaration =
  (key: string) =>
  ({ accessDeclaration }: AccessCatalogModule['descriptors'][number]): boolean =>
    accessDeclaration?.key !== key;
const withoutCapability = (deployed: readonly AccessCatalogModule[], key: string): readonly AccessCatalogModule[] =>
  deployed.map((module) => ({ ...module, descriptors: module.descriptors.filter(keepsDeclaration(key)) }));

/** The next release is published after the bootstrap's, whatever the clock reads. */
const nextReleaseAt = DateTime.toDateUtc(DateTime.makeUnsafe('2029-01-01T00:00:00Z'));

const nativeServices = projectionScenarioLayer().pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
);

const tenantSuite = it.layer(nativeServices, { concurrent: true, excludeTestServices: true });

tenantSuite('people commands on the real stores', (suite) => {
  suite.effect('grants a newly created role through its first assignment, once the tenant is reconciled', () =>
    withTenant((tenant) =>
      Effect.gen(function* firstAssignmentGrants() {
        const companyScope = legalEntityScopeId(tenant.tenantId, company);
        const role = yield* tenant.createRole(NOTE_READ);
        // A role nobody holds yet has no incarnation anywhere: there is no scope it is bound in.
        expect(yield* incarnationsOf(tenant, role.roleId)).toEqual([]);
        expect((yield* decide(tenant, noteReadCarrier, colleague)).outcome).toBe('DENIED');

        yield* tenant.people
          .assignRole(tenant.owner, {
            holder: { _tag: 'Principal', principalId: colleague },
            incarnationId: yield* tenant.newIncarnationId,
            roleId: role.roleId,
            roleRevisionId: role.roleRevisionId,
            scopeId: companyScope,
          })
          .pipe(Effect.orDie);
        expect((yield* decide(tenant, noteReadCarrier, colleague)).outcome).toBe('ALLOWED');
        // The role opens its own capability and nothing else of the module.
        expect((yield* decide(tenant, noteDeleteCarrier, colleague)).outcome).toBe('DENIED');
        const witnessed = yield* incarnationsOf(tenant, role.roleId);
        expect(witnessed.map(({ capability_key, scope_id, status }) => [capability_key, scope_id, status])).toEqual(
          witnessed.map(() => [NOTE_READ, companyScope, 'active']),
        );
        expect(witnessed.length).toBeGreaterThan(0);

        // A second holder in the same scope reuses the live incarnations: the witness never moves.
        yield* tenant.people
          .assignRole(tenant.owner, {
            holder: { _tag: 'Principal', principalId: teammate },
            incarnationId: yield* tenant.newIncarnationId,
            roleId: role.roleId,
            roleRevisionId: role.roleRevisionId,
            scopeId: companyScope,
          })
          .pipe(Effect.orDie);
        expect(yield* incarnationsOf(tenant, role.roleId)).toEqual(witnessed);
        expect((yield* decide(tenant, noteReadCarrier, teammate)).outcome).toBe('ALLOWED');
      }),
    ),
  );

  suite.effect("publishes each committed write's engine token, and the next decision honors a revocation", () =>
    withTenant((tenant) =>
      Effect.gen(function* revocationSeenByNextDecision() {
        const tokenOf = projectionTokensOf(tenant);
        const role = yield* tenant.createRole(NOTE_READ);
        const incarnationId = yield* tenant.newIncarnationId;
        yield* tenant.people
          .assignRole(tenant.owner, {
            holder: { _tag: 'Principal', principalId: colleague },
            incarnationId,
            roleId: role.roleId,
            roleRevisionId: role.roleRevisionId,
            scopeId: legalEntityScopeId(tenant.tenantId, company),
          })
          .pipe(Effect.orDie);
        const granted = yield* tokenOf;
        expect(granted).toHaveLength(1);
        expect(granted[0]?.startsWith('intent:')).toBe(false);
        expect((yield* decide(tenant, noteReadCarrier, colleague)).outcome).toBe('ALLOWED');

        yield* tenant.people.unassignRole(tenant.owner, { incarnationId }).pipe(Effect.orDie);
        const revoked = yield* tokenOf;
        expect(revoked).toHaveLength(1);
        expect(revoked).not.toEqual(granted);
        // The very next decision is asked at least as fresh as the revocation's write: no lag.
        expect((yield* decide(tenant, noteReadCarrier, colleague)).outcome).toBe('DENIED');

        // A reconcile that finds the graph already equal to intent writes nothing and keeps the token.
        yield* tenant.projection.reconcileTenant({ scope: tenant.owner }).pipe(Effect.orDie);
        expect(yield* tokenOf).toEqual(revoked);
      }),
    ),
  );

  suite.effect('grants a delegation from the acting person to another manager, and refuses self-delegation', () =>
    withTenant((tenant) =>
      Effect.gen(function* delegationIsGrantedByTheActor() {
        const companyScope = legalEntityScopeId(tenant.tenantId, company);
        const role = yield* tenant.createRole(NOTE_READ);
        const command = (managerId: PrincipalId, delegationId: number): GrantDelegationCommand => ({
          capabilityKeys: [CapabilityKeySchema.make(NOTE_READ)],
          delegationId: DelegationIdSchema.make(uid(delegationId)),
          managerId,
          people: [teammate],
          roleIds: [role.roleId],
          scopeId: companyScope,
          validUntil: DateTime.toDateUtc(DateTime.makeUnsafe('2031-01-01T00:00:00Z')),
        });

        const granted = yield* tenant.people.grantDelegation(tenant.owner, command(colleague, 40)).pipe(Effect.orDie);
        expect(granted.delegation?.grantedBy).toBe(owner);
        expect(granted.delegation?.managerId).toBe(colleague);
        const stored = yield* tenant.admin
          .unsafe<{ readonly granted_by: string; readonly manager_id: string; readonly status: string }>(
            `select granted_by::text, manager_id::text, status from core.access_delegations
              where tenant_id = '${tenant.tenantId}'`,
          )
          .pipe(Effect.orDie);
        expect(stored).toEqual([{ granted_by: owner, manager_id: colleague, status: 'active' }]);

        // Nobody hands an envelope to themselves, the owner included.
        const selfGrant = yield* Effect.flip(tenant.people.grantDelegation(tenant.owner, command(owner, 41)));
        expect(selfGrant.code).toBe('delegation_self_grant');
      }),
    ),
  );

  suite.effect('lets a delegated manager assign only inside the envelope, and ends that authority with it', () =>
    withTenant((tenant) =>
      Effect.gen(function* delegatedManagerAssignsInsideEnvelope() {
        const companyScope = legalEntityScopeId(tenant.tenantId, company);
        const role = yield* tenant.createRole(NOTE_READ);
        const unnamedRole = yield* tenant.createRole(NOTE_READ);
        const granted = yield* tenant.people
          .grantDelegation(tenant.owner, {
            capabilityKeys: [CapabilityKeySchema.make(NOTE_READ)],
            delegationId: DelegationIdSchema.make(uid(43)),
            managerId: colleague,
            people: [teammate],
            roleIds: [role.roleId],
            scopeId: companyScope,
            validUntil: DateTime.toDateUtc(DateTime.makeUnsafe('2031-01-01T00:00:00Z')),
          })
          .pipe(Effect.orDie);
        const delegationId = DelegationIdSchema.make(uid(43));
        expect(granted.delegation?.id).toBe(delegationId);
        const manager = yield* scopeFor(tenant.tenantId, colleague);
        const assign = (principalId: PrincipalId, chosen: CreatedRole) =>
          assignInCompany(tenant, manager, principalId, chosen);

        // The manager assigns a role the envelope names to a person it names: bounded by the delegation.
        const assigned = yield* assign(teammate, role).pipe(Effect.orDie);
        expect(assigned.assignment?.delegated?.delegationId).toBe(delegationId);
        expect((yield* decide(tenant, noteReadCarrier, teammate)).outcome).toBe('ALLOWED');

        // Never another role, never themselves, never a person outside the envelope.
        expect((yield* Effect.flip(assign(teammate, unnamedRole))).code).toBe('delegation_role_outside_envelope');
        expect((yield* Effect.flip(assign(colleague, role))).code).toBe('delegation_self_assignment');
        expect((yield* Effect.flip(assign(owner, role))).code).toBe('delegation_holder_outside_envelope');
        expect((yield* decide(tenant, noteReadCarrier, colleague)).outcome).toBe('DENIED');

        // Once the owner revokes the delegation, what it created grants nothing.
        yield* tenant.people.revokeDelegation(tenant.owner, { delegationId }).pipe(Effect.orDie);
        expect((yield* decide(tenant, noteReadCarrier, teammate)).outcome).toBe('DENIED');
        expect((yield* Effect.flip(assign(teammate, role))).code).toBe('people_authority_missing');
      }),
    ),
  );

  suite.effect('lets "Plný přístup" follow a newer deployed release as the release actor, once', () =>
    withTenant((tenant) =>
      Effect.gen(function* fullAccessFollowsTheRelease() {
        const custom = yield* tenant.createRole(NOTE_READ);
        expect((yield* decide(tenant, noteArchiveCarrier, owner)).outcome).toBe('DENIED');
        const deploy = deployRelease(tenant, nextModules);
        const { release, report } = yield* deploy;
        expect(report).toEqual([{ followed: 1, retired: 0, tenantId: tenant.tenantId }]);
        // The owner holds full access, so the new capability reaches them in every company it is held in.
        expect((yield* decide(tenant, noteArchiveCarrier, owner)).outcome).toBe('ALLOWED');

        const revisions = yield* tenant.admin
          .unsafe<{
            readonly catalog_snapshot_id: string;
            readonly created_by: string;
            readonly provenance: string;
            readonly revision: number;
            readonly role_id: string;
          }>(
            `select role_id::text, revision, provenance, created_by::text, catalog_snapshot_id::text
               from core.access_role_revisions where tenant_id = '${tenant.tenantId}' order by role_id, revision`,
          )
          .pipe(Effect.orDie);
        const followed = revisions.filter(({ revision }) => revision === 2);
        // One audited successor of the full-access role: still the template, authored by the release actor.
        expect(followed).toEqual([
          expect.objectContaining({
            catalog_snapshot_id: release.id,
            created_by: releaseActorId(tenant.tenantId),
            provenance: 'template',
          }),
        ]);
        // The role a person created adopts nothing.
        expect(revisions.filter(({ role_id }) => role_id === custom.roleId)).toHaveLength(1);
        const [actor] = yield* tenant.admin
          .unsafe<{ readonly display_name: string; readonly kind: string; readonly system_workload_key: string }>(
            `select kind, display_name, system_workload_key from core.principals where principal_id = '${releaseActorId(tenant.tenantId)}'`,
          )
          .pipe(Effect.orDie);
        // The release actor records its one job, as the database requires of every `system` principal.
        expect(actor).toEqual({
          display_name: RELEASE_ACTOR_DISPLAY_NAME,
          kind: 'system',
          system_workload_key: RELEASE_ACTOR_WORKLOAD_KEY,
        });

        // The same release again changes nothing.
        expect((yield* deploy).report).toEqual([{ followed: 0, retired: 0, tenantId: tenant.tenantId }]);
        // A rollback to the bootstrap's release keeps the newest one: nothing is published or narrowed.
        const rollback = yield* deployRelease(tenant, modules);
        expect(rollback.release.id).toBe(release.id);
        expect(rollback.report).toEqual([{ followed: 0, retired: 0, tenantId: tenant.tenantId }]);
        // A new catalog that drops a capability without declaring its lineage is refused and publishes nothing.
        const dropping: readonly AccessCatalogModule[] = [
          {
            descriptors: [
              { accessDeclaration: noteRead, entrypoint: noteReadEntrypoint },
              {
                accessDeclaration: declaration(NOTE_ARCHIVE, 'action'),
                entrypoint: entrypoint('desk.notes.note-archive', 'write'),
              },
            ],
            moduleId: MODULE,
          },
        ];
        const kept = yield* publishBuild(tenant, { modules: dropping });
        expect([kept.outcome, kept.catalogSnapshotId]).toEqual(['kept_current', release.id]);
      }),
    ),
  );

  suite.effect('retires a declared capability: "Plný přístup" and every other role lose its cells, once', () =>
    withTenant((tenant) =>
      Effect.gen(function* retiresDeclaredCapability() {
        const custom = yield* tenant.createRole(NOTE_READ);
        const retiringModules = withoutCapability(nextModules, NOTE_READ);
        const retired = [
          {
            key: CapabilityKeySchema.make(NOTE_READ),
            moduleKey: ModuleKeySchema.make(MODULE),
            reason: 'Notes are read through their archive now',
            retiredIn: 'test',
          },
        ];
        const deploy = deployRelease(tenant, retiringModules, retired);
        const { release, report } = yield* deploy;
        expect(release.retired).toEqual(retired);
        expect(report).toEqual([{ followed: 1, retired: 1, tenantId: tenant.tenantId }]);
        const revisions = yield* tenant.admin
          .unsafe<{
            readonly catalog_snapshot_id: string;
            readonly cells: string;
            readonly created_by: string;
            readonly provenance: string;
            readonly revision: number;
            readonly role_id: string;
          }>(
            `select role_id::text, revision, provenance, created_by::text, catalog_snapshot_id::text, cells_json::text as cells
               from core.access_role_revisions where tenant_id = '${tenant.tenantId}' order by role_id, revision`,
          )
          .pipe(Effect.orDie);
        // No role holds the retired capability any more.
        const latest = new Map(revisions.map((row) => [row.role_id, row] as const));
        expect([...latest.values()].some(({ cells }) => cells.includes(NOTE_READ))).toBe(false);
        // The custom role keeps its release and provenance; its successor is the release actor's.
        expect(latest.get(custom.roleId)).toEqual(
          expect.objectContaining({
            catalog_snapshot_id: tenant.release.id,
            created_by: releaseActorId(tenant.tenantId),
            provenance: revisions.find(({ role_id }) => role_id === custom.roleId)?.provenance,
            revision: 2,
          }),
        );
        // The same release again removes nothing twice.
        expect((yield* deploy).report).toEqual([{ followed: 0, retired: 0, tenantId: tenant.tenantId }]);
      }),
    ),
  );

  suite.effect('reads only the newest release once a second one is published, and still grants a delegation', () =>
    withTenant((tenant) =>
      Effect.gen(function* newestReleaseIsReadAlone() {
        const companyScope = legalEntityScopeId(tenant.tenantId, company);
        const role = yield* tenant.createRole(NOTE_READ);
        const next = yield* Effect.fromResult(
          buildAccessCatalogRelease({
            installedModuleKeys: [ModuleKeySchema.make(MODULE)],
            modules: nextModules,
            publishedAt: nextReleaseAt,
          }),
        ).pipe(Effect.orDie);
        expect(
          (yield* tenant.changes
            .publishSuccessor({ expectedCurrentId: tenant.release.id, snapshot: next })
            .pipe(Effect.provideService(TenantIntentLoader, tenant.intent), Effect.orDie)).inserted,
        ).toBe(true);

        // Both releases carry the capabilities they share, so the newest one is read without the first's entries.
        const newest = Option.getOrThrow(
          yield* tenant.peopleStore.loadCatalogSnapshot(tenant.owner).pipe(Effect.orDie),
        );
        expect(newest.id).toBe(next.id);
        expect(keysOf(newest.entries)).toEqual([NOTE_ARCHIVE, NOTE_DELETE, NOTE_READ]);
        const pinned = yield* tenant.peopleStore
          .loadCatalogSnapshot(tenant.owner, tenant.release.id)
          .pipe(Effect.orDie);
        expect(keysOf(Option.getOrThrow(pinned).entries)).toEqual([NOTE_DELETE, NOTE_READ]);
        const offered = yield* tenant.people.readCatalog(tenant.owner).pipe(Effect.orDie);
        expect(keysOf(offered)).toEqual([NOTE_ARCHIVE, NOTE_DELETE, NOTE_READ]);

        const granted = yield* tenant.people
          .grantDelegation(tenant.owner, {
            capabilityKeys: [CapabilityKeySchema.make(NOTE_READ)],
            delegationId: DelegationIdSchema.make(uid(42)),
            managerId: colleague,
            people: [teammate],
            roleIds: [role.roleId],
            scopeId: companyScope,
            validUntil: DateTime.toDateUtc(DateTime.makeUnsafe('2031-01-01T00:00:00Z')),
          })
          .pipe(Effect.orDie);
        expect(granted.delegation?.managerId).toBe(colleague);
      }),
    ),
  );

  suite.effect('decodes a published release once per process and still resolves which release is current', () =>
    withTenant((tenant) =>
      Effect.gen(function* releaseKeptByIdentity() {
        const first = Option.getOrThrow(yield* tenant.peopleStore.loadCatalogSnapshot(tenant.owner));
        const again = Option.getOrThrow(yield* tenant.peopleStore.loadCatalogSnapshot(tenant.owner));
        const pinned = Option.getOrThrow(
          yield* tenant.peopleStore.loadCatalogSnapshot(tenant.owner, tenant.release.id),
        );
        // The same immutable release, by id and digest, is the one decoded value however it is named.
        expect(again).toBe(first);
        expect(pinned).toBe(first);
        expect(first.id).toBe(tenant.release.id);
        const next = yield* Effect.fromResult(
          buildAccessCatalogRelease({
            installedModuleKeys: [ModuleKeySchema.make(MODULE)],
            modules: nextModules,
            publishedAt: nextReleaseAt,
          }),
        );
        yield* tenant.changes
          .publishSuccessor({ expectedCurrentId: tenant.release.id, snapshot: next })
          .pipe(Effect.provideService(TenantIntentLoader, tenant.intent));
        // A newer release is current at once: the header is read every time, only its decoded content is kept.
        const newest = Option.getOrThrow(yield* tenant.peopleStore.loadCatalogSnapshot(tenant.owner));
        expect(newest.id).toBe(next.id);
        expect(newest).not.toBe(first);
        expect(keysOf(newest.entries)).toEqual([NOTE_ARCHIVE, NOTE_DELETE, NOTE_READ]);
      }).pipe(Effect.orDie),
    ),
  );

  suite.effect('serializes a new assignment against an edit of its role, so every holder pins the head', () =>
    withTenant((tenant) =>
      Effect.gen(function* assignmentRacesRoleEdit() {
        const companyScope = legalEntityScopeId(tenant.tenantId, company);
        const role = yield* tenant.createRole(NOTE_READ);
        yield* tenant.people
          .assignRole(tenant.owner, {
            holder: { _tag: 'Principal', principalId: colleague },
            incarnationId: yield* tenant.newIncarnationId,
            roleId: role.roleId,
            roleRevisionId: role.roleRevisionId,
            scopeId: companyScope,
          })
          .pipe(Effect.orDie);
        const now = yield* DateTime.nowAsDate;
        const assignment = AssignmentSchema.make({
          assignedAt: now,
          assignedBy: owner,
          holder: { _tag: 'Principal', principalId: teammate },
          incarnationId: yield* tenant.newIncarnationId,
          roleId: role.roleId,
          roleRevisionId: role.roleRevisionId,
          scopeId: companyScope,
          status: 'active',
          tenantId: tenant.tenantId,
          validFrom: now,
        });
        const successor = RoleRevisionIdSchema.make(uid(500));

        // The test claims the new assignment's identity first, so the people change parks at its insert,
        // after it checked the role's head; rolling the claim back lets it go on.
        const claimed = yield* Deferred.make<null>();
        const released = yield* Deferred.make<null>();
        const claim = yield* Effect.gen(function* claimIncarnation() {
          yield* tenant.admin
            .unsafe(
              `insert into core.access_assignments
                 (incarnation_id, tenant_id, scope_id, principal_id, role_id, role_revision_id, status, valid_from,
                  assigned_by) values
                 ('${assignment.incarnationId}', '${tenant.tenantId}', '${companyScope}', '${teammate}',
                  '${role.roleId}', '${role.roleRevisionId}', 'active', now(), '${owner}')`,
            )
            .pipe(Effect.orDie);
          yield* Deferred.succeed(claimed, null);
          yield* Deferred.await(released);
          return yield* Effect.fail('rolled back' as const);
        }).pipe(tenant.admin.withTransaction, Effect.flip, Effect.forkChild);
        yield* Deferred.await(claimed);
        const assigning = yield* tenant.peopleStore
          .applyPeopleChange(tenant.owner, { writes: [{ _tag: 'RecordAssignment', assignment }] })
          .pipe(Effect.forkChild);
        yield* blockedBackends(tenant).pipe(
          Effect.map((blocked) => blocked === 1),
          eventually,
        );

        // The edit queues behind the assignment's role lock; without that lock it would commit right away.
        const edited = yield* Deferred.make<null>();
        const editing = yield* tenant.changes
          .recordRoleRevision({
            catalogSnapshotId: tenant.release.id,
            decidedAt: now,
            edit: {
              addedCells: tenant.cellsOf(NOTE_DELETE),
              cells: [...tenant.cellsOf(NOTE_READ), ...tenant.cellsOf(NOTE_DELETE)],
              removedCells: [],
              roleId: role.roleId,
              sourceRevisionId: role.roleRevisionId,
              targetRevisionId: successor,
            },
            scope: tenant.owner,
          })
          .pipe(Effect.ensuring(Deferred.succeed(edited, null)), Effect.forkChild);
        yield* blockedBackends(tenant).pipe(
          Effect.zipWith(Deferred.isDone(edited), (blocked, done) => blocked === 2 || done),
          eventually,
        );
        yield* Deferred.succeed(released, null);
        yield* Fiber.join(claim);
        yield* Fiber.join(assigning).pipe(Effect.orDie);
        yield* Fiber.join(editing).pipe(Effect.orDie);

        // Both commit, and the edit moved the holder the assignment added as well as the one before it.
        const pins = yield* tenant.admin
          .unsafe<{ readonly principal_id: string; readonly role_revision_id: string }>(
            `select principal_id::text, role_revision_id::text from core.access_assignments
              where tenant_id = '${tenant.tenantId}' and role_id = '${role.roleId}' and status = 'active'
              order by principal_id`,
          )
          .pipe(Effect.orDie);
        expect(pins).toEqual([
          { principal_id: colleague, role_revision_id: successor },
          { principal_id: teammate, role_revision_id: successor },
        ]);
        yield* tenant.projection.reconcileTenant({ scope: tenant.owner }).pipe(Effect.orDie);
        expect((yield* decide(tenant, noteDeleteCarrier, teammate)).outcome).toBe('ALLOWED');
      }),
    ),
  );
  suite.effect('refuses an edit a delegated envelope checked before the role gained a holder', () =>
    withTenant((tenant) =>
      Effect.gen(function* holderJoinedSinceTheCheck() {
        const companyScope = legalEntityScopeId(tenant.tenantId, company);
        const role = yield* tenant.createRole(NOTE_READ);
        const held = yield* tenant.newIncarnationId;
        yield* tenant.people
          .assignRole(tenant.owner, {
            holder: { _tag: 'Principal', principalId: colleague },
            incarnationId: held,
            roleId: role.roleId,
            roleRevisionId: role.roleRevisionId,
            scopeId: companyScope,
          })
          .pipe(Effect.orDie);
        const decidedAt = yield* DateTime.nowAsDate;
        const edit = (targetRevisionId: string, expectedHolders: readonly AssignmentIncarnationId[]) =>
          tenant.changes.recordRoleRevision({
            catalogSnapshotId: tenant.release.id,
            decidedAt,
            edit: {
              addedCells: tenant.cellsOf(NOTE_DELETE),
              cells: [...tenant.cellsOf(NOTE_READ), ...tenant.cellsOf(NOTE_DELETE)],
              removedCells: [],
              roleId: role.roleId,
              sourceRevisionId: role.roleRevisionId,
              targetRevisionId: RoleRevisionIdSchema.make(targetRevisionId),
            },
            expectedHolders,
            scope: tenant.owner,
          });
        // The edit was checked against nobody, but the colleague holds the role now: refused, nothing moved.
        const stale = yield* Effect.flip(edit(uid(501), []));
        expect(stale.code).toBe('access_changes_revision_stale');
        // A holder whose assignment starts later is moved by the same edit, so it must be checked too.
        const later = yield* tenant.newIncarnationId;
        yield* tenant.admin
          .unsafe(
            `insert into core.access_assignments
               (incarnation_id, tenant_id, scope_id, principal_id, role_id, role_revision_id, status, valid_from,
                assigned_by) values
               ('${later}', '${tenant.tenantId}', '${companyScope}', '${teammate}', '${role.roleId}',
                '${role.roleRevisionId}', 'active', now() + interval '1 day', '${owner}')`,
          )
          .pipe(Effect.orDie);
        const notYetStarted = yield* Effect.flip(edit(uid(502), [held]));
        expect(notYetStarted.code).toBe('access_changes_revision_stale');
        // Checked against both holders, the same edit commits.
        yield* edit(uid(503), [held, later]).pipe(Effect.orDie);
      }),
    ),
  );
  suite.effect('waits for publication and refuses a delegated assignment incompatible with the new release', () =>
    withTenant((tenant) =>
      Effect.gen(function* assignmentDuringPublication() {
        const scopeId = legalEntityScopeId(tenant.tenantId, company);
        const role = yield* tenant.createRole(NOTE_DELETE);
        const delegationId = DelegationIdSchema.make(uid(56));
        const amountCeiling = { currency: CurrencyCodeSchema.make('CZK'), limitMinor: 100_000 };
        const until = DateTime.toDateUtc(DateTime.makeUnsafe('2031-01-01T00:00:00Z'));
        const capabilityKey = CapabilityKeySchema.make(NOTE_DELETE);
        yield* tenant.people
          .grantDelegation(tenant.owner, {
            amountCeiling,
            capabilityKeys: [capabilityKey],
            delegationId,
            managerId: colleague,
            people: [teammate],
            roleIds: [role.roleId],
            scopeId,
            validUntil: until,
          })
          .pipe(Effect.orDie);
        const manager = yield* scopeFor(tenant.tenantId, colleague);
        const now = yield* DateTime.nowAsDate;
        const assignment = AssignmentSchema.make({
          assignedAt: now,
          assignedBy: colleague,
          delegated: { amountCeiling, capabilityKeys: [capabilityKey], delegationId, until },
          holder: { _tag: 'Principal', principalId: teammate },
          incarnationId: yield* tenant.newIncarnationId,
          roleId: role.roleId,
          roleRevisionId: role.roleRevisionId,
          scopeId,
          status: 'active',
          tenantId: tenant.tenantId,
          validFrom: now,
          validUntil: until,
        });
        // The role's cells had no monetary meaning when the manager planned the assignment.
        const next = yield* Effect.fromResult(
          buildAccessCatalogRelease({
            modules: [
              {
                descriptors: [
                  { accessDeclaration: noteRead, entrypoint: noteReadEntrypoint },
                  {
                    accessDeclaration: { ...noteDelete, amountInput: 'payload.amountMinor' },
                    entrypoint: noteDeleteEntrypoint,
                  },
                ],
                moduleId: MODULE,
              },
            ],
            publishedAt: nextReleaseAt,
          }),
        ).pipe(Effect.orDie);
        const parked = yield* Deferred.make<null>();
        const release = yield* Deferred.make<null>();
        const publisher = yield* tenant.changes
          .publishSuccessor({ expectedCurrentId: tenant.release.id, snapshot: next })
          .pipe(
            Effect.provideService(TenantIntentLoader, tenant.intent),
            Effect.andThen(Deferred.succeed(parked, null)),
            Effect.andThen(Deferred.await(release)),
            tenant.runtime.withTransaction,
            Effect.orDie,
            Effect.forkChild,
          );
        yield* Deferred.await(parked);
        const done = yield* Deferred.make<null>();
        const granting = yield* tenant.peopleStore
          .applyPeopleChange(manager, { writes: [{ _tag: 'RecordAssignment', assignment }] })
          .pipe(Effect.ensuring(Deferred.succeed(done, null)), Effect.forkChild);
        yield* blockedBackends(tenant).pipe(
          Effect.zipWith(Deferred.isDone(done), (blocked, completed) => blocked === 1 || completed),
          eventually,
        );
        const completedBeforePublication = yield* Deferred.isDone(done);
        yield* Deferred.succeed(release, null);
        yield* Fiber.join(publisher);
        expect(completedBeforePublication).toBe(false);
        const refused = yield* granting.pipe(Fiber.join, Effect.flip);
        expect(refused.code).toBe('access_intent_record_conflict');
        expect(yield* incarnationsOf(tenant, role.roleId)).toEqual([]);
        const people = yield* tenant.peopleStore.loadTenantPeople(tenant.owner);
        expect(people.assignments.some(({ incarnationId }) => incarnationId === assignment.incarnationId)).toBe(false);
      }),
    ),
  );

  suite.effect('refuses a delegated assignment once the grantor assignment that covered it has ended', () =>
    withTenant((tenant) =>
      Effect.gen(function* grantorLostCover() {
        const companyScope = legalEntityScopeId(tenant.tenantId, company);
        const role = yield* tenant.createRole(NOTE_READ);
        const cover = yield* tenant.newIncarnationId;
        yield* tenant.people
          .assignRole(tenant.owner, {
            holder: { _tag: 'Principal', principalId: colleague },
            incarnationId: cover,
            roleId: role.roleId,
            roleRevisionId: role.roleRevisionId,
            scopeId: companyScope,
          })
          .pipe(Effect.orDie);
        const now = yield* DateTime.nowAsDate;
        const assignment = AssignmentSchema.make({
          assignedAt: now,
          assignedBy: owner,
          holder: { _tag: 'Principal', principalId: teammate },
          incarnationId: yield* tenant.newIncarnationId,
          roleId: role.roleId,
          roleRevisionId: role.roleRevisionId,
          scopeId: companyScope,
          status: 'active',
          tenantId: tenant.tenantId,
          validFrom: now,
        });
        const assignCovered = (roleRevisionId: string) =>
          tenant.peopleStore.applyPeopleChange(tenant.owner, {
            writes: [
              {
                _tag: 'RecordAssignment',
                assignment,
                grantorCover: [{ incarnationId: cover, roleRevisionId: RoleRevisionIdSchema.make(roleRevisionId) }],
              },
            ],
          });
        // An edit of the covering role moves the cover to another revision, whose cells were never checked.
        const moved = yield* Effect.flip(assignCovered(uid(600)));
        expect(moved.code).toBe('access_intent_record_conflict');
        // And once the grantor's cover has ended, the delegated assignment never lands at all.
        yield* tenant.peopleStore
          .applyPeopleChange(tenant.owner, { writes: [{ _tag: 'EndAssignment', incarnationId: cover }] })
          .pipe(Effect.orDie);
        const ended = yield* Effect.flip(assignCovered(role.roleRevisionId));
        expect(ended.code).toBe('access_intent_record_conflict');
      }),
    ),
  );

  suite.effect('admits a directory member, and the real gate follows the admission, the ending and the rejoin', () =>
    withTenant((tenant) =>
      Effect.gen(function* admissionFollowsTheGate() {
        const newcomer = PrincipalIdSchema.make(uid(5));
        const tenantScope = tenantContextScopeId(tenant.tenantId);
        const companyScope = legalEntityScopeId(tenant.tenantId, company);
        yield* seedPerson(tenant, newcomer);
        yield* seedDirectory(tenant, newcomer, 'active');
        const role = yield* tenant.createRole(NOTE_READ);

        // The demo blocker: a directory member without access membership holds no role.
        expect((yield* Effect.flip(assignInCompany(tenant, tenant.owner, newcomer, role))).code).toBe(
          'people_holder_not_a_member',
        );
        // The directory is company-scoped by row security, yet a tenant-context request reads it.
        const listed = yield* tenant.directory.companyMember(tenant.owner, company, newcomer).pipe(Effect.orDie);
        expect(Option.getOrThrow(listed).status).toBe('active');

        const admitted = yield* admit(tenant, tenant.owner, newcomer).pipe(Effect.orDie);
        expect(admitted.membership).toEqual({
          holder: { _tag: 'Principal', principalId: newcomer },
          scopeId: companyScope,
          status: 'active',
        });
        const joined = yield* membershipsOf(tenant, newcomer);
        expect(joined).toHaveLength(2);
        for (const scopeId of [tenantScope, companyScope]) {
          expect(joined.find(({ scope_id }) => scope_id === scopeId)).toMatchObject({
            recorded_by: owner,
            status: 'active',
          });
        }

        yield* assignInCompany(tenant, tenant.owner, newcomer, role).pipe(Effect.orDie);
        expect((yield* decide(tenant, noteReadCarrier, newcomer)).outcome).toBe('ALLOWED');
        expect((yield* decide(tenant, noteReadCarrier, newcomer, otherCompany)).outcome).toBe('DENIED');

        yield* tenant.people
          .endMembership(tenant.owner, {
            holder: { _tag: 'Principal', principalId: newcomer },
            reason: 'Odchod z firmy',
            scopeId: companyScope,
          })
          .pipe(Effect.orDie);
        expect((yield* decide(tenant, noteReadCarrier, newcomer)).outcome).toBe('DENIED');
        const ended = yield* membershipsOf(tenant, newcomer);
        const endedCompany = ended.find(({ scope_id }) => scope_id === companyScope);
        expect(endedCompany?.status).toBe('revoked');
        expect(endedCompany?.ended_by).toBe(owner);
        expect(endedCompany?.ended_reason).toBe('Odchod z firmy');
        expect(endedCompany?.ended_at).not.toBeNull();
        // Ending the company leaves the tenant row, unattributed, and never touches the directory.
        expect(ended.find(({ scope_id }) => scope_id === tenantScope)).toMatchObject({
          ended_by: null,
          status: 'active',
        });
        const directoryRows = yield* tenant.admin
          .unsafe<{ readonly revision: number; readonly status: string }>(
            `select status, revision from core.principal_company_memberships
              where tenant_id = '${tenant.tenantId}' and principal_id = '${newcomer}'`,
          )
          .pipe(Effect.orDie);
        expect(directoryRows).toEqual([{ revision: 1, status: 'active' }]);

        // The guard records an end once: never re-attributed afterwards, never on a row that is not revoked.
        const rewrite = yield* Effect.exit(
          tenant.admin.unsafe(
            `update core.access_memberships set ended_reason = 'Jiný důvod'
              where membership_id = '${endedCompany?.membership_id}'`,
          ),
        );
        expect(Exit.isFailure(rewrite)).toBe(true);
        const liveEnd = yield* Effect.exit(
          tenant.admin.unsafe(
            `update core.access_memberships set ended_by = '${owner}', ended_at = now()
              where tenant_id = '${tenant.tenantId}' and principal_id = '${newcomer}' and scope_id = '${tenantScope}'`,
          ),
        );
        expect(Exit.isFailure(liveEnd)).toBe(true);

        // A rejoin is a fresh company row; the old assignment stays ended until somebody assigns again.
        yield* admit(tenant, tenant.owner, newcomer).pipe(Effect.orDie);
        const rejoined = (yield* membershipsOf(tenant, newcomer)).filter(({ scope_id }) => scope_id === companyScope);
        expect(rejoined.map(({ status }) => status)).toEqual(['revoked', 'active']);
        expect(new Set(rejoined.map(({ membership_id }) => membership_id)).size).toBe(2);
        expect((yield* decide(tenant, noteReadCarrier, newcomer)).outcome).toBe('DENIED');
        yield* assignInCompany(tenant, tenant.owner, newcomer, role).pipe(Effect.orDie);
        expect((yield* decide(tenant, noteReadCarrier, newcomer)).outcome).toBe('ALLOWED');
      }),
    ),
  );

  suite.effect('admits only an active human with an active directory membership of that very company', () =>
    withTenant((tenant) =>
      Effect.gen(function* directoryDecidesAdmission() {
        const departed = PrincipalIdSchema.make(uid(91));
        const invited = PrincipalIdSchema.make(uid(92));
        const disabled = PrincipalIdSchema.make(uid(93));
        const absent = PrincipalIdSchema.make(uid(94));
        const otherOnly = PrincipalIdSchema.make(uid(95));
        const people = [departed, invited, disabled, absent, otherOnly];
        yield* seedPerson(tenant, departed);
        yield* seedPerson(tenant, invited);
        yield* seedPerson(tenant, disabled, 'disabled');
        yield* seedPerson(tenant, absent);
        yield* seedPerson(tenant, otherOnly);
        yield* seedDirectory(tenant, departed, 'departed');
        yield* seedDirectory(tenant, invited, 'invited');
        yield* seedDirectory(tenant, disabled, 'active');
        // Active in the other company only: the directory is read for the company being admitted to.
        yield* seedDirectory(tenant, otherOnly, 'active', otherCompany);

        const refusals = yield* Effect.all(people.map((principalId) => admissionRefusal(tenant, principalId)));
        expect(refusals).toEqual(people.map(() => 'people_directory_membership_missing'));
        // Refused inside the write transaction, so not even the tenant row it planned first landed.
        const quoted = people.map((id) => `'${id}'`).join(', ');
        const rows = yield* tenant.admin
          .unsafe<{ readonly count: number }>(
            `select count(*)::int as count from core.access_memberships
              where tenant_id = '${tenant.tenantId}' and principal_id in (${quoted})`,
          )
          .pipe(Effect.orDie);
        expect(rows).toEqual([{ count: 0 }]);
        // The same person is admitted to the company whose directory names them.
        yield* admit(tenant, tenant.owner, otherOnly, otherCompany).pipe(Effect.orDie);
      }),
    ),
  );

  suite.effect('refuses an admission that would bring back authority in another company, which stays denied', () =>
    withTenant((tenant) =>
      Effect.gen(function* admissionRevivesNothing() {
        const wanderer = PrincipalIdSchema.make(uid(96));
        const tenantScope = tenantContextScopeId(tenant.tenantId);
        const otherScope = legalEntityScopeId(tenant.tenantId, otherCompany);
        yield* seedPerson(tenant, wanderer);
        yield* seedDirectory(tenant, wanderer, 'active');
        const tenantRow = uid(97);
        yield* tenant.admin
          .unsafe(
            `insert into core.access_memberships
               (membership_id, tenant_id, scope_id, principal_id, kind, status, valid_from, recorded_by) values
               ('${tenantRow}', '${tenant.tenantId}', '${tenantScope}', '${wanderer}', 'member', 'active',
                now() - interval '1 day', '${owner}'),
               ('${uid(98)}', '${tenant.tenantId}', '${otherScope}', '${wanderer}', 'member', 'active',
                now() - interval '1 day', '${owner}')`,
          )
          .pipe(Effect.orDie);
        const role = yield* tenant.createRole(NOTE_READ, otherCompany);
        yield* assignInCompany(tenant, tenant.owner, wanderer, role, otherCompany).pipe(Effect.orDie);
        expect((yield* decide(tenant, noteReadCarrier, wanderer, otherCompany)).outcome).toBe('ALLOWED');

        // Another writer revokes the tenant row without ending what stood on it, and records no end.
        yield* tenant.admin
          .unsafe(`update core.access_memberships set status = 'revoked' where membership_id = '${tenantRow}'`)
          .pipe(Effect.orDie);
        yield* tenant.projection.reconcileTenant({ scope: tenant.owner }).pipe(Effect.orDie);
        expect((yield* decide(tenant, noteReadCarrier, wanderer, otherCompany)).outcome).toBe('DENIED');

        // Admitting them to this company would need a new tenant row, which would revive the other one.
        const refused = yield* Effect.flip(admit(tenant, tenant.owner, wanderer));
        expect(refused.code).toBe('people_membership_ended');
        yield* tenant.projection.reconcileTenant({ scope: tenant.owner }).pipe(Effect.orDie);
        expect((yield* decide(tenant, noteReadCarrier, wanderer, otherCompany)).outcome).toBe('DENIED');
        const statuses = (yield* membershipsOf(tenant, wanderer)).map(({ scope_id, status }) => [scope_id, status]);
        expect(statuses).toHaveLength(2);
        expect(statuses).toEqual(
          expect.arrayContaining([
            [tenantScope, 'revoked'],
            [otherScope, 'active'],
          ]),
        );
      }),
    ),
  );

  suite.effect('lets only one of two owners who end each other at once commit, so the tenant keeps an owner', () =>
    withTenant((tenant) =>
      Effect.gen(function* ownersEndEachOther() {
        const tenantScope = tenantContextScopeId(tenant.tenantId);
        // The colleague becomes the second owner, so each owner's plan sees another owner who remains.
        yield* tenant.admin
          .unsafe(
            `insert into core.access_memberships
               (membership_id, tenant_id, scope_id, principal_id, kind, status, valid_from, recorded_by) values
               ('${uid(110)}', '${tenant.tenantId}', '${tenantScope}', '${colleague}', 'owner', 'active',
                now() - interval '1 day', '${owner}')`,
          )
          .pipe(Effect.orDie);
        expect(yield* liveOwnersOf(tenant)).toEqual([owner, colleague].toSorted());
        const secondOwner = yield* scopeFor(tenant.tenantId, colleague);

        // The test holds the tenant's people lock, so both commands read the same view, plan, and park
        // at the lock; without that lock neither would wait and both would commit.
        const held = yield* Deferred.make<null>();
        const released = yield* Deferred.make<null>();
        const holder = yield* Effect.gen(function* holdPeopleLock() {
          yield* tenant.admin
            .unsafe(
              `select pg_advisory_xact_lock(hashtext('${PEOPLE_CHANGE_LOCK_NAMESPACE}'), hashtext('${tenant.tenantId}'))`,
            )
            .pipe(Effect.orDie);
          yield* Deferred.succeed(held, null);
          yield* Deferred.await(released);
        }).pipe(tenant.admin.withTransaction, Effect.orDie, Effect.forkChild);
        yield* Deferred.await(held);
        const reason = 'Souběžný odchod vlastníka';
        const endingColleague = yield* tenant.people
          .endMembership(tenant.owner, {
            holder: { _tag: 'Principal', principalId: colleague },
            reason,
            scopeId: tenantScope,
          })
          .pipe(Effect.exit, Effect.forkChild);
        const endingOwner = yield* tenant.people
          .endMembership(secondOwner, {
            holder: { _tag: 'Principal', principalId: owner },
            reason,
            scopeId: tenantScope,
          })
          .pipe(Effect.exit, Effect.forkChild);
        yield* blockedBackends(tenant).pipe(
          Effect.map((blocked) => blocked === 2),
          eventually,
        );
        yield* Deferred.succeed(released, null);
        yield* Fiber.join(holder);
        const outcomes = [yield* Fiber.join(endingColleague), yield* Fiber.join(endingOwner)];

        // Exactly one commits; the other meets the moved revision and writes nothing.
        expect(outcomes.filter(Exit.isSuccess)).toHaveLength(1);
        expect(outcomes.flatMap(refusalCodeOf)).toEqual(['access_intent_record_conflict']);
        expect(yield* liveOwnersOf(tenant)).toHaveLength(1);
      }),
    ),
  );
});
