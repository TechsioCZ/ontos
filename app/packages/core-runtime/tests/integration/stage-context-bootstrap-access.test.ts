import { fileURLToPath } from 'node:url';

import { v1 } from '@authzed/authzed-node';
import { NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Deferred, Effect, Fiber, FileSystem, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { AccessDecisionGate } from '../../src/access/enforcement/contract.ts';
import { AccessDecisionLive } from '../../src/access/enforcement/service.ts';
import { AccessProjectionCompiler } from '../../src/access/intent/projection-compiler.ts';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '../../src/access/compiler/spice-db-compiler.ts';
import { AccessChangesStoreLive } from '../../src/access/changes/persistence/drizzle-store.ts';
import { AccessCatalogSnapshotWriterLive } from '../../src/access/intent/catalog-snapshot-writer.ts';
import { AccessMembershipStoreLive } from '../../src/access/intent/memberships.ts';
import { AccessProjectionWriter, AccessProjectionWriterLive } from '../../src/access/intent/projection-writer.ts';
import { TenantIntentLoaderLive } from '../../src/access/intent/tenant-intent-loader.ts';
import { AccessWriteJournalStoreLive } from '../../src/access/lifecycle/persistence/journal-store.ts';
import { TenantAccessBootstrapLive } from '../../src/access/bootstrap/bootstrap-tenant-access.ts';
import { AccessCatalogModulesSchema } from '../../src/access/catalog/module-schema.ts';
import { tenantContextScopeId } from '../../src/access/bootstrap/persistence.ts';
import {
  AccessDecisionLogLive,
  AccessIntentLive,
  AccessPrincipalKindSourceLive,
  LegalEntityCandidatesLive,
} from '../../src/actions/runtime-wiring.ts';
import { DecisionCheck } from '../../src/access/decision/engine.ts';
import { makeSpiceDbDecisionCheckPort } from '../../src/access/decision/spicedb-check-port.ts';
import { spiceDbTransport } from '#spicedb-transport';
import { LegalEntityIdSchema, PrincipalIdSchema, TenantIdSchema } from '../../src/access/ids.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { decodeAccessDeclarationOrThrow } from '../../src/authorization/access-declaration.ts';
import type { AccessCatalogModule, AccessDeclarationInput } from '../../src/authorization/access-declaration.ts';
import type { AccessDecision } from '../../src/access/decision/contract.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import type { SpiceDbConfigValue } from '../../src/permissions/config.ts';
import { loadSpiceDbConfig } from '../../src/permissions/config.ts';
import { newSpiceDbGrpcClient } from '../../src/permissions/spicedb-grpc-rpc.ts';
import { ONTOS_SPICEDB_SCHEMA } from '../../src/permissions/schema.ts';
import { installedModuleKeysOf, reconcileStageContextBootstraps } from '../../src/install/stage-context-bootstrap.ts';
import type { StageTenantBootstrap } from '../../src/install/stage-context-bootstrap.ts';
import { createTemplateDatabase, replacedDatabase } from '../support/access-scenarios/database.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

/*
 * The stage bootstrap, end to end (CUTOVER-PLAN §3.5, ADR-0028, O67-Q6). An operator accounts file
 * creates a tenant the way a product tenant is created — identity rows, then `bootstrapTenantAccess`,
 * then one reconcile through the single Core writer — and the real gate answers the capabilities of the
 * release. Every claim carries its negative control: a named account without a role holds nothing, and a
 * retired tenant stops deciding.
 *
 * Each case gets its own database beside the integration environment's, and its own random tenant in the
 * environment's SpiceDB.
 */

const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;

const MODULE = 'party.registry';
const READ = 'party.registry.party.read';
const ACTION = 'party.registry.party.change';
const CORE_READ = 'core.shell.composition.read';

const readEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'party.registry.api.party-list',
  moduleKey: MODULE,
  role: 'api',
});
const actionEntrypoint = defineTenantModuleEntrypoint({
  access: 'write',
  authorization: { kind: 'protected' },
  entrypointKey: 'party.registry.action.change-party',
  moduleKey: MODULE,
  role: 'action',
});
const coreReadEntrypoint = defineTenantModuleEntrypoint({
  access: 'read',
  authorization: { kind: 'protected' },
  entrypointKey: 'core.shell.api.composition',
  moduleKey: 'core.shell',
  role: 'api',
});

const read: AccessDeclarationInput = {
  key: READ,
  kind: 'read',
  modes: ['run'],
  placement: { group: 'parties', level: 'basic' },
  risk: 'routine',
  selectors: [],
};
const action: AccessDeclarationInput = {
  key: ACTION,
  kind: 'action',
  // A sensitive Action must support proposing it, so "Plný přístup" holds both modes (O10, O67-Q6).
  modes: ['run', 'propose'],
  placement: { group: 'parties', level: 'manage' },
  risk: 'sensitive',
  selectors: [],
};
const coreRead: AccessDeclarationInput = {
  key: CORE_READ,
  kind: 'read',
  modes: ['run'],
  placement: { group: 'shell', level: 'basic' },
  risk: 'routine',
  selectors: [],
};

/** The composition the stage run is handed: the tenant's module and Core's own (O69). */
const modules: readonly AccessCatalogModule[] = [
  {
    descriptors: [
      { accessDeclaration: read, entrypoint: readEntrypoint },
      { accessDeclaration: action, entrypoint: actionEntrypoint },
    ],
    moduleId: MODULE,
  },
  { descriptors: [{ accessDeclaration: coreRead, entrypoint: coreReadEntrypoint }], moduleId: 'core.shell' },
];

const readCarrier = { accessDeclaration: decodeAccessDeclarationOrThrow(read, readEntrypoint) };
const actionCarrier = { accessDeclaration: decodeAccessDeclarationOrThrow(action, actionEntrypoint) };
const coreReadCarrier = { accessDeclaration: decodeAccessDeclarationOrThrow(coreRead, coreReadEntrypoint) };

const owner = uid(2);
const colleague = uid(3);
const unassigned = uid(4);
const company = uid(5);

/** One operator accounts file entry: an owner, a colleague who holds "Plný přístup", and a plain account. */
const tenantBootstrap = (tenantId: string): StageTenantBootstrap => ({
  accounts: [
    {
      authBindingId: uid(11),
      displayName: 'Owner',
      owner: true,
      principalId: owner,
      providerUserId: `auth-owner-${tenantId}`,
      roles: [],
    },
    {
      authBindingId: uid(12),
      displayName: 'Colleague',
      owner: false,
      principalId: colleague,
      providerUserId: `auth-colleague-${tenantId}`,
      roles: ['full_access'],
    },
    // A named account the operator gave no role: it is a person of the tenant file and holds nothing.
    {
      authBindingId: uid(13),
      displayName: 'Unassigned',
      owner: false,
      principalId: unassigned,
      providerUserId: `auth-unassigned-${tenantId}`,
      roles: [],
    },
  ],
  tenant: {
    defaultLocale: 'cs',
    displayName: 'Stage tenant',
    legalEntity: {
      legalEntityId: company,
      legalName: 'Stage tenant s.r.o.',
      registrationCountry: 'CZ',
      registrationNumber: 'STAGE-0001',
    },
    moduleKey: MODULE,
    moduleStateId: uid(21),
    slug: `stage-tenant-${tenantId.slice(-4)}`,
    tenantId,
  },
});

/** One trusted request scope: the acting person in the tenant context (O66). */
const scopeFor = (tenantId: string, principalId: string) =>
  Schema.decodeEffect(TrustedPrincipalContextSchema)({
    authBindingId: uid(300),
    authContextRef: `session:stage-context-bootstrap:${principalId}`,
    authMethod: 'session' as const,
    principalId,
    tenantId,
  }).pipe(
    Effect.map((context) => ({ ...context, correlationId: 'stage-context-bootstrap' }) satisfies OperationalScope),
    Effect.orDie,
  );

const decisionAt = DateTime.toDateUtc(DateTime.makeUnsafe('2030-01-01T00:00:00Z'));

/** These modules register no staff search, so the tenant's corpus reconciliation provisions nothing. */
const INSTALLATION_OPTIONS = { authenticationNamespaceId: 'staff', composition: { contracts: [] }, modules } as const;

/** The catalog artifact a stage run ships and reads (O69), decoded exactly as the operator command decodes it. */
const SHIPPED_CATALOG = fileURLToPath(new URL('../../../../topology/authorization-catalog.json', import.meta.url));
const shippedModules = Effect.gen(function* readShippedModules() {
  const fileSystem = yield* FileSystem.FileSystem;
  const source = yield* fileSystem.readFileString(SHIPPED_CATALOG);
  const artifact = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ modules: AccessCatalogModulesSchema })),
  )(source);
  return artifact.modules;
}).pipe(Effect.orDie);

/** A failure travels as text: a bootstrap or a reconcile reports a phase plus the reason it recorded. */
class StageFailure extends Schema.TaggedError<StageFailure>()('StageFailure', { reason: Schema.String }) {}

const asStageFailure = (cause: { readonly code: string; readonly reason: string }): StageFailure =>
  new StageFailure({ reason: `${cause.code}: ${cause.reason}` });

/** A refused stage run fails the case with the phase and reason the bootstrap recorded. */
const failClosed = <A>(effect: Effect.Effect<A, StageFailure>): Effect.Effect<A> =>
  effect.pipe(
    Effect.catchTag('StageFailure', (refused) => Effect.die(new Error(`stage bootstrap refused: ${refused.reason}`))),
  );

interface Stage {
  readonly admin: PgClient.PgClient;
  /** One protected capability of the release, asked the way an entrypoint asks it. */
  readonly decide: (input: {
    readonly carrier: { readonly accessDeclaration: ReturnType<typeof decodeAccessDeclarationOrThrow> };
    readonly principalId: string;
    readonly tenantId: string;
  }) => Effect.Effect<AccessDecision>;
  /** One reconcile of the tenant through the single Core writer, as the bootstrap calls it. */
  readonly project: (
    scope: OperationalScope,
  ) => Effect.Effect<
    { readonly deletions: number; readonly touches: number; readonly verified: boolean },
    StageFailure
  >;
  /**
   * The stage bootstrap of one operator accounts file, over this suite's tenant runtime. `declarations`
   * replaces the composition, `projectionEndpoint` the engine the run projects into, and `stalledProjection`
   * is completed once a projection that never answers has started.
   */
  readonly reconcile: (
    input: Parameters<typeof reconcileStageContextBootstraps>[0],
    options?: {
      readonly declarations?: readonly AccessCatalogModule[];
      readonly projectionEndpoint?: string;
      readonly stalledProjection?: Deferred.Deferred<null>;
    },
  ) => Effect.Effect<readonly { readonly owner: boolean; readonly principalId: string }[], StageFailure>;
  /** The declarations of the catalog artifact the deployment ships. */
  readonly shipped: Effect.Effect<readonly AccessCatalogModule[]>;
  /** The case's own tenant: random, so no case reads another case's tuples in the shared engine. */
  readonly tenantId: string;
}

/** The compiler over `projection`; with `stalled`, a projection starts, says so and never answers. */
const compilerFor = (projection: SpiceDbConfigValue, stalled?: Deferred.Deferred<null>) => {
  const compiler = makeAccessProjectionCompiler(makeAccessProjectionTransport(projection));
  return stalled === undefined
    ? compiler
    : { ...compiler, reconcile: () => Deferred.succeed(stalled, null).pipe(Effect.andThen(Effect.never)) };
};

const withStage = <Value, Failure>(run: (stage: Stage) => Effect.Effect<Value, Failure>) =>
  Effect.gen(function* stageScenario() {
    const crypto = yield* SecureRandom.SecureRandom;
    const [connections, spiceDb] = yield* Effect.all([loadDatabaseConnectionPair(), loadSpiceDbConfig()], {
      concurrency: 2,
    }).pipe(Effect.orDie);
    const bootstrapConnection = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 });
    const database = `stage_bootstrap_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
    yield* bootstrapConnection.unsafe(`create database "${database}"`).pipe(Effect.orDie);
    yield* Effect.addFinalizer(() =>
      bootstrapConnection.unsafe(`drop database if exists "${database}" with (force)`).pipe(Effect.orDie),
    );
    const admin = yield* makeTestPgClient(replacedDatabase(connections.admin.connectionString, database), {
      maxConnections: 2,
    });
    // The whole committed schema; the stage bootstrap creates the tenant's identity rows itself, so the suite
    // seeds nothing.
    yield* createTemplateDatabase(admin);
    const runtime = yield* makeTestPgClient(replacedDatabase(connections.runtime.connectionString, database), {
      maxConnections: 2,
    });
    const executor = yield* makeTestDatabaseFromClient(runtime, coreRelations);
    // The suite owns the engine's schema, so it starts from exactly the v2 definitions Core serves.
    yield* Effect.acquireUseRelease(
      Effect.sync(() => newSpiceDbGrpcClient(spiceDb)),
      (client) =>
        Effect.tryPromise(() =>
          client.promises.writeSchema(v1.WriteSchemaRequest.create({ schema: ONTOS_SPICEDB_SCHEMA })),
        ).pipe(Effect.orDie),
      (client) => Effect.sync(() => client.close()),
    );
    // The engine port over the integration SpiceDB: the runtime's transport reads the deployment's
    // environment, which a suite never owns, so the suite hands the gate its own transport instead.
    const rpc = spiceDbTransport.open(spiceDb, 10_000);
    yield* Effect.addFinalizer(() => Effect.sync(() => rpc.close()));
    const check = Layer.succeed(DecisionCheck, makeSpiceDbDecisionCheckPort(rpc));
    /** The installation writers over this case's database, projecting into the engine `projection` names. */
    const writersFor = (projection: SpiceDbConfigValue, stalled?: Deferred.Deferred<null>) => {
      const engine = Layer.effect(
        AccessProjectionCompiler,
        Effect.sync(() => compilerFor(projection, stalled)),
      );
      const platforms = Layer.mergeAll(Layer.succeed(CoreDatabase, { executor }), engine, NodeServices.layer);
      const intent = TenantIntentLoaderLive.pipe(Layer.provide(platforms));
      const journal = AccessWriteJournalStoreLive.pipe(Layer.provide(platforms));
      const changes = AccessChangesStoreLive.pipe(Layer.provide(platforms));
      const memberships = AccessMembershipStoreLive.pipe(Layer.provide(platforms));
      const stores = Layer.mergeAll(platforms, intent, journal, changes, memberships);
      const catalog = AccessCatalogSnapshotWriterLive.pipe(Layer.provide(stores));
      const writer = AccessProjectionWriterLive.pipe(Layer.provide(stores));
      const bootstrap = TenantAccessBootstrapLive.pipe(Layer.provide(Layer.mergeAll(stores, catalog, writer)));
      return Layer.mergeAll(stores, catalog, writer, bootstrap);
    };
    const base = writersFor(spiceDb);
    const ports = Layer.mergeAll(
      AccessIntentLive,
      AccessDecisionLogLive,
      AccessPrincipalKindSourceLive,
      LegalEntityCandidatesLive,
      check,
    );
    const context = yield* Layer.build(
      Layer.mergeAll(base, AccessDecisionLive.pipe(Layer.provide(ports), Layer.provide(base))),
    );
    const gate = Context.get(context, AccessDecisionGate);
    const projectionWriter = Context.get(context, AccessProjectionWriter);
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* run({
      admin,
      decide: ({ carrier, principalId, tenantId }) =>
        Effect.flatMap(scopeFor(tenantId, principalId), (scope) =>
          gate.decide({ carrier, legalEntityScope: 'forbidden', now: decisionAt, scope }),
        ).pipe(Effect.provide(context)),
      project: (scope) =>
        projectionWriter.reconcileTenant({ scope }).pipe(Effect.mapError(asStageFailure), Effect.provide(context)),
      reconcile: (input, options) =>
        Effect.gen(function* reconcileStage() {
          const endpoint = options?.projectionEndpoint;
          const stalled = options?.stalledProjection;
          const writers =
            endpoint === undefined && stalled === undefined
              ? context
              : yield* Layer.build(writersFor({ ...spiceDb, endpoint: endpoint ?? spiceDb.endpoint }, stalled));
          return yield* reconcileStageContextBootstraps(input, {
            ...INSTALLATION_OPTIONS,
            modules: options?.declarations ?? modules,
          }).pipe(Effect.mapError(asStageFailure), Effect.provide(writers));
        }).pipe(Effect.scoped, Effect.provideService(SecureRandom.SecureRandom, crypto)),
      shipped: Effect.provideService(shippedModules, FileSystem.FileSystem, fileSystem),
      tenantId: yield* crypto.uuidV4(),
    });
  }).pipe(Effect.scoped);

/** The first governed read a module of a composition declares, as the gate takes it. */
const readCarrierOf = (declarations: readonly AccessCatalogModule[], moduleKey: string) => {
  const descriptor = declarations
    .find(({ moduleId }) => moduleId === moduleKey)
    ?.descriptors.find(({ accessDeclaration }) => accessDeclaration?.kind === 'read');
  return descriptor?.accessDeclaration === undefined
    ? undefined
    : { accessDeclaration: decodeAccessDeclarationOrThrow(descriptor.accessDeclaration, descriptor.entrypoint) };
};

/** Every identity, intent and binding row a stage run may write for one tenant, counted. */
const stageRowCounts = (stage: Stage) =>
  stage.admin
    .unsafe<Record<string, number>>(
      `select
         (select count(*)::int from core.principals where tenant_id = '${stage.tenantId}') as principals,
         (select count(*)::int from core.principal_auth_bindings where tenant_id = '${stage.tenantId}') as auth_bindings,
         (select count(*)::int from core.tenant_module_states where tenant_id = '${stage.tenantId}') as module_states,
         (select count(*)::int from core.access_scopes where tenant_id = '${stage.tenantId}') as scopes,
         (select count(*)::int from core.access_memberships where tenant_id = '${stage.tenantId}') as memberships,
         (select count(*)::int from core.access_roles where tenant_id = '${stage.tenantId}') as roles,
         (select count(*)::int from core.access_assignments where tenant_id = '${stage.tenantId}') as assignments,
         (select count(*)::int from core.access_workload_bindings where tenant_id = '${stage.tenantId}') as workload_bindings,
         (select count(*)::int from core.access_catalog_snapshots) as releases`,
    )
    .pipe(
      Effect.orDie,
      Effect.map(([counts]) => counts),
    );

const workloadBindingsOf = (stage: Stage) =>
  stage.admin
    .unsafe<{ principal_id: string; status: string; workload_key: string }>(
      `select principal_id, status, workload_key from core.access_workload_bindings
       where tenant_id = '${stage.tenantId}' order by workload_key`,
    )
    .pipe(Effect.orDie);

const WORKLOAD = 'payment.provider-reconciliation';

/** The operator entry with one declared workload of the colleague account. */
const tenantWithWorkload = (tenantId: string): StageTenantBootstrap => {
  const entry = tenantBootstrap(tenantId);
  return { ...entry, tenant: { ...entry.tenant, workloads: [{ principalId: colleague, workloadKey: WORKLOAD }] } };
};

const nativeServices = Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto);

it.layer(nativeServices)('stage context bootstrap', (suite) => {
  suite.effect('creates the tenant for its owner, its full-access colleague and nobody else', () =>
    withStage((stage) =>
      Effect.gen(function* createsStageTenant() {
        const { tenantId } = stage;
        const results = yield* stage
          .reconcile({ retiredTenants: [], tenants: [tenantBootstrap(tenantId)] })
          .pipe(failClosed);
        expect(results.map(({ owner: isOwner, principalId }) => ({ owner: isOwner, principalId }))).toEqual([
          { owner: true, principalId: owner },
          { owner: false, principalId: colleague },
          { owner: false, principalId: unassigned },
        ]);
        // The owner holds the release: both the module's capabilities and Core's own.
        for (const carrier of [readCarrier, actionCarrier, coreReadCarrier]) {
          const decision = yield* stage.decide({ carrier, principalId: owner, tenantId });
          expect(decision.outcome).toBe('ALLOWED');
        }
        // Provenance is the person each access record names as its writer. The stage bootstrap has no installer
        // identity of its own: every role, revision, membership and assignment names the Tenant's owner account.
        const authors = yield* stage.admin
          .unsafe<{ author: string; record: string }>(
            `select 'role' as record, created_by as author from core.access_roles where tenant_id = '${tenantId}'
             union select 'revision', created_by from core.access_role_revisions where tenant_id = '${tenantId}'
             union select 'membership', recorded_by from core.access_memberships where tenant_id = '${tenantId}'
             union select 'assignment', assigned_by from core.access_assignments where tenant_id = '${tenantId}'
             order by record`,
          )
          .pipe(Effect.orDie);
        expect(authors).toEqual(
          ['assignment', 'membership', 'revision', 'role'].map((record) => ({ author: owner, record })),
        );
        // The colleague the file names with `full_access` holds it too — a second assignment of the same
        // role in the same scope, which is what the stage bootstrap adds beside the owner's.
        expect((yield* stage.decide({ carrier: readCarrier, principalId: colleague, tenantId })).outcome).toBe(
          'ALLOWED',
        );
        // The negative control: a named account without a role holds nothing, and no member default exists.
        // The stage bootstrap gives it identity rows but no membership, so the gate refuses it at the scope
        // before any grant is read (R5a-1).
        const denied = yield* stage.decide({ carrier: readCarrier, principalId: unassigned, tenantId });
        expect(denied.outcome).toBe('DENIED');
        expect(denied.reasons.map(({ code }) => code)).toContain('deny.scope_mismatch');
        // The tenant is a real scope of the v2 model, not a legacy tuple set.
        const scopes = yield* stage.admin
          .unsafe<{ scope_id: string }>(`select scope_id from core.access_scopes where tenant_id = '${tenantId}'`)
          .pipe(Effect.orDie);
        expect(scopes.map(({ scope_id: scopeId }) => scopeId)).toContain(
          tenantContextScopeId(TenantIdSchema.make(tenantId)),
        );
      }),
    ),
  );

  suite.effect('reconciles an unchanged stage tenant to nothing, so a re-run is a no-op', () =>
    withStage((stage) =>
      Effect.gen(function* reconcilesIdempotently() {
        const { tenantId } = stage;
        yield* stage.reconcile({ retiredTenants: [], tenants: [tenantBootstrap(tenantId)] }).pipe(failClosed);
        const scope = yield* scopeFor(tenantId, owner);
        const repeated = yield* stage.project(scope).pipe(failClosed);
        // The intent did not move, so the plan and the graph are equal: nothing is written and the writer
        // records the intent it verified.
        expect(repeated.touches).toBe(0);
        expect(repeated.deletions).toBe(0);
        expect(repeated.verified).toBe(true);
        // Running the whole stage bootstrap again resumes what it wrote instead of adding to it.
        yield* stage.reconcile({ retiredTenants: [], tenants: [tenantBootstrap(tenantId)] }).pipe(failClosed);
        const after = yield* stage.project(scope).pipe(failClosed);
        expect(after.touches).toBe(0);
        expect((yield* stage.decide({ carrier: readCarrier, principalId: owner, tenantId })).outcome).toBe('ALLOWED');
      }),
    ),
  );

  suite.effect('a retired stage tenant stops deciding', () =>
    withStage((stage) =>
      Effect.gen(function* retiresTenant() {
        const { tenantId } = stage;
        yield* stage.reconcile({ retiredTenants: [], tenants: [tenantBootstrap(tenantId)] }).pipe(failClosed);
        expect((yield* stage.decide({ carrier: readCarrier, principalId: owner, tenantId })).outcome).toBe('ALLOWED');
        // The operator removes the tenant from the file and names it as retired: its memberships and
        // assignments are revoked in intent and the reconcile takes the tuples with them.
        const retired = yield* stage
          .reconcile({
            retiredTenants: [
              {
                legalEntityId: LegalEntityIdSchema.make(company),
                principalIds: [PrincipalIdSchema.make(owner)],
                tenantId: TenantIdSchema.make(tenantId),
              },
            ],
            tenants: [],
          })
          .pipe(failClosed);
        expect(retired).toEqual([]);
        // The negative control: nothing of the retired tenant answers any more.
        for (const principalId of [owner, colleague]) {
          const decision = yield* stage.decide({ carrier: readCarrier, principalId, tenantId });
          expect(decision.outcome).toBe('DENIED');
        }
        const counts = yield* stage.admin
          .unsafe<{ count: string }>(
            `select count(*)::text as count from core.access_assignments
             where tenant_id = '${tenantId}' and status = 'active'`,
          )
          .pipe(Effect.orDie);
        expect(counts.map(({ count }) => count)).toEqual(['0']);
      }),
    ),
  );

  suite.effect('releases the whole shipped catalog, grants installed modules only, and a retry adds nothing', () =>
    withStage((stage) =>
      Effect.gen(function* projectsShippedCatalog() {
        const { tenantId } = stage;
        const declarations = yield* stage.shipped;
        const installed = new Set(installedModuleKeysOf([MODULE], declarations));
        const partyRead = readCarrierOf(declarations, MODULE);
        // A module the shipped artifact declares and the stage tenant does not install.
        const omittedRead = readCarrierOf(declarations, 'commerce.catalog');
        if (partyRead === undefined || omittedRead === undefined) {
          return yield* Effect.die(new Error('the shipped artifact must declare reads of both modules'));
        }
        const ask = () => stage.decide({ carrier: partyRead, principalId: owner, tenantId });
        // Nothing is pre-granted: before the run the gate has no answer for the owner.
        expect((yield* ask()).outcome).not.toBe('ALLOWED');

        const input = { retiredTenants: [], tenants: [tenantWithWorkload(tenantId)] };
        yield* stage.reconcile(input, { declarations }).pipe(failClosed);
        // The first projection: the real engine answers from the tuples this run wrote.
        expect((yield* ask()).outcome).toBe('ALLOWED');
        expect((yield* stage.decide({ carrier: omittedRead, principalId: owner, tenantId })).outcome).toBe('DENIED');
        const released = yield* stage.admin
          .unsafe<{ module_key: string }>(
            `select distinct entry_json->>'moduleKey' as module_key from core.access_catalog_entries order by 1`,
          )
          .pipe(Effect.orDie);
        // The release is global (#2250): it declares modules this tenant does not install, which grant nothing.
        expect(installed.has('commerce.catalog')).toBe(false);
        expect(released.map(({ module_key: moduleKey }) => moduleKey)).toEqual(
          declarations.map(({ moduleId }) => moduleId).toSorted(),
        );
        expect(yield* workloadBindingsOf(stage)).toEqual([
          { principal_id: colleague, status: 'active', workload_key: WORKLOAD },
        ]);

        const first = yield* stageRowCounts(stage);
        yield* stage.reconcile(input, { declarations }).pipe(failClosed);
        expect(yield* stageRowCounts(stage)).toEqual(first);
        const projected = yield* scopeFor(tenantId, owner).pipe(Effect.flatMap(stage.project), failClosed);
        expect(projected).toMatchObject({ deletions: 0, touches: 0, verified: true });
        return yield* Effect.void;
      }),
    ),
  );

  suite.effect('writes identity before access and bindings, and an unprojected run is no success', () =>
    withStage((stage) =>
      Effect.gen(function* refusesUnprojectedRun() {
        const { tenantId } = stage;
        const input = { retiredTenants: [], tenants: [tenantWithWorkload(tenantId)] };
        const refused = yield* stage.reconcile(input, { projectionEndpoint: '127.0.0.1:1' }).pipe(Effect.flip);
        expect(refused.reason).toContain('access_bootstrap_projection_refused');
        // The run stopped at the projection: identity and access intent exist, the workload is not yet bound.
        const partial = yield* stageRowCounts(stage);
        expect(partial).toMatchObject({ principals: 3, workload_bindings: 0 });
        expect(partial?.['assignments']).toBeGreaterThan(0);
        expect((yield* stage.decide({ carrier: readCarrier, principalId: owner, tenantId })).outcome).not.toBe(
          'ALLOWED',
        );
        // The same input over a reachable engine finishes the same tenant.
        yield* stage.reconcile(input).pipe(failClosed);
        expect((yield* stage.decide({ carrier: readCarrier, principalId: owner, tenantId })).outcome).toBe('ALLOWED');
        expect(yield* stageRowCounts(stage)).toMatchObject({ principals: 3, workload_bindings: 1 });
      }),
    ),
  );

  suite.effect('resumes the same tenant after a run is interrupted between its intent and its projection', () =>
    withStage((stage) =>
      Effect.gen(function* resumesInterruptedRun() {
        const { tenantId } = stage;
        const input = { retiredTenants: [], tenants: [tenantWithWorkload(tenantId)] };
        const projecting = yield* Deferred.make<null>();
        const run = yield* stage.reconcile(input, { stalledProjection: projecting }).pipe(Effect.forkChild);
        yield* Deferred.await(projecting);
        yield* Fiber.interrupt(run);
        const partial = yield* stageRowCounts(stage);
        expect(partial).toMatchObject({ principals: 3, workload_bindings: 0 });
        expect(partial?.['assignments']).toBeGreaterThan(0);

        yield* stage.reconcile(input).pipe(failClosed);
        expect((yield* stage.decide({ carrier: readCarrier, principalId: owner, tenantId })).outcome).toBe('ALLOWED');
        const resumed = yield* stageRowCounts(stage);
        expect(resumed).toMatchObject({ principals: 3, workload_bindings: 1 });
        // The finished tenant is the same one: an exact repeat adds nothing.
        yield* stage.reconcile(input).pipe(failClosed);
        expect(yield* stageRowCounts(stage)).toEqual(resumed);
      }),
    ),
  );

  for (const ended of [
    {
      name: 'revoked its assignments',
      statement: (tenantId: string) =>
        `update core.access_assignments set status = 'revoked' where tenant_id = '${tenantId}' and principal_id = '${owner}'`,
      status: 'revoked',
      still: (tenantId: string) =>
        `select distinct status from core.access_assignments where tenant_id = '${tenantId}' and principal_id = '${owner}'`,
    },
    {
      name: 'saw its assignments expire',
      statement: (tenantId: string) =>
        `update core.access_assignments set status = 'expired' where tenant_id = '${tenantId}' and principal_id = '${owner}'`,
      status: 'expired',
      still: (tenantId: string) =>
        `select distinct status from core.access_assignments where tenant_id = '${tenantId}' and principal_id = '${owner}'`,
    },
    {
      name: 'revoked the ownership of the tenant',
      statement: (tenantId: string) =>
        `update core.access_memberships set status = 'revoked'
         where tenant_id = '${tenantId}' and principal_id = '${owner}' and kind = 'owner'`,
      status: 'revoked',
      still: (tenantId: string) =>
        `select distinct status from core.access_memberships
         where tenant_id = '${tenantId}' and principal_id = '${owner}' and kind = 'owner'`,
    },
  ] as const) {
    suite.effect(`refuses a rerun after an administrator ${ended.name}, and never revives it`, () =>
      withStage((stage) =>
        Effect.gen(function* refusesEndedOwnerAuthority() {
          const { tenantId } = stage;
          const input = { retiredTenants: [], tenants: [tenantWithWorkload(tenantId)] };
          yield* stage.reconcile(input).pipe(failClosed);
          yield* stage.admin.unsafe(ended.statement(tenantId)).pipe(Effect.orDie);
          const refused = yield* stage.reconcile(input).pipe(Effect.flip);
          expect(refused.reason).toMatch(/owner .* has no current access.*never revives ended authority/u);
          expect(yield* stage.admin.unsafe<{ status: string }>(ended.still(tenantId)).pipe(Effect.orDie)).toEqual([
            { status: ended.status },
          ]);
        }),
      ),
    );
  }

  suite.effect('refuses a revoked declared binding and a principal of another tenant, never reviving either', () =>
    withStage((stage) =>
      Effect.gen(function* refusesStaleOrForeignInput() {
        const { tenantId } = stage;
        const input = { retiredTenants: [], tenants: [tenantWithWorkload(tenantId)] };
        yield* stage.reconcile(input).pipe(failClosed);
        yield* stage.admin
          .unsafe(
            `update core.access_workload_bindings set status = 'revoked', revoked_at = now()
             where tenant_id = '${tenantId}'`,
          )
          .pipe(Effect.orDie);
        const revoked = yield* stage.reconcile(input).pipe(Effect.flip);
        expect(revoked.reason).toMatch(new RegExp(`${WORKLOAD}.*revoked`, 'u'));
        expect(yield* workloadBindingsOf(stage)).toEqual([
          { principal_id: colleague, status: 'revoked', workload_key: WORKLOAD },
        ]);

        // A second tenant that names the first one's principals is a conflict and writes nothing of its own.
        const otherTenantId = uid(900);
        const other = tenantBootstrap(otherTenantId);
        const borrowed = yield* stage
          .reconcile({
            retiredTenants: [],
            tenants: [
              {
                ...other,
                tenant: {
                  ...other.tenant,
                  legalEntity: { ...other.tenant.legalEntity, legalEntityId: uid(905) },
                  moduleStateId: uid(921),
                },
              },
            ],
          })
          .pipe(Effect.flip);
        expect(borrowed.reason).toMatch(/Existing principal conflicts/u);
        const foreignRows = yield* stage.admin
          .unsafe<{ count: number }>(
            `select count(*)::int as count from core.tenants where tenant_id = '${otherTenantId}'`,
          )
          .pipe(Effect.orDie);
        expect(foreignRows).toEqual([{ count: 0 }]);
      }),
    ),
  );
});
