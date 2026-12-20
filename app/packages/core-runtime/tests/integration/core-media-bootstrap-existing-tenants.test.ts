import {
  buildAccessCatalogRelease,
  catalogReleaseDigest,
  catalogReleaseId,
  verifiedRelease,
} from '../../src/access/catalog/release.ts';
import { v1 } from '@authzed/authzed-node';
import { fileURLToPath } from 'node:url';

import { NodeCrypto, NodeServices } from '@effect/platform-node';
import type { PgClient } from '@effect/sql-pg';
import { Cause, Context, DateTime, Effect, Exit, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect';
import type { Scope } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { accessCatalogOwnerPin } from '../../src/access/catalog/approval.ts';
import { ActiveApplicationCompositionSnapshotSchema } from '../../src/modules/active-application-composition.ts';
import { ONTOS_SHELL_CONTRIBUTION_ABI } from '../../src/modules/application-composition.ts';
import {
  makeModuleContractFixture,
  makePublishedApplicationCompositionSnapshotFixture,
} from '../../src/testing/module-contract.ts';
import { AccessDecisionGate } from '../../src/access/enforcement/contract.ts';
import { isPendingFieldGroup } from '../../src/access/enforcement/released-field-group-paths.ts';
import { capabilityPolicyOf } from '../../src/access/enforcement/capability.ts';
import { makeReleasedSearchPaths } from '../../src/access/enforcement/released-search-paths.ts';
import type { ReleasedSearchPathsService } from '../../src/access/enforcement/released-search-paths.ts';
import { AccessDecisionLive } from '../../src/access/enforcement/service.ts';
import { AccessProjectionCompiler } from '../../src/access/intent/projection-compiler.ts';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '../../src/access/compiler/spice-db-compiler.ts';
import { AccessChangesCommands, AccessChangesCommandsLive } from '../../src/access/changes/commands.ts';
import type {
  AccessChangesCommandsService,
  AccessChangesItemView,
  AccessChangesView,
} from '../../src/access/changes/commands.ts';
import { AccessChangesStoreLive } from '../../src/access/changes/persistence/drizzle-store.ts';
import {
  AccessReleasePublicationStore,
  AccessReleasePublicationStoreLive,
} from '../../src/access/changes/persistence/publication-store.ts';
import { AccessChangesStore } from '../../src/access/changes/persistence/store.ts';
import { publishAccessCatalogRelease } from '../../src/access/changes/release-publication.ts';
import { planRoleCellEdit } from '../../src/access/changes/role-edits.ts';
import { writeRoleCreation, writeRoleRevision } from '../../src/access/changes/role-revision.ts';
import { AccessPeopleStore, AccessPeopleStoreLive } from '../../src/access/intent/people-store.ts';
import { AccessTeamStoreLive } from '../../src/access/intent/teams.ts';
import type { AccessMode, Cell } from '../../src/access/model.ts';
import {
  AccessCatalogSnapshotWriter,
  AccessCatalogSnapshotWriterLive,
  makeAccessCatalogSnapshotWriterLive,
} from '../../src/access/intent/catalog-snapshot-writer.ts';
import { AccessMembershipStoreLive } from '../../src/access/intent/memberships.ts';
import { AccessProjectionWriter, AccessProjectionWriterLive } from '../../src/access/intent/projection-writer.ts';
import { TenantIntentLoaderLive } from '../../src/access/intent/tenant-intent-loader.ts';
import type { TenantIntentLoader } from '../../src/access/intent/tenant-intent-loader.ts';
import { AccessWriteJournalStoreLive } from '../../src/access/lifecycle/persistence/journal-store.ts';
import { TenantAccessBootstrapLive } from '../../src/access/bootstrap/bootstrap-tenant-access.ts';
import {
  AccessDecisionLogLive,
  AccessIntentLive,
  AccessPrincipalKindSourceLive,
  LegalEntityCandidatesLive,
} from '../../src/actions/runtime-wiring.ts';
import { DecisionCheck } from '../../src/access/decision/engine.ts';
import { makeSpiceDbDecisionCheckPort } from '../../src/access/decision/spicedb-check-port.ts';
import { spiceDbTransport } from '#spicedb-transport';
import {
  CapabilityKeySchema,
  CatalogSnapshotIdSchema,
  ModuleKeySchema,
  PrincipalIdSchema,
  RecordKeySchema,
  RoleIdSchema,
  RoleRevisionIdSchema,
  TenantIdSchema,
} from '../../src/access/ids.ts';
import { withOptional } from '../../src/access/decision/optional.ts';
import type { CatalogSnapshotId, ModuleKey, RecordKey } from '../../src/access/ids.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { AccessFieldGroupSchema, decodeAccessDeclarationOrThrow } from '../../src/authorization/access-declaration.ts';
import type {
  AccessCatalogModule,
  AccessDeclarationInput,
  AccessFieldGroupInput,
} from '../../src/authorization/access-declaration.ts';
import type { AccessDecision, ParentReadRequirement } from '../../src/access/decision/contract.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { actionInvocations, coreRelations } from '../../src/db/schema.ts';
import { installOperationalScope } from '../../src/db/scoped-transaction.ts';
import { persistTenantModuleStateChange } from '../../src/modules/tenant-module-state-service.ts';
import { makeInstalledCatalogFixture } from '../support/installed-catalog.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { assetMetadataRead } from '../../src/generated-reads/asset-metadata.ts';
import { confirmAssetAction } from '../../src/modules/actions/confirm-asset.action.ts';
import { renameDisplayFilenameAction } from '../../src/modules/actions/rename-display-filename.action.ts';
import { uploadAssetAction } from '../../src/modules/actions/upload-asset.action.ts';
import type { OperationalScope } from '../../src/operations/context.ts';
import { loadSpiceDbConfig } from '../../src/permissions/config.ts';
import { newSpiceDbGrpcClient } from '../../src/permissions/spicedb-grpc-rpc.ts';
import { ONTOS_SPICEDB_SCHEMA } from '../../src/permissions/schema.ts';
import { followReleaseFullAccess } from '../../src/install/release-full-access.ts';
import { reconcileStageContextBootstraps } from '../../src/install/stage-context-bootstrap.ts';
import type { StageTenantBootstrap } from '../../src/install/stage-context-bootstrap.ts';
import { createTemplateDatabase, replacedDatabase } from '../support/access-scenarios/database.ts';
import { insertMembership, insertRoleWithCells, tenantScopeIdOf } from '../support/access-scenarios/scenario.ts';
import { makeTestDatabaseFromClient, makeTestPgClient, makeTestPgSession } from '../support/database.ts';
import { startPostgresFaultProxy } from '../support/postgres-fault-proxy.ts';
import type { PostgresFaultProxy } from '../support/postgres-fault-proxy.ts';
import { PRE_FIELDS_DECLARATIONS, PRE_FIELDS_RELEASE } from '../fixtures/pre-fields-release.ts';

/*
 * A tenant that existed before Core Media, against the stage bootstrap path (lane d20-08, fnd-bootstrap-existing-tenants).
 * Core Media is a Core-owned capability: its `core.media` installation row is DERIVED from the access catalog, never
 * activated as a business module. This suite runs the real stage bootstrap twice over one real PostgreSQL and one
 * real SpiceDB, first with the catalog of the release before Core Media and then with the catalog that carries it, and
 * states exactly what the second run does and does not give a tenant that already holds a published release.
 *
 * The same installation then proves the way forward (#1553, #1777, #2249): a promotion publishes a later release,
 * each tenant is offered its own changes in Novinky, and only the release step (for a Full access role nobody
 * changed) or a person's adoption (for every other role) grants anything, with the role edits and revocations
 * people made in between left standing.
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

/** The composition of the release BEFORE Core Media: the tenant's module and Core's own (O69). */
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

const owner = uid(2);
const unassigned = uid(4);

/**
 * One operator accounts file entry: an owner, a colleague who holds "Plný přístup", and a plain account.
 * A second tenant of one installation passes an offset, so its people and company are its own.
 */
const tenantBootstrap = (tenantId: string, moduleKey = MODULE, offset = 0): StageTenantBootstrap => ({
  accounts: [
    {
      authBindingId: uid(offset + 11),
      displayName: 'Owner',
      owner: true,
      principalId: uid(offset + 2),
      providerUserId: `auth-owner-${tenantId}`,
      roles: [],
    },
    {
      authBindingId: uid(offset + 12),
      displayName: 'Colleague',
      owner: false,
      principalId: uid(offset + 3),
      providerUserId: `auth-colleague-${tenantId}`,
      roles: ['full_access'],
    },
    // A named account the operator gave no role: it is a person of the tenant file and holds nothing.
    {
      authBindingId: uid(offset + 13),
      displayName: 'Unassigned',
      owner: false,
      principalId: uid(offset + 4),
      providerUserId: `auth-unassigned-${tenantId}`,
      roles: [],
    },
  ],
  tenant: {
    defaultLocale: 'cs',
    displayName: 'Stage tenant',
    legalEntity: {
      legalEntityId: uid(offset + 5),
      legalName: 'Stage tenant s.r.o.',
      registrationCountry: 'CZ',
      registrationNumber: `STAGE-${offset}`,
    },
    moduleKey,
    moduleStateId: uid(offset + 21),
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

/** A failure travels as text: a bootstrap or a reconcile reports a phase plus the reason it recorded. */
class StageFailure extends Schema.TaggedError<StageFailure>()('StageFailure', { reason: Schema.String }) {}

const asStageFailure = (cause: { readonly code: string; readonly reason: string }): StageFailure =>
  new StageFailure({ reason: `${cause.code}: ${cause.reason}` });

/** A refused stage run fails the case with the phase and reason the bootstrap recorded. */
const failClosed = <A>(effect: Effect.Effect<A, StageFailure>): Effect.Effect<A> =>
  effect.pipe(
    Effect.catchTag('StageFailure', (refused) => Effect.die(new Error(`stage bootstrap refused: ${refused.reason}`))),
  );

/** The services a suite may ask of an installation. */
type StageServices =
  | AccessChangesCommands
  | AccessChangesStore
  | AccessPeopleStore
  | AccessProjectionWriter
  | AccessReleasePublicationStore
  | CoreDatabase
  | DatabaseIdentityEnrollmentContext
  | TenantIntentLoader;

interface Stage {
  readonly admin: PgClient.PgClient;
  /** The administrative connection of this case's own database, which the publish command reads. */
  readonly adminUrl: string;
  /** One protected capability of the release, asked the way an entrypoint asks it. */
  readonly decide: (input: {
    readonly carrier: { readonly accessDeclaration: ReturnType<typeof decodeAccessDeclarationOrThrow> };
    /** The read a field group rides on, as the field readers name it. */
    readonly parentRead?: ParentReadRequirement;
    readonly principalId: string;
    readonly target?: { readonly moduleKey: ModuleKey; readonly recordKey: RecordKey };
    readonly tenantId: string;
  }) => Effect.Effect<AccessDecision>;
  readonly offlineCommands: AccessChangesCommandsService;
  /** One reconcile of the tenant through the single Core writer, as the bootstrap calls it. */
  readonly project: (
    scope: OperationalScope,
  ) => Effect.Effect<
    { readonly deletions: number; readonly touches: number; readonly verified: boolean },
    StageFailure
  >;
  /** The stage bootstrap of one operator accounts file, over this suite's tenant runtime. */
  readonly reconcile: (
    input: Parameters<typeof reconcileStageContextBootstraps>[0],
    release: readonly AccessCatalogModule[],
  ) => Effect.Effect<readonly { readonly owner: boolean; readonly principalId: string }[], StageFailure>;
  /** What the gate's field redaction reads of the published release (T1-2). */
  readonly releasedFieldPaths: ReleasedSearchPathsService;
  /** Runs an effect over this installation's services: commands, stores and publication. */
  readonly run: <Value, Failure>(effect: Effect.Effect<Value, Failure, StageServices>) => Effect.Effect<Value, Failure>;
  readonly runtimeUrl: string;
  /** The case's own tenant: random, so no case reads another case's tuples in the shared engine. */
  readonly tenantId: string;
  /** A fresh identifier for whatever else a case creates. */
  readonly uuid: Effect.Effect<string>;
}

/** What a case may ask of the platform beside the installation: files and processes of its own. */
type PlatformServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner;

const withStage = <Value, Failure>(
  run: (stage: Stage) => Effect.Effect<Value, Failure, PlatformServices>,
  /** Puts something between the installation's runtime role and PostgreSQL, as a fault case does. */
  route: (runtimeUrl: string) => Effect.Effect<string, never, Scope.Scope> = Effect.succeed,
) =>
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
    const runtime = yield* makeTestPgClient(
      yield* route(replacedDatabase(connections.runtime.connectionString, database)),
      { maxConnections: 2 },
    );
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
    const engine = Layer.effect(
      AccessProjectionCompiler,
      Effect.sync(() => makeAccessProjectionCompiler(makeAccessProjectionTransport(spiceDb))),
    );
    const core = Layer.mergeAll(
      Layer.succeed(CoreDatabase, { executor }),
      Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
    );
    const platforms = Layer.mergeAll(core, engine, NodeServices.layer);
    const intent = TenantIntentLoaderLive.pipe(Layer.provide(platforms));
    const journal = AccessWriteJournalStoreLive.pipe(Layer.provide(platforms));
    const changes = AccessChangesStoreLive.pipe(Layer.provide(platforms));
    const memberships = AccessMembershipStoreLive.pipe(Layer.provide(platforms));
    const publication = AccessReleasePublicationStoreLive.pipe(Layer.provide(platforms));
    const people = AccessPeopleStoreLive.pipe(Layer.provide(platforms));
    const teams = AccessTeamStoreLive.pipe(Layer.provide(platforms));
    const stores = Layer.mergeAll(platforms, intent, journal, changes, memberships, publication, people, teams);
    const catalog = AccessCatalogSnapshotWriterLive.pipe(Layer.provide(stores));
    const writer = AccessProjectionWriterLive.pipe(Layer.provide(stores));
    const bootstrap = TenantAccessBootstrapLive.pipe(Layer.provide(Layer.mergeAll(stores, catalog, writer)));
    const commands = AccessChangesCommandsLive.pipe(Layer.provide(Layer.mergeAll(stores, writer)));
    const base = Layer.mergeAll(stores, catalog, writer, bootstrap, commands);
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
    // Only the writer loses its transport. The actual decision reader still reaches SpiceDB.
    const unavailable = Layer.succeed(
      AccessProjectionCompiler,
      makeAccessProjectionCompiler(makeAccessProjectionTransport({ ...spiceDb, endpoint: 'localhost:1' })),
    );
    const offlineWriter = AccessProjectionWriterLive.pipe(Layer.provide(Layer.mergeAll(intent, journal, unavailable)));
    const offline = yield* Layer.build(
      AccessChangesCommandsLive.pipe(Layer.provide(Layer.mergeAll(changes, memberships, intent, offlineWriter))),
    );
    const offlineCommands = Context.get(offline, AccessChangesCommands);
    const gate = Context.get(context, AccessDecisionGate);
    const projectionWriter = Context.get(context, AccessProjectionWriter);
    return yield* run({
      admin,
      adminUrl: replacedDatabase(connections.admin.connectionString, database),
      decide: ({ carrier, parentRead, principalId, target, tenantId }) =>
        Effect.flatMap(scopeFor(tenantId, principalId), (scope) =>
          gate.decide(
            withOptional(
              withOptional({ carrier, legalEntityScope: 'optional', now: decisionAt, scope }, 'target', target),
              'parentRead',
              parentRead,
            ),
          ),
        ).pipe(Effect.provide(context)),
      offlineCommands,
      project: (scope) =>
        projectionWriter.reconcileTenant({ scope }).pipe(Effect.mapError(asStageFailure), Effect.provide(context)),
      reconcile: (input, release) =>
        reconcileStageContextBootstraps(input, {
          authenticationNamespaceId: 'staff',
          composition: { contracts: [] },
          modules: release,
        }).pipe(
          Effect.map(({ accounts }) => accounts),
          Effect.mapError(asStageFailure),
          Effect.provide(context),
        ),
      releasedFieldPaths: makeReleasedSearchPaths({ executor }),
      run: (effect) => Effect.provide(effect, context),
      runtimeUrl: replacedDatabase(connections.runtime.connectionString, database),
      tenantId: yield* crypto.uuidV4(),
      uuid: crypto.uuidV4().pipe(Effect.orDie),
    });
  }).pipe(Effect.scoped);

/** A case whose installation reaches PostgreSQL through the fault proxy. */
const withFaultyStage = <Value, Failure>(
  run: (stage: Stage, proxy: PostgresFaultProxy) => Effect.Effect<Value, Failure, PlatformServices>,
) =>
  Effect.gen(function* faultyStage() {
    let proxy: PostgresFaultProxy | undefined;
    return yield* withStage(
      (stage) => (proxy === undefined ? Effect.die(new Error('No proxy was started')) : run(stage, proxy)),
      (url) =>
        startPostgresFaultProxy(url).pipe(
          Effect.map((started) => {
            proxy = started;
            return started.url;
          }),
        ),
    );
  });

/** A release's Core Media module: the real upload, confirm, rename and metadata read declarations. */
const mediaModule: AccessCatalogModule = {
  descriptors: [
    uploadAssetAction.descriptor,
    confirmAssetAction.descriptor,
    renameDisplayFilenameAction.descriptor,
    assetMetadataRead.descriptor,
  ].flatMap((descriptor) =>
    descriptor.accessDeclaration === undefined
      ? []
      : [{ accessDeclaration: descriptor.accessDeclaration, entrypoint: descriptor.entrypoint }],
  ),
  moduleId: 'core.media',
};
const releaseWithMedia: readonly AccessCatalogModule[] = [...modules, mediaModule];

/** A carrier of the real descriptor's own declaration: the declaration exists, so its absence would be a defect here. */
const carrierOf = (descriptor: {
  readonly accessDeclaration?: AccessDeclarationInput;
  readonly entrypoint: Parameters<typeof decodeAccessDeclarationOrThrow>[1];
}) => ({
  accessDeclaration: decodeAccessDeclarationOrThrow(
    Option.getOrThrow(Option.fromUndefinedOr(descriptor.accessDeclaration)),
    descriptor.entrypoint,
  ),
});
const uploadCarrier = carrierOf(uploadAssetAction.descriptor);
const renameCarrier = carrierOf(renameDisplayFilenameAction.descriptor);
const assetTarget = { moduleKey: ModuleKeySchema.make('core.media'), recordKey: RecordKeySchema.make(uid(900)) };

const decisionInputs: readonly Pick<Parameters<Stage['decide']>[0], 'carrier' | 'target'>[] = [
  { carrier: uploadCarrier },
  { carrier: renameCarrier, target: assetTarget },
];

const mediaStates = (stage: Stage, tenantId: string) =>
  stage.admin
    .unsafe<{ state: string }>(
      `select state from core.tenant_module_states where tenant_id = '${tenantId}' and module_key = 'core.media'`,
    )
    .pipe(Effect.orDie);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  'core media on tenants bootstrapped before it',
  (suite) => {
    suite.effect(
      'a first bootstrap that already carries Core Media derives the installation and lets the owner upload and rename',
      () =>
        withStage((stage) =>
          Effect.gen(function* freshEnvironment() {
            const { tenantId } = stage;
            yield* stage
              .reconcile(
                { attachedLogins: [], retiredPrincipals: [], retiredTenants: [], tenants: [tenantBootstrap(tenantId)] },
                releaseWithMedia,
              )
              .pipe(failClosed);
            // The row is derived from the catalog, never named by the tenant file (its own module list is party.registry).
            expect(yield* mediaStates(stage, tenantId)).toEqual([{ state: 'active' }]);
            for (const input of decisionInputs) {
              const decision = yield* stage.decide({ ...input, principalId: owner, tenantId });
              expect(decision.outcome).toBe('ALLOWED');
            }
            // The negative control: a named account without a role holds nothing, Core Media included.
            const denied = yield* stage.decide({ carrier: uploadCarrier, principalId: unassigned, tenantId });
            expect(denied.outcome).toBe('DENIED');
          }),
        ),
    );

    suite.effect(
      'a tenant bootstrapped before Core Media gets the derived installation row on a re-run, but never a capability of a release it already pinned',
      () =>
        withStage((stage) =>
          Effect.gen(function* existingTenant() {
            const { tenantId } = stage;
            // The tenant existed before D20: its release has no Core Media entry and no installation row.
            yield* stage
              .reconcile(
                { attachedLogins: [], retiredPrincipals: [], retiredTenants: [], tenants: [tenantBootstrap(tenantId)] },
                modules,
              )
              .pipe(failClosed);
            expect(yield* mediaStates(stage, tenantId)).toEqual([]);
            expect((yield* stage.decide({ carrier: readCarrier, principalId: owner, tenantId })).outcome).toBe(
              'ALLOWED',
            );

            // The operator re-runs the stage bootstrap with the catalog of this build, which now carries Core Media.
            yield* stage
              .reconcile(
                { attachedLogins: [], retiredPrincipals: [], retiredTenants: [], tenants: [tenantBootstrap(tenantId)] },
                releaseWithMedia,
              )
              .pipe(failClosed);
            // The derived installation is written (and a second run adds nothing: one row, not two).
            expect(yield* mediaStates(stage, tenantId)).toEqual([{ state: 'active' }]);
            yield* stage
              .reconcile(
                { attachedLogins: [], retiredPrincipals: [], retiredTenants: [], tenants: [tenantBootstrap(tenantId)] },
                releaseWithMedia,
              )
              .pipe(failClosed);
            expect(yield* mediaStates(stage, tenantId)).toEqual([{ state: 'active' }]);
            // What the earlier release already granted is untouched.
            expect((yield* stage.decide({ carrier: readCarrier, principalId: owner, tenantId })).outcome).toBe(
              'ALLOWED',
            );

            // But the bootstrap never rewrites a published release (it is global and pinned by every role revision):
            // the Core Media capabilities are not in it, so even the full-access owner holds none of them. They reach
            // an existing environment only through a later release (its release step for an unchanged Full access role,
            // an adoption in Novinky for any other role), never from this re-run.
            for (const input of decisionInputs) {
              const decision = yield* stage.decide({ ...input, principalId: owner, tenantId });
              expect(decision.outcome).toBe('DENIED');
              expect(decision.reasons.map(({ code }) => code)).toContain('deny.insufficient_grant');
            }
          }),
        ),
    );
  },
);

// ---------------------------------------------------------------------------------------------
// Later releases on existing tenants
// ---------------------------------------------------------------------------------------------

const ASSORTMENT = 'commerce.assortment';
const PARTY_READ = 'party.registry.party.read';
const PARTY_CHANGE = 'party.registry.party.change';
const TAG_CHANGE = 'party.registry.tag.change';
const NOTE_ADD = 'party.registry.note.add';
const PARTY_EXPORT = 'party.registry.party.export';
const RULE_READ = 'commerce.assortment.rule.read';
const RULE_NOTE = 'commerce.assortment.rule.note';
const SHELL_READ = 'core.shell.composition.read';

const entrypointOf = (moduleKey: string, entrypointKey: string, access: 'read' | 'write') =>
  defineTenantModuleEntrypoint({
    access,
    authorization: { kind: 'protected' },
    entrypointKey,
    moduleKey,
    role: access === 'read' ? 'api' : 'action',
  });

interface Declared {
  readonly access: 'read' | 'write';
  readonly declaration: AccessDeclarationInput;
  readonly entrypointKey: string;
  readonly moduleKey: string;
}

const declared = (
  key: string,
  input: Partial<AccessDeclarationInput> & { readonly moduleKey?: string } = {},
): Declared => {
  const { moduleKey = MODULE, ...declaration } = input;
  const kind = declaration.kind ?? 'action';
  return {
    access: kind === 'read' || kind === 'export' ? 'read' : 'write',
    declaration: {
      key,
      kind,
      modes: ['run'],
      placement: { group: 'parties', level: 'basic' },
      risk: 'routine',
      selectors: [],
      ...declaration,
    },
    entrypointKey: `${moduleKey}.${kind === 'read' || kind === 'export' ? 'api' : 'action'}.${key.split('.').slice(-2).join('-')}`,
    moduleKey,
  };
};

const composition = (values: readonly Declared[]): readonly AccessCatalogModule[] =>
  [...new Set(values.map(({ moduleKey }) => moduleKey))].map((moduleId) => ({
    descriptors: values
      .filter(({ moduleKey }) => moduleKey === moduleId)
      .map((value) => ({
        accessDeclaration: value.declaration,
        entrypoint: entrypointOf(value.moduleKey, value.entrypointKey, value.access),
      })),
    moduleId,
  }));

const decodeSalaryGroup = Schema.decodeUnknownSync(AccessFieldGroupSchema);
const SALARY_GROUP = `${PARTY_READ}.salary`;

/** One sensitive field group of the party read, naming these result paths. */
const salaryGroupInput = (fields: readonly string[]): AccessFieldGroupInput => ({
  fieldClass: 'salaries',
  fields: [...fields],
  key: SALARY_GROUP,
  kind: 'field_read',
  modes: ['run'],
  placement: { group: 'parties', level: 'extended' },
  risk: 'sensitive',
  selectors: [],
});

/** A build whose party read names these result paths as one sensitive field group. */
const withSalaryGroup = (build: readonly AccessCatalogModule[], fields: readonly string[]) =>
  build.map((module) => ({
    ...module,
    descriptors: module.descriptors.map((descriptor) =>
      descriptor.accessDeclaration?.key === PARTY_READ
        ? { ...descriptor, accessFieldGroups: [salaryGroupInput(fields)] }
        : descriptor,
    ),
  }));

/** The paths the gate's redaction governs for a group the deployed code declares with these paths (T1-2). */
const governedPathsOf = (stage: Stage, declaredFields: readonly string[]) =>
  stage.releasedFieldPaths
    .governed(PARTY_READ, [decodeSalaryGroup(salaryGroupInput(declaredFields))])
    .pipe(Effect.map((result) => result.map(({ fields }) => [...fields].toSorted())));

const releaseCarrierOf = (value: Declared) => ({
  accessDeclaration: decodeAccessDeclarationOrThrow(
    value.declaration,
    entrypointOf(value.moduleKey, value.entrypointKey, value.access),
  ),
});

const shellRead = declared(SHELL_READ, { kind: 'read', moduleKey: 'core.shell' });
const partyRead = declared(PARTY_READ, { kind: 'read' });
const partyChange = declared(PARTY_CHANGE, { modes: ['run', 'propose'], risk: 'sensitive' });
const tagChange = declared(TAG_CHANGE, { modes: ['run', 'propose'] });
const ruleRead = declared(RULE_READ, { kind: 'read', moduleKey: ASSORTMENT });
const noteAdd = declared(NOTE_ADD);
const partyExport = declared(PARTY_EXPORT, { kind: 'export', risk: 'sensitive' });
const ruleNote = declared(RULE_NOTE, { moduleKey: ASSORTMENT });

/** An administration page of the Shell that admits a company administrator (O88). */
const agentsAdminPage: AccessCatalogModule = {
  descriptors: [
    {
      accessDeclaration: {
        admitsAdminSurface: true,
        key: 'shell-super-app.access-admin.agents',
        kind: 'admin',
        modes: ['run'],
        placement: { group: 'access', level: 'manage' },
        risk: 'sensitive',
        selectors: [],
      },
      entrypoint: defineTenantModuleEntrypoint({
        access: 'read',
        authorization: { kind: 'protected' },
        entrypointKey: 'shell-super-app.page.access-agents',
        moduleKey: 'shell-super-app',
        role: 'page',
      }),
    },
  ],
  moduleId: 'shell-super-app',
};

/** The build every tenant of these cases started on. */
const FIRST_BUILD = composition([shellRead, partyRead, partyChange, tagChange]);

const releaseCarriers = {
  [NOTE_ADD]: releaseCarrierOf(noteAdd),
  [PARTY_CHANGE]: releaseCarrierOf(partyChange),
  [PARTY_EXPORT]: releaseCarrierOf(partyExport),
  [PARTY_READ]: releaseCarrierOf(partyRead),
  [TAG_CHANGE]: releaseCarrierOf(tagChange),
};

interface Tenant {
  readonly owner: string;
  readonly scope: OperationalScope;
  readonly tenantId: string;
}

const bootstrapTenant = Effect.fnUntraced(function* bootstrapTenantEffect(
  stage: Stage,
  build: readonly AccessCatalogModule[],
  input: { readonly moduleKey?: string; readonly offset: number; readonly tenantId?: string },
) {
  const tenantId = input.tenantId ?? (yield* stage.uuid);
  yield* stage
    .reconcile(
      {
        attachedLogins: [],
        retiredPrincipals: [],
        retiredTenants: [],
        tenants: [tenantBootstrap(tenantId, input.moduleKey ?? MODULE, input.offset)],
      },
      build,
    )
    .pipe(failClosed);
  const tenantOwner = uid(input.offset + 2);
  const tenant: Tenant = { owner: tenantOwner, scope: yield* scopeFor(tenantId, tenantOwner), tenantId };
  return tenant;
});

const gateOutcome = (stage: Stage, tenant: Tenant, key: keyof typeof releaseCarriers) =>
  stage
    .decide({ carrier: releaseCarriers[key], principalId: tenant.owner, tenantId: tenant.tenantId })
    .pipe(Effect.map((decision) => decision.outcome));

/** The stored entries of these capabilities, as a release holds them. */
const rowsOf = <Row extends { readonly capability_key: string }>(rows: readonly Row[], keys: ReadonlySet<string>) =>
  rows.filter((row) => keys.has(row.capability_key));

const PUBLISH_COMMAND = fileURLToPath(
  new URL('../../../../scripts/authorization-catalog-publish.mts', import.meta.url),
);
const jsonOf = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Everything a run printed, in one text. */
const printedBy = (result: PublishRun) => `${result.stdout}${result.stderr}`;

interface PublishRun {
  readonly status: number;
  readonly stderr: string;
  readonly stdout: string;
}

const PublicationControlSchema = Schema.Literals(['wrong-target', 'runtime', 'selective', 'missing-retained']);
type PublicationControl = typeof PublicationControlSchema.Type;

/** Owners a selective promotion did not rebuild: the inventory they were built from, and whose copy is shipped. */
interface RetainedOwners {
  readonly archived: readonly string[];
  readonly modules: readonly string[];
  readonly original: readonly AccessCatalogModule[];
}

// Stand in for provider deployment only. The publisher validates real owner pins, the sealed
// composition and the native target authority before it can change any catalog state.
const approveBuild = Effect.fnUntraced(function* approveBuildEffect(
  stage: Stage,
  root: string,
  build: readonly AccessCatalogModule[],
  control?: PublicationControl,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const contractInputs = yield* Effect.forEach(
    build.filter(({ moduleId }) => !moduleId.startsWith('core.') && moduleId !== 'shell-super-app'),
    Effect.fnUntraced(function* pinModule({ moduleId }) {
      const { accessCatalogSha256 } = yield* accessCatalogOwnerPin(root, moduleId);
      return {
        ...makeModuleContractFixture({
          appId: moduleId.replaceAll('.', '-'),
          buildMarker: accessCatalogSha256,
          moduleId,
        }),
        accessCatalogSha256,
      };
    }),
    { concurrency: 4 },
  );
  const { accessCatalogSha256 } = yield* accessCatalogOwnerPin(root, 'shell-super-app');
  const selective = control === 'selective' || control === 'missing-retained';
  const receiverDeployment = {
    appId: 'shell-super-app',
    buildMarker: selective ? 'new-shell-build' : accessCatalogSha256,
  } as const;
  const snapshot = yield* makePublishedApplicationCompositionSnapshotFixture({
    contractInputs,
    publishedShellRuntime: {
      document: jsonOf({
        accessCatalogSha256,
        contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
        coreCapabilities: [],
        deployment: receiverDeployment,
        schemaVersion: '2',
      }),
      receiverDeployment,
    },
    validityMs: 3_600_000,
  }).pipe(TestClock.withLive);
  const approved = path.join(root, 'approved.json');
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema))(
    snapshot,
  );
  yield* fileSystem.writeFileString(approved, encoded);
  yield* stage.admin`insert into core.application_composition_authority
    (authority_key, revision, phase, valid_until, subscriptions_json)
    values ('active', ${snapshot.composition.revision}, 'active', clock_timestamp() + interval '1 hour', '[]')
    on conflict (authority_key) do update set revision = excluded.revision, valid_until = excluded.valid_until`;
  return approved;
});

/** Starts the publish command in its own process, over this case's database and a build's artifact. */
const spawnPublishCommand = Effect.fnUntraced(function* spawnPublishCommandEffect(
  stage: Stage,
  build: readonly AccessCatalogModule[],
  args: readonly string[],
  control?: PublicationControl,
  retained?: RetainedOwners,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fileSystem.makeTempDirectoryScoped();
  yield* fileSystem.makeDirectory(path.join(root, 'topology'));
  yield* fileSystem.writeFileString(
    path.join(root, 'topology', 'authorization-catalog.json'),
    jsonOf({ declaredWorkloadKeys: [], modules: build, schemaVersion: 2 }),
  );
  yield* fileSystem.writeFileString(
    path.join(root, 'topology', 'access-catalog-retirements.json'),
    jsonOf({ retired: [], schemaVersion: 1 }),
  );
  const approved = yield* approveBuild(stage, root, build, control);
  if (retained !== undefined) {
    const archive = path.join(root, 'topology', 'authorization-catalog');
    yield* fileSystem.makeDirectory(archive);
    const inventory = jsonOf({ declaredWorkloadKeys: [], modules: retained.original, schemaVersion: 2 });
    yield* Effect.forEach(
      retained.archived,
      Effect.fnUntraced(function* shipRetainedInventory(moduleId) {
        const { accessCatalogSha256 } = yield* accessCatalogOwnerPin(root, moduleId);
        yield* fileSystem.writeFileString(path.join(archive, `${accessCatalogSha256}.json`), inventory);
      }),
      { concurrency: 1 },
    );
    yield* fileSystem.writeFileString(
      path.join(root, 'topology', 'authorization-catalog.json'),
      jsonOf({
        declaredWorkloadKeys: [],
        modules: build.filter(({ moduleId }) => !retained.modules.includes(moduleId)),
        schemaVersion: 2,
      }),
    );
  }
  if (control === 'selective' || control === 'missing-retained') {
    // The independently approved Party owner stays on its original build. The fresh inventory
    // contains Shell only, as on a selective promotion with a retained Party deployment.
    const { accessCatalogSha256 } = yield* accessCatalogOwnerPin(root, MODULE);
    if (control === 'selective') {
      const archive = path.join(root, 'topology', 'authorization-catalog');
      yield* fileSystem.makeDirectory(archive);
      yield* fileSystem.writeFileString(
        path.join(archive, `${accessCatalogSha256}.json`),
        jsonOf({ declaredWorkloadKeys: [], modules: build, schemaVersion: 2 }),
      );
    }
    yield* fileSystem.writeFileString(
      path.join(root, 'topology', 'authorization-catalog.json'),
      jsonOf({
        declaredWorkloadKeys: [],
        modules: build.filter(({ moduleId }) => moduleId !== MODULE),
        schemaVersion: 2,
      }),
    );
  }
  if (control === 'wrong-target') {
    yield* stage.admin`update core.application_composition_authority set revision = repeat('0',64) where authority_key = 'active'`;
  }
  return yield* spawner.spawn(
    ChildProcess.make(process.execPath, [PUBLISH_COMMAND, ...args, '--root', root, '--approved-snapshot', approved], {
      env: {
        DATABASE_ADMIN_URL: control === 'runtime' ? stage.runtimeUrl : stage.adminUrl,
        DATABASE_URL: stage.runtimeUrl,
      },
      extendEnv: true,
      stdin: 'ignore',
    }),
  );
});

/** The publish command as the promotion runs it, to its end. */
const outputOf = Effect.fnUntraced(function* outputOfEffect(handle: ChildProcessSpawner.ChildProcessHandle) {
  const [stdout, stderr, status] = yield* Effect.all(
    [
      Stream.mkString(handle.stdout.pipe(Stream.decodeText())),
      Stream.mkString(handle.stderr.pipe(Stream.decodeText())),
      handle.exitCode,
    ],
    { concurrency: 3 },
  );
  const result: PublishRun = { status: Number(status), stderr, stdout };
  return result;
});

const runPublishCommand = Effect.fnUntraced(function* runPublishCommandEffect(
  stage: Stage,
  build: readonly AccessCatalogModule[],
  args: readonly string[],
  control?: PublicationControl,
  retained?: RetainedOwners,
) {
  const handle = yield* spawnPublishCommand(stage, build, args, control, retained);
  return yield* outputOf(handle);
}, Effect.scoped);

/** A catalog artifact's modules, as a build of any age wrote them. */
type ArtifactModules = readonly { readonly descriptors: readonly object[]; readonly moduleId: string }[];

/** The operator's one-off step for releases published before releases carried field paths. */
const recordFieldPathsAsOperator = Effect.fnUntraced(function* recordFieldPathsAsOperatorEffect(
  stage: Stage,
  declarations: ArtifactModules,
  flags: readonly string[] = [],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const file = path.join(yield* fileSystem.makeTempDirectoryScoped(), 'authorization-catalog.json');
  yield* fileSystem.writeFileString(
    file,
    jsonOf({ declaredWorkloadKeys: [], modules: declarations, schemaVersion: 2 }),
  );
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [PUBLISH_COMMAND, '--historical-declarations', file, ...flags], {
      env: { DATABASE_ADMIN_URL: stage.adminUrl },
      stdin: 'ignore',
    }),
  );
  return yield* outputOf(handle);
}, Effect.scoped);

const publish = (
  stage: Stage,
  build: readonly AccessCatalogModule[],
  superseded: 'keep' | 'publish' | 'refuse' = 'refuse',
  more: { readonly acceptFrozen?: readonly string[]; readonly check?: boolean } = {},
) => stage.run(publishAccessCatalogRelease({ modules: build, superseded, ...more }));

const commandsOf = (stage: Stage) => stage.run(AccessChangesCommands);
const storeOf = (stage: Stage) => stage.run(AccessChangesStore);

const viewOf = (stage: Stage, tenant: Tenant) =>
  commandsOf(stage).pipe(Effect.flatMap((commands) => commands.read(tenant.scope)));

const itemOf = (view: AccessChangesView, capabilityKey: string, kind: string): AccessChangesItemView => {
  const item = view.items.find((one) => one.capabilityKey === capabilityKey && one.kind === kind);
  if (item === undefined) {
    throw new Error(
      `No ${kind} item for ${capabilityKey} among ${view.items.map((one) => one.capabilityKey).join(', ')}`,
    );
  }
  return item;
};

/** The tenant's one bootstrapped role with the cells it holds now. */
const fullAccessRole = Effect.fnUntraced(function* fullAccessRoleEffect(stage: Stage, tenant: Tenant) {
  const state = yield* (yield* storeOf(stage)).loadTenantChanges(tenant.scope);
  const [role] = state.roles;
  if (role === undefined) {
    return yield* Effect.die(new Error('The tenant has no role'));
  }
  return { ...role, revisions: state.revisions.length };
});

/** Every role of the tenant with the revision it holds now. */
const rolesOf = (stage: Stage, tenant: Tenant) =>
  storeOf(stage).pipe(
    Effect.flatMap((store) => store.loadTenantChanges(tenant.scope)),
    Effect.map(({ roles }) => roles),
  );

/** One save in the role editor: the production write, with the compile check it runs first. */
const saveInEditor = Effect.fnUntraced(function* saveInEditorEffect(
  stage: Stage,
  tenant: Tenant,
  save: {
    readonly additions: (cells: readonly Cell[]) => readonly Cell[];
    readonly releaseId: CatalogSnapshotId;
    readonly removals: (cells: readonly Cell[]) => readonly Cell[];
    readonly roleId: string;
  },
) {
  const role = (yield* rolesOf(stage, tenant)).find(({ role: held }) => held.id === save.roleId);
  const edit =
    role === undefined
      ? undefined
      : planRoleCellEdit(
          role,
          save.additions(role.revision.cells),
          save.removals(role.revision.cells),
          yield* stage.uuid,
        );
  if (edit === undefined) {
    return yield* Effect.die(new Error('The save changes nothing'));
  }
  return yield* stage.run(
    writeRoleRevision({
      catalogSnapshotId: save.releaseId,
      decidedAt: yield* DateTime.nowAsDate,
      edit: { ...edit, targetRevisionId: RoleRevisionIdSchema.make(edit.targetRevisionId) },
      scope: tenant.scope,
    }),
  );
});

/** The cells of the party read capability, which the freeze case revokes. */
const tagChangeCells = (cells: readonly Cell[]) => cells.filter(({ capabilityKey }) => capabilityKey === TAG_CHANGE);
const partyReadCells = (cells: readonly Cell[]) => cells.filter(({ capabilityKey }) => capabilityKey === PARTY_READ);

/** What the gate answers one person for one capability, with the reasons it gives. */
const answerFor = (stage: Stage, tenant: Tenant, principalId: string, key: keyof typeof releaseCarriers) =>
  stage
    .decide({ carrier: releaseCarriers[key], principalId, tenantId: tenant.tenantId })
    .pipe(Effect.map(({ outcome, reasons }) => `${outcome} ${reasons.map(({ code }) => code).join(',')}`));

const held = (cells: readonly Cell[]) => cells.map((cell) => `${cell.capabilityKey} ${cell.mode}`).toSorted();

/** The gate's outcome for one person on a declaration of a later build. */
const outcomeOf = (stage: Stage, tenant: Tenant, value: Declared, principalId: string) =>
  stage
    .decide({ carrier: releaseCarrierOf(value), principalId, tenantId: tenant.tenantId })
    .pipe(Effect.map(({ outcome }) => outcome));

/** The cells one capability holds, repeated on another capability. */
const cellsRetargeted = (cells: readonly Cell[], from: string, to: string): readonly Cell[] =>
  cells.flatMap((cell) =>
    cell.capabilityKey === from ? [{ ...cell, capabilityKey: CapabilityKeySchema.make(to) }] : [],
  );

/** A person's own edit of the role, through the role editor's write path. */
const editRole = Effect.fnUntraced(function* editRoleEffect(
  stage: Stage,
  tenant: Tenant,
  removed: (cell: Cell) => boolean,
) {
  const store = yield* storeOf(stage);
  const role = yield* fullAccessRole(stage, tenant);
  const release = yield* store.loadPublishedCatalog();
  const edit = planRoleCellEdit(
    role,
    [],
    role.revision.cells.filter(removed),
    RoleRevisionIdSchema.make(yield* stage.uuid),
  );
  if (edit === undefined) {
    return yield* Effect.die(new Error('The edit changes nothing'));
  }
  yield* store.recordRoleRevision({
    catalogSnapshotId: Option.getOrThrow(release).id,
    decidedAt: yield* DateTime.nowAsDate,
    edit: { ...edit, targetRevisionId: RoleRevisionIdSchema.make(edit.targetRevisionId) },
    scope: tenant.scope,
  });
  return yield* stage.project(tenant.scope);
});

/** The keys the people store declares for one release, with what a named role carried over. */
const releaseKeys = (stage: Stage, tenant: Tenant, role: { readonly catalogSnapshotId: string }, roleId?: string) =>
  stage.run(AccessPeopleStore).pipe(
    Effect.flatMap((people) =>
      people.loadCatalogSnapshot(tenant.scope, CatalogSnapshotIdSchema.make(role.catalogSnapshotId), roleId),
    ),
    Effect.map(Option.match({ onNone: () => [], onSome: (found) => found.entries.map(({ key }) => key) })),
    Effect.orDie,
  );

/** Preview, then decide with the token and the effect the person was shown. */
const adopt = Effect.fnUntraced(function* adoptEffect(
  stage: Stage,
  tenant: Tenant,
  item: AccessChangesItemView,
  idempotencyKey: string,
) {
  const commands = yield* commandsOf(stage);
  const preview = yield* commands.preview(tenant.scope, { itemIds: [item.id], mode: 'adopt' });
  const input = {
    catalogSnapshotId: (yield* viewOf(stage, tenant)).release?.catalogSnapshotId ?? '',
    idempotencyKey,
    itemIds: [item.id],
    previewToken: preview.token,
  };
  return yield* commands.adopt(
    tenant.scope,
    item.namedEffect === undefined ? input : { ...input, namedEffect: item.namedEffect },
  );
});

/** The first publication as the operator's stage bootstrap runs it, bound to the revision it approved. */
const firstReleaseAsOperator = Effect.fnUntraced(function* firstReleaseAsOperatorEffect(
  stage: Stage,
  approvedRevision: string,
) {
  const client = yield* makeTestPgClient(stage.adminUrl, { maxConnections: 2 });
  const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
  // The administrative login is the one that may lock the authority row.
  const store = AccessChangesStoreLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(CoreDatabase, { executor }),
        Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
        NodeServices.layer,
      ),
    ),
  );
  const services = yield* Layer.build(makeAccessCatalogSnapshotWriterLive(approvedRevision).pipe(Layer.provide(store)));
  const writer = Context.get(services, AccessCatalogSnapshotWriter);
  return yield* writer.ensureInitialRelease({ modules: FIRST_BUILD });
}, Effect.scoped);

/** The module state Action's own write, over the runtime role's connection and the Tenant's scope. */
const activateModule = Effect.fnUntraced(
  function* activateModuleEffect(stage: Stage, tenant: Tenant, moduleKey: string) {
    const client = yield* makeTestPgClient(stage.runtimeUrl, { maxConnections: 1 });
    const executor = yield* makeTestDatabaseFromClient(client, coreRelations);
    const actionInvocationId = yield* stage.uuid;
    yield* executor.transaction(
      Effect.fnUntraced(function* activate(transaction) {
        const scoped = yield* installOperationalScope(transaction, tenant.scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
        yield* transaction.insert(actionInvocations).values({
          actionInvocationId,
          actionKey: 'core.modules.change-tenant-module-state',
          principalId: tenant.owner,
          requestHash: `activate-${moduleKey}`,
          status: 'received',
          tenantId: tenant.tenantId,
        });
        yield* persistTenantModuleStateChange(scoped, {
          actionInvocationId,
          actor: tenant.scope,
          authMethod: 'session',
          catalog: makeInstalledCatalogFixture(
            makeModuleContractFixture({
              appId: moduleKey.replaceAll('.', '-'),
              moduleId: moduleKey,
              supportedStates: ['inactive', 'active'],
            }),
          ),
          // The audit record names a composition revision; this fixture write runs against none in particular.
          compositionRevision: 'a'.repeat(64),
          moduleKey,
          newState: 'active',
          principalId: tenant.owner,
          tenantId: tenant.tenantId,
        });
      }),
    );
  },
  Effect.scoped,
  Effect.orDie,
);

const undo = Effect.fnUntraced(function* undoEffect(
  stage: Stage,
  tenant: Tenant,
  item: AccessChangesItemView,
  idempotencyKey: string,
) {
  const commands = yield* commandsOf(stage);
  const preview = yield* commands.preview(tenant.scope, { itemIds: [item.id], mode: 'undo' });
  return yield* commands.undo(tenant.scope, {
    catalogSnapshotId: (yield* viewOf(stage, tenant)).release?.catalogSnapshotId ?? '',
    idempotencyKey,
    itemIds: [item.id],
    previewToken: preview.token,
  });
});

/** The publisher's backend waiting for the lock a test holds, once the run has reached that insert. */
const heldPublisher = `select pid from pg_stat_activity where datname = current_database() and wait_event = 'advisory'`;

/** Runs the publish command and kills its process while it records the items of `tenantId`. */
const killPublisherAtTenant = Effect.fnUntraced(function* killPublisherAtTenantEffect(
  stage: Stage,
  build: readonly AccessCatalogModule[],
  tenantId: string,
) {
  yield* stage.admin.unsafe(
    `create function public.hold_item() returns trigger language plpgsql as
       $$ begin if new.tenant_id = '${tenantId}' then perform pg_advisory_xact_lock(4217); end if; return new; end $$`,
  );
  yield* stage.admin.unsafe(
    'create trigger hold_item before insert on core.access_change_items for each row execute function public.hold_item()',
  );
  const holder = yield* makeTestPgSession(stage.adminUrl);
  yield* holder.unsafe('select pg_advisory_lock(4217)');
  const handle = yield* spawnPublishCommand(stage, build, ['--application-live']);
  yield* Effect.sleep('100 millis').pipe(
    Effect.andThen(() => stage.admin.unsafe(heldPublisher)),
    Effect.repeat({ until: (rows) => rows.length > 0 }),
    TestClock.withLive,
  );
  yield* handle.kill({ killSignal: 'SIGKILL' });
  // The orphaned backend is ended before the lock is released, as a lost client's would be.
  yield* stage.admin.unsafe(`select pg_terminate_backend(held.pid) from (${heldPublisher}) held`);
}, Effect.scoped);

const verifyBootstrapOrder = (firstModule: string, secondModule: string) =>
  withStage((stage) =>
    Effect.gen(function* verifyGlobalRelease() {
      const approved = composition([shellRead, partyRead, ruleRead]);
      const first = yield* bootstrapTenant(stage, approved, {
        moduleKey: firstModule,
        offset: 0,
        tenantId: stage.tenantId,
      });
      const store = yield* storeOf(stage);
      const initial = Option.getOrThrow(yield* store.loadPublishedCatalog());
      expect(initial.entries.map(({ key }) => key).toSorted()).toEqual([RULE_READ, SHELL_READ, PARTY_READ]);
      const second = yield* bootstrapTenant(stage, approved, { moduleKey: secondModule, offset: 100 });
      expect((yield* store.loadReleaseHistory()).map(({ id }) => id)).toEqual([initial.id]);
      expect((yield* fullAccessRole(stage, first)).revision.catalogSnapshotId).toBe(initial.id);
      expect((yield* fullAccessRole(stage, second)).revision.catalogSnapshotId).toBe(initial.id);
      const installed = firstModule === MODULE ? first : second;
      const absent = firstModule === MODULE ? second : first;
      expect(yield* gateOutcome(stage, installed, PARTY_READ)).toBe('ALLOWED');
      expect(yield* gateOutcome(stage, absent, PARTY_READ)).toBe('DENIED');
    }),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))('a later release on existing tenants', (suite) => {
  suite.effect(
    'pins the full release when the Party tenant bootstraps first',
    () => verifyBootstrapOrder(MODULE, ASSORTMENT),
    { timeout: 120_000 },
  );
  suite.effect(
    'pins the full release when the Assortment tenant bootstraps first',
    () => verifyBootstrapOrder(ASSORTMENT, MODULE),
    { timeout: 120_000 },
  );

  suite.effect(
    'concurrent first tenants with disjoint installations pin one complete release',
    () =>
      withStage((stage) =>
        Effect.gen(function* concurrentBootstrap() {
          const approved = composition([shellRead, partyRead, ruleRead]);
          const [party, other] = yield* Effect.all(
            [
              bootstrapTenant(stage, approved, { offset: 0, tenantId: stage.tenantId }),
              bootstrapTenant(stage, approved, { moduleKey: ASSORTMENT, offset: 100 }),
            ],
            { concurrency: 2 },
          );
          const store = yield* storeOf(stage);
          const initial = Option.getOrThrow(yield* store.loadPublishedCatalog());
          expect((yield* store.loadReleaseHistory()).map(({ id }) => id)).toEqual([initial.id]);
          expect(initial.entries.map(({ key }) => key).toSorted()).toEqual([RULE_READ, SHELL_READ, PARTY_READ]);
          expect((yield* fullAccessRole(stage, party)).revision.catalogSnapshotId).toBe(initial.id);
          expect((yield* fullAccessRole(stage, other)).revision.catalogSnapshotId).toBe(initial.id);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'reports an installation committed after handoff planning and repairs just the missing item',
    () =>
      withStage((stage) =>
        Effect.gen(function* installDuringPublication() {
          const approved = composition([shellRead, partyRead, ruleRead]);
          const tenant = yield* bootstrapTenant(stage, approved, { offset: 0, tenantId: stage.tenantId });
          const next = composition([shellRead, partyRead, ruleRead, noteAdd, ruleNote]);
          const publication = yield* stage.run(AccessReleasePublicationStore);
          const report = yield* stage.run(
            publishAccessCatalogRelease({ modules: next }).pipe(
              Effect.provideService(AccessReleasePublicationStore, {
                ...publication,
                recordItems: (tenantId, items) =>
                  publication.recordItems(tenantId, items).pipe(
                    Effect.tap(
                      stage.admin`insert into core.tenant_module_states
                (tenant_module_state_id, tenant_id, module_key, state)
                values (gen_random_uuid(), ${tenantId}, ${ASSORTMENT}, 'active')`.pipe(Effect.orDie),
                    ),
                  ),
              }),
            ),
          );
          expect(report.incompleteTenants).toEqual([tenant.tenantId]);
          const repaired = yield* publish(stage, next);
          expect(repaired.incompleteTenants).toEqual([]);
          expect(repaired.recordedItems).toBe(1);
          expect((yield* viewOf(stage, tenant)).items.map(({ capabilityKey }) => capabilityKey).toSorted()).toEqual(
            [NOTE_ADD, RULE_NOTE].toSorted(),
          );
          expect((yield* publish(stage, next)).recordedItems).toBe(0);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'offers what releases changed as soon as the Tenant activates the module, without another publication',
    () =>
      withStage((stage) =>
        Effect.gen(function* activationAfterPublication() {
          const approved = composition([shellRead, partyRead, ruleRead]);
          const tenant = yield* bootstrapTenant(stage, approved, { offset: 0, tenantId: stage.tenantId });
          const next = composition([shellRead, partyRead, ruleRead, ruleNote]);
          expect((yield* publish(stage, next)).recordedItems).toBe(0);
          expect((yield* viewOf(stage, tenant)).items).toEqual([]);

          yield* activateModule(stage, tenant, ASSORTMENT);

          const view = yield* viewOf(stage, tenant);
          expect(view.items.map(({ capabilityKey, status }) => `${capabilityKey} ${status}`)).toEqual([
            `${RULE_NOTE} pending`,
          ]);
          expect((yield* publish(stage, next)).recordedItems).toBe(0);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'offers existing tenants the Core Media capabilities of a later release: the release step gives them to unchanged Full access, and a role a person changed gets them only by adopting (#1553, #2249)',
    () =>
      withStage((stage) =>
        Effect.gen(function* existingTenantsFollowOrAdopt() {
          // Two tenants that existed before Core Media; the deployed build then declares it and derives its rows.
          const following = yield* bootstrapTenant(stage, modules, { offset: 0, tenantId: stage.tenantId });
          const changed = yield* bootstrapTenant(stage, modules, { offset: 100 });
          yield* bootstrapTenant(stage, releaseWithMedia, { offset: 0, tenantId: following.tenantId });
          yield* bootstrapTenant(stage, releaseWithMedia, { offset: 100, tenantId: changed.tenantId });
          // A person changes the second tenant's "Plný přístup": it still holds every capability of its release, but
          // it is an ordinary Role now, which only an Adoption gives anything new (ADR-0030, #2249).
          yield* editRole(stage, changed, (cell) => cell.capabilityKey === ACTION && cell.mode === 'propose');
          const changedRoleId = (yield* fullAccessRole(stage, changed)).role.id;
          const outcomes = Effect.fnUntraced(function* mediaOutcomes(tenant: Tenant, principalId: string) {
            const results = [];
            for (const input of decisionInputs) {
              const { outcome } = yield* stage.decide({ ...input, principalId, tenantId: tenant.tenantId });
              results.push(outcome);
            }
            return results;
          });
          const denied = decisionInputs.map(() => 'DENIED');
          const allowed = decisionInputs.map(() => 'ALLOWED');

          // The promotion step publishes the successor release and records each tenant's pending items.
          const published = yield* stage.run(publishAccessCatalogRelease({ modules: releaseWithMedia }));
          expect(published.outcome).toBe('published');
          expect(published.recordedItems).toBe(2 * (decisionInputs.length + 2));
          // Publication grants nothing.
          expect(yield* outcomes(following, following.owner)).toEqual(denied);
          expect(yield* outcomes(changed, changed.owner)).toEqual(denied);
          const again = yield* stage.run(publishAccessCatalogRelease({ modules: releaseWithMedia }));
          expect([again.outcome, again.recordedItems]).toEqual(['unchanged', 0]);
          const offered = yield* viewOf(stage, following);
          expect(offered.items.map(({ kind, status }) => `${kind} ${status}`)).toEqual(
            offered.items.map(() => 'new pending'),
          );
          // Novinky never offers the unchanged Full access role for Adoption: the release step follows it.
          expect(offered.items.map(({ suggestedRoleIds }) => suggestedRoleIds)).toEqual(offered.items.map(() => []));
          const fullId = (yield* fullAccessRole(stage, following)).role.id;
          // Before the release step: nothing claimed as applied, every reached item pending for Full access, no batch.
          expect(offered.items.flatMap(({ automaticRoleIds }) => automaticRoleIds)).toEqual([]);
          const reached = offered.items.filter(({ automaticPendingRoleIds }) =>
            automaticPendingRoleIds.includes(fullId),
          );
          expect(reached.length).toBeGreaterThan(0);
          expect(offered.items.map(({ batchEligible }) => batchEligible)).toEqual(offered.items.map(() => false));

          // The release step follows the unchanged role, and only it, with no Adoption.
          const { report } = yield* stage.run(
            followReleaseFullAccess(Option.getOrThrow(Option.fromUndefinedOr(published.catalogSnapshotId)), [
              following.tenantId,
              changed.tenantId,
            ]),
          );
          expect(report).toEqual([
            { followed: 1, retired: 0, tenantId: following.tenantId },
            { followed: 0, retired: 0, tenantId: changed.tenantId },
          ]);
          expect(yield* outcomes(following, following.owner)).toEqual(allowed);
          const followed = yield* viewOf(stage, following);
          expect(followed.items.flatMap(({ automaticPendingRoleIds }) => automaticPendingRoleIds)).toEqual([]);
          expect(
            followed.items.filter(({ automaticRoleIds }) => automaticRoleIds.includes(fullId)).map(({ id }) => id),
          ).toEqual(reached.map(({ id }) => id));
          expect(followed.decisions).toEqual([]);
          expect(followed.items.map(({ status }) => status)).toEqual(followed.items.map(() => 'pending'));
          expect(yield* outcomes(changed, changed.owner)).toEqual(denied);

          // The changed role is offered every item and gets the capabilities only by adopting them.
          const view = yield* viewOf(stage, changed);
          expect(
            view.items.flatMap(({ automaticPendingRoleIds, automaticRoleIds }) => [
              ...automaticPendingRoleIds,
              ...automaticRoleIds,
            ]),
          ).toEqual([]);
          expect(view.items.map(({ kind, status }) => `${kind} ${status}`)).toEqual(
            view.items.map(() => 'new pending'),
          );
          expect(view.items.map(({ suggestedRoleIds }) => suggestedRoleIds)).toEqual(
            view.items.map(() => [changedRoleId]),
          );
          const commands = yield* commandsOf(stage);
          const itemIds = view.items.map(({ id }) => id);
          const preview = yield* commands.preview(changed.scope, { itemIds, mode: 'adopt' });
          yield* commands.adopt(changed.scope, {
            catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
            idempotencyKey: 'core-media-batch',
            itemIds,
            previewToken: preview.token,
          });
          expect(yield* outcomes(changed, changed.owner)).toEqual(allowed);

          // A person without a role still holds nothing, in either tenant.
          expect(yield* outcomes(following, unassigned)).toEqual(denied);
          expect(yield* outcomes(changed, uid(104))).toEqual(denied);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'keeps every decision and Role pin when a later release reaches a Tenant with Roles on different releases',
    () =>
      withStage((stage) =>
        Effect.gen(function* differentPins() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged Full access role follows releases and is never
          // adopted into; a person's change makes it an ordinary Role that adopts.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          const notePin = declared('party.registry.note.pin');
          const second = composition([shellRead, partyRead, partyChange, tagChange, noteAdd, partyExport, notePin]);
          yield* publish(stage, second);
          const offered = yield* viewOf(stage, tenant);
          const releaseTwo = offered.release?.catalogSnapshotId ?? '';
          yield* adopt(stage, tenant, itemOf(offered, NOTE_ADD, 'new'), 'adopt-note');
          const commands = yield* commandsOf(stage);
          yield* commands.decline(tenant.scope, {
            catalogSnapshotId: releaseTwo,
            idempotencyKey: 'decline-export',
            itemIds: [itemOf(offered, PARTY_EXPORT, 'new').id],
          });
          const pinned = itemOf(offered, 'party.registry.note.pin', 'new');
          yield* adopt(stage, tenant, pinned, 'adopt-pin');
          yield* undo(stage, tenant, pinned, 'undo-pin');
          const full = yield* fullAccessRole(stage, tenant);

          // A second Role saved against the second release, beside one whose history starts on the first.
          const store = yield* storeOf(stage);
          const roleId = RoleIdSchema.make(yield* stage.uuid);
          const createdAt = yield* DateTime.nowAsDate;
          yield* store.recordRole({
            revision: {
              catalogSnapshotId: CatalogSnapshotIdSchema.make(releaseTwo),
              cells: full.revision.cells.filter(({ capabilityKey }) => capabilityKey === PARTY_READ),
              createdAt,
              createdBy: PrincipalIdSchema.make(tenant.owner),
              id: RoleRevisionIdSchema.make(yield* stage.uuid),
              provenance: 'manual',
              revision: 1,
              roleId,
              tenantId: TenantIdSchema.make(tenant.tenantId),
            },
            role: {
              createdAt,
              createdBy: PrincipalIdSchema.make(tenant.owner),
              id: roleId,
              name: 'Readers',
              tenantId: TenantIdSchema.make(tenant.tenantId),
            },
            scope: tenant.scope,
          });
          const before = yield* store.loadTenantChanges(tenant.scope);

          const noteStar = declared('party.registry.note.star');
          const third = composition([
            shellRead,
            partyRead,
            partyChange,
            tagChange,
            noteAdd,
            partyExport,
            notePin,
            noteStar,
          ]);
          const published = yield* publish(stage, third);
          expect([published.recordedItems, published.incompleteTenants]).toEqual([1, []]);
          const view = yield* viewOf(stage, tenant);
          expect(
            view.items
              .map(
                ({ capabilityKey, catalogSnapshotId, status }) =>
                  `${capabilityKey} ${status} ${catalogSnapshotId === releaseTwo ? 'R2' : 'R3'}`,
              )
              .toSorted(),
          ).toEqual(
            [
              `${NOTE_ADD} adopted R2`,
              `${PARTY_EXPORT} declined R2`,
              'party.registry.note.pin undone R2',
              'party.registry.note.star pending R3',
            ].toSorted(),
          );
          const after = yield* store.loadTenantChanges(tenant.scope);
          expect(after.revisions).toEqual(before.revisions);
          expect(after.decisions).toEqual(before.decisions);
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('ALLOWED');
          expect(yield* gateOutcome(stage, tenant, PARTY_EXPORT)).toBe('DENIED');
          expect((yield* publish(stage, third)).recordedItems).toBe(0);

          // Decline closes the offer, not the Role editor: a later explicit grant goes the normal way.
          yield* saveInEditor(stage, tenant, {
            additions: (cells) => cellsRetargeted(cells, PARTY_READ, PARTY_EXPORT),
            releaseId: CatalogSnapshotIdSchema.make(view.release?.catalogSnapshotId ?? ''),
            removals: () => [],
            roleId: full.role.id,
          });
          yield* stage.project(tenant.scope);
          expect(yield* gateOutcome(stage, tenant, PARTY_EXPORT)).toBe('ALLOWED');
          expect(itemOf(yield* viewOf(stage, tenant), PARTY_EXPORT, 'new').status).toBe('declined');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'keeps a revocation made after a release when the earlier build is rolled back onto it',
    () =>
      withStage((stage) =>
        Effect.gen(function* rollbackAfterRevocation() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged Full access role follows releases and is never
          // adopted into; a person's change makes it an ordinary Role that adopts.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          const second = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          yield* publish(stage, second);
          yield* adopt(stage, tenant, itemOf(yield* viewOf(stage, tenant), NOTE_ADD, 'new'), 'adopt-note');
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('ALLOWED');
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === NOTE_ADD);
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('DENIED');
          const store = yield* storeOf(stage);
          const before = yield* store.loadTenantChanges(tenant.scope);

          // The rollback publishes nothing, and the earlier build's own bootstrap runs again over the Tenant.
          const kept = yield* publish(stage, FIRST_BUILD, 'keep');
          expect([kept.outcome, kept.recordedItems, kept.unpublished]).toEqual(['kept_current', 0, []]);
          yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });

          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('DENIED');
          expect(yield* gateOutcome(stage, tenant, PARTY_READ)).toBe('ALLOWED');
          const after = yield* store.loadTenantChanges(tenant.scope);
          expect([after.revisions, after.decisions]).toEqual([before.revisions, before.decisions]);
          expect(yield* store.loadReleaseHistory()).toHaveLength(2);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'publishes a first release only for the Composition revision that is active',
    () =>
      withStage((stage) =>
        Effect.gen(function* boundFirstPublication() {
          const revision = 'a'.repeat(64);
          yield* stage.admin`insert into core.application_composition_authority
            (authority_key, revision, phase, valid_until, subscriptions_json)
            values ('active', ${revision}, 'active', clock_timestamp() + interval '1 hour', '[]')`.pipe(Effect.orDie);

          const refused = yield* Effect.flip(firstReleaseAsOperator(stage, 'b'.repeat(64)));
          expect(refused).toMatchObject({ code: 'access_catalog_release_store_refused' });
          const store = yield* storeOf(stage);
          expect(yield* store.loadReleaseHistory()).toEqual([]);
          expect((yield* firstReleaseAsOperator(stage, revision)).entries.length).toBeGreaterThan(0);
          expect(yield* store.loadReleaseHistory()).toHaveLength(1);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'informs each tenant of its own changes and never gives back what people changed or revoked',
    () =>
      withStage((stage) =>
        Effect.gen(function* customizedTenant() {
          const customized = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const other = yield* bootstrapTenant(stage, composition([shellRead, ruleRead]), {
            moduleKey: ASSORTMENT,
            offset: 100,
          });
          // A person narrows the role before the release: proposing the sensitive action is taken out.
          yield* editRole(stage, customized, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          const beforeRelease = held((yield* fullAccessRole(stage, customized)).revision.cells);

          // The next build: the action gains a mode at the same risk, the read becomes sensitive.
          const nextBuild = composition([
            shellRead,
            declared(PARTY_READ, { kind: 'read', risk: 'sensitive' }),
            declared(PARTY_CHANGE, { modes: ['run', 'propose', 'approve'], risk: 'sensitive' }),
            tagChange,
            noteAdd,
            partyExport,
            ruleRead,
            ruleNote,
          ]);
          const published = yield* publish(stage, nextBuild);
          expect(published.outcome).toBe('published');

          const view = yield* viewOf(stage, customized);
          expect(
            view.items.map(({ capabilityKey, kind, status }) => `${capabilityKey} ${kind} ${status}`).toSorted(),
          ).toEqual(
            [
              `${PARTY_CHANGE} declaration_changed pending`,
              `${NOTE_ADD} new pending`,
              `${PARTY_EXPORT} new pending`,
              `${PARTY_READ} risk_changed pending`,
            ].toSorted(),
          );
          // The same-key change is shown with both declarations, at an unchanged risk.
          const changed = itemOf(view, PARTY_CHANGE, 'declaration_changed');
          expect(changed.declaration.before?.modes).toEqual(['run', 'propose']);
          expect(changed.declaration.after?.modes).toEqual(['run', 'propose', 'approve']);
          expect([changed.batchEligible, changed.requiresIndividualDecision]).toEqual([false, true]);
          // The named choice renews exactly the retained run cell under the new declaration.
          expect(changed.addedCells.map(({ cell }) => cell.mode)).toEqual(['run']);
          expect(changed.removedCells).toEqual(changed.addedCells);
          // A tenant gets only the modules it installed: the first release never carried the other module.
          expect((yield* viewOf(stage, other)).items.map(({ capabilityKey }) => capabilityKey).toSorted()).toEqual([
            RULE_NOTE,
            RULE_READ,
          ]);

          // Publication grants nothing, and running the promotion step again records nothing.
          expect(held((yield* fullAccessRole(stage, customized)).revision.cells)).toEqual(beforeRelease);
          expect(yield* gateOutcome(stage, customized, NOTE_ADD)).toBe('DENIED');
          const rerun = yield* publish(stage, nextBuild);
          expect([rerun.outcome, rerun.recordedItems]).toEqual(['unchanged', 0]);
          expect(rerun.catalogSnapshotId).toBe(published.catalogSnapshotId);

          // A tenant created after the release starts on it and is told nothing.
          const fresh = yield* bootstrapTenant(stage, nextBuild, { offset: 200 });
          expect((yield* publish(stage, nextBuild)).recordedItems).toBe(0);
          expect((yield* viewOf(stage, fresh)).items).toEqual([]);
          expect(yield* gateOutcome(stage, fresh, NOTE_ADD)).toBe('ALLOWED');

          // Another tenant cannot decide this tenant's item.
          const noteItem = itemOf(view, NOTE_ADD, 'new');
          const commands = yield* commandsOf(stage);
          const foreign = yield* Effect.flip(commands.preview(other.scope, { itemIds: [noteItem.id], mode: 'adopt' }));
          expect(foreign.code).toBe('access_changes_item_unavailable');

          // A revocation after the preview makes it stale.
          const stale = yield* commands.preview(customized.scope, { itemIds: [noteItem.id], mode: 'adopt' });
          yield* editRole(stage, customized, (cell) => cell.capabilityKey === PARTY_READ);
          const refused = yield* Effect.flip(
            commands.adopt(customized.scope, {
              catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
              idempotencyKey: 'stale',
              itemIds: [noteItem.id],
              previewToken: stale.token,
            }),
          );
          expect(refused.code).toBe('access_changes_preview_stale');
          expect(yield* gateOutcome(stage, customized, NOTE_ADD)).toBe('DENIED');

          // Adopting the new capability grants exactly it; the custom edit and the revocation stand.
          const reviewed = yield* commands.preview(customized.scope, { itemIds: [noteItem.id], mode: 'adopt' });
          const adopted = yield* adopt(stage, customized, noteItem, 'adopt-note');
          expect(yield* gateOutcome(stage, customized, NOTE_ADD)).toBe('ALLOWED');
          expect(yield* gateOutcome(stage, customized, PARTY_READ)).toBe('DENIED');
          const afterAdoption = yield* fullAccessRole(stage, customized);
          expect(held(afterAdoption.revision.cells)).toEqual(
            [...beforeRelease.filter((cell) => !cell.startsWith(PARTY_READ)), `${NOTE_ADD} run`].toSorted(),
          );
          // The same request again resumes the recorded decision instead of taking a second one.
          const retried = yield* commands.adopt(customized.scope, {
            catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
            idempotencyKey: 'adopt-note',
            itemIds: [noteItem.id],
            namedEffect: noteItem.namedEffect ?? '',
            previewToken: reviewed.token,
          });
          expect(retried.decisionIds).toEqual(adopted.decisionIds);
          expect((yield* fullAccessRole(stage, customized)).revisions).toBe(afterAdoption.revisions);

          // Accepting a new declaration renews the held meaning. The revoked Role cell stays absent.
          yield* adopt(stage, customized, itemOf(view, PARTY_CHANGE, 'declaration_changed'), 'adopt-declaration');
          yield* adopt(stage, customized, itemOf(view, PARTY_READ, 'risk_changed'), 'adopt-risk');
          const acknowledged = yield* fullAccessRole(stage, customized);
          expect(held(acknowledged.revision.cells)).toEqual(held(afterAdoption.revision.cells));
          expect(acknowledged.revisions).toBe(afterAdoption.revisions + 1);
          expect(yield* gateOutcome(stage, customized, PARTY_READ)).toBe('DENIED');

          // Declining changes no role.
          const exportItem = itemOf(view, PARTY_EXPORT, 'new');
          yield* commands.decline(customized.scope, {
            catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
            idempotencyKey: 'decline-export',
            itemIds: [exportItem.id],
          });
          expect(yield* gateOutcome(stage, customized, PARTY_EXPORT)).toBe('DENIED');

          // A later revocation of something else, then the undo: only the adopted cells leave.
          yield* editRole(stage, customized, (cell) => cell.capabilityKey === TAG_CHANGE && cell.mode === 'run');
          const beforeUndo = held((yield* fullAccessRole(stage, customized)).revision.cells);
          yield* undo(stage, customized, noteItem, 'undo-note');
          expect(yield* gateOutcome(stage, customized, NOTE_ADD)).toBe('DENIED');
          expect(yield* gateOutcome(stage, customized, PARTY_READ)).toBe('DENIED');
          expect(held((yield* fullAccessRole(stage, customized)).revision.cells)).toEqual(
            beforeUndo.filter((cell) => !cell.startsWith(NOTE_ADD)),
          );
          yield* undo(stage, customized, itemOf(view, PARTY_CHANGE, 'declaration_changed'), 'undo-declaration');
          expect(yield* gateOutcome(stage, customized, PARTY_CHANGE)).toBe('ALLOWED');
          expect((yield* viewOf(stage, customized)).items.map(({ status }) => status).toSorted()).toEqual([
            'adopted',
            'declined',
            'undone',
            'undone',
          ]);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'keeps a role usable when it carries cells a later release retired or narrowed',
    () =>
      withStage((stage) =>
        Effect.gen(function* retiredAndNarrowed() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged Full access role follows releases and is never
          // adopted into; a person's change makes it an ordinary Role that adopts.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          // The next build retires the read, drops a mode of one action and adds another.
          const nextBuild = composition([shellRead, partyChange, declared(TAG_CHANGE), noteAdd]);
          expect((yield* publish(stage, nextBuild)).outcome).toBe('published');
          const view = yield* viewOf(stage, tenant);

          // Adopting only the new capability pins the role to the new release while it still holds both.
          yield* adopt(stage, tenant, itemOf(view, NOTE_ADD, 'new'), 'adopt-note');
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('ALLOWED');
          expect(yield* gateOutcome(stage, tenant, TAG_CHANGE)).toBe('ALLOWED');
          const role = yield* fullAccessRole(stage, tenant);
          expect(held(role.revision.cells)).toEqual(
            expect.arrayContaining([`${PARTY_READ} run`, `${TAG_CHANGE} propose`]),
          );
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);

          // The role stays assignable: its carried keys remain declared for it, and for it only.
          expect(yield* releaseKeys(stage, tenant, role.revision, role.role.id)).toContain(PARTY_READ);
          expect(yield* releaseKeys(stage, tenant, role.revision)).not.toContain(PARTY_READ);

          // The retirement is its own decision, and undoing it restores nothing the release dropped.
          const removal = itemOf(view, PARTY_READ, 'removed');
          yield* adopt(stage, tenant, removal, 'adopt-removal');
          expect(held((yield* fullAccessRole(stage, tenant)).revision.cells)).not.toContain(`${PARTY_READ} run`);
          const commands = yield* commandsOf(stage);
          const preview = yield* commands.preview(tenant.scope, { itemIds: [removal.id], mode: 'undo' });
          expect(preview.addedCells).toEqual([]);
          expect(preview.skipped.map(({ reason }) => reason)).toEqual(['capability_not_published']);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'rejects a corrupt published identity even on an unchanged check or retry',
    () =>
      withStage((stage) =>
        Effect.gen(function* inconsistentCatalogIdentity() {
          yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const [first] = yield* (yield* storeOf(stage)).loadReleaseHistory();
          if (first === undefined) {
            throw new Error('Expected the initial release');
          }
          const corrupt = yield* stage.uuid;
          yield* stage.admin`insert into core.access_catalog_snapshots (catalog_snapshot_id,digest,published_at)
            values (${corrupt},repeat('f',64),now()+interval '1 day')`;
          yield* stage.admin`insert into core.access_catalog_entries (catalog_snapshot_id,capability_key,entry_json)
            select ${corrupt},capability_key,entry_json from core.access_catalog_entries
            where catalog_snapshot_id = ${first.id}`;
          for (const check of [true, false]) {
            const failure = yield* Effect.flip(publish(stage, FIRST_BUILD, 'refuse', { check }));
            expect(failure.code).toBe('access_catalog_release_snapshot_refused');
          }
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'refuses a new tenant on a stored head that lost an entry and resumes once the entry is restored',
    () =>
      withStage((stage) =>
        Effect.gen(function* incompleteStoredHead() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const store = yield* storeOf(stage);
          const first = Option.getOrThrow(yield* store.loadPublishedCatalog());
          const next = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          const successor = yield* Effect.fromResult(
            buildAccessCatalogRelease({
              modules: next,
              publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe(first.publishedAt.getTime() + 1)),
            }),
          ).pipe(Effect.orDie);
          // The header keeps the identity of the whole release while one row that no other entry names is gone.
          yield* stage.run(
            store.publishSuccessor({
              expectedCurrentId: first.id,
              snapshot: { ...successor, entries: successor.entries.filter(({ key }) => key !== NOTE_ADD) },
            }),
          );

          const lateTenantId = yield* stage.uuid;
          const input = {
            attachedLogins: [],
            retiredPrincipals: [],
            retiredTenants: [],
            tenants: [tenantBootstrap(lateTenantId, MODULE, 100)],
          };
          const refused = yield* Effect.flip(stage.reconcile(input, next));
          expect(refused.reason).toContain('access_bootstrap_catalog_refused');
          expect(refused.reason).toContain(`stored catalog release ${successor.id} does not match`);
          expect(
            yield* stage.admin.unsafe(
              `select role_id from core.access_role_revisions where tenant_id = '${lateTenantId}'`,
            ),
          ).toEqual([]);
          // The earlier tenant keeps its pin and its access, and the stored head is neither replaced nor removed.
          expect((yield* fullAccessRole(stage, tenant)).revision.catalogSnapshotId).toBe(first.id);
          expect(yield* gateOutcome(stage, tenant, PARTY_READ)).toBe('ALLOWED');
          expect((yield* store.loadReleaseHistory()).map(({ id }) => id)).toEqual([first.id, successor.id]);

          const missing = Option.getOrThrow(
            Option.fromUndefinedOr(successor.entries.find(({ key }) => key === NOTE_ADD)),
          );
          yield* stage.admin`insert into core.access_catalog_entries (catalog_snapshot_id,capability_key,entry_json)
            values (${successor.id},${NOTE_ADD},${jsonOf(missing)}::jsonb)`;
          const late = yield* bootstrapTenant(stage, next, { offset: 100, tenantId: lateTenantId });
          expect((yield* fullAccessRole(stage, late)).revision.catalogSnapshotId).toBe(successor.id);
          expect(yield* gateOutcome(stage, late, NOTE_ADD)).toBe('ALLOWED');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'pins a new tenant to a valid head stored before the catalog facts were recorded',
    () =>
      withStage((stage) =>
        Effect.gen(function* olderStoredHead() {
          const build = withSalaryGroup(FIRST_BUILD, ['salary']).map((module) => ({
            ...module,
            searchAliasesRecorded: true as const,
          }));
          const current = yield* Effect.fromResult(
            buildAccessCatalogRelease({
              modules: build,
              publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
            }),
          ).pipe(Effect.orDie);
          // The same declarations as the previous binary stored them, under the identity it computed.
          const entries = current.entries.map(
            ({ admitsAdminSurface: _admits, searchAliasesRecorded: _aliases, ...stored }) => stored,
          );
          const digest = catalogReleaseDigest(entries);
          expect(digest).not.toBe(current.digest);
          const older = { ...current, digest, entries, id: catalogReleaseId(digest) };
          const store = yield* storeOf(stage);
          yield* store.publishCatalog({ snapshot: older });

          const tenant = yield* bootstrapTenant(stage, build, { offset: 0, tenantId: stage.tenantId });
          expect((yield* fullAccessRole(stage, tenant)).revision.catalogSnapshotId).toBe(older.id);
          expect((yield* store.loadReleaseHistory()).map(({ id }) => id)).toEqual([older.id]);
          expect(yield* gateOutcome(stage, tenant, PARTY_READ)).toBe('ALLOWED');

          // The first build after the upgrade owes one publication, with identical declarations.
          expect((yield* publish(stage, build, 'keep', { check: true })).outcome).toBe('publication_required');
          expect((yield* publish(stage, build, 'keep')).outcome).toBe('published');
          expect((yield* store.loadReleaseHistory()).map((release) => release.digest)).toEqual([
            older.digest,
            current.digest,
          ]);
          expect((yield* publish(stage, build)).outcome).toBe('unchanged');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'never publishes before a tenant exists, reverts silently or forks the release history',
    () =>
      withStage((stage) =>
        Effect.gen(function* publicationGuards() {
          const nextBuild = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          expect((yield* publish(stage, nextBuild)).outcome).toBe('no_release_yet');
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const store = yield* storeOf(stage);
          const [first] = yield* store.loadReleaseHistory();
          const published = yield* publish(stage, nextBuild);

          // A run from the older build would take the new capability away, so it is refused.
          const refused = yield* Effect.flip(publish(stage, FIRST_BUILD));
          expect(refused).toMatchObject({ code: 'access_catalog_release_superseded' });
          // The migrator keeps the current release instead of failing a rollback.
          const kept = yield* publish(stage, FIRST_BUILD, 'keep');
          expect([kept.outcome, kept.catalogSnapshotId]).toEqual(['kept_current', published.catalogSnapshotId]);
          // Asked for explicitly it is a new release, never the old one made current again.
          const forward = yield* publish(stage, FIRST_BUILD, 'publish');
          expect(forward.outcome).toBe('published');
          expect([first?.id, published.catalogSnapshotId]).not.toContain(forward.catalogSnapshotId);
          expect((yield* publish(stage, FIRST_BUILD)).outcome).toBe('unchanged');
          // That head verifies only against its predecessor, and a new tenant still starts on it.
          const late = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 100 });
          expect((yield* fullAccessRole(stage, late)).revision.catalogSnapshotId).toBe(forward.catalogSnapshotId);
          expect(
            (yield* viewOf(stage, tenant)).items
              .map(({ capabilityKey, kind }) => `${capabilityKey} ${kind}`)
              .toSorted(),
          ).toEqual([`${NOTE_ADD} new`, `${NOTE_ADD} removed`]);

          // A successor planned against a release that is no longer current is refused.
          if (first === undefined) {
            return yield* Effect.die(new Error('The bootstrap published no release'));
          }
          const forked = yield* Effect.flip(
            stage.run(store.publishSuccessor({ expectedCurrentId: first.id, snapshot: first })),
          );
          expect(forked.code).toBe('access_changes_catalog_conflict');
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'keeps every role savable and the tenant reconcilable when a release changes what an agent role holds',
    () =>
      withStage((stage) =>
        Effect.gen(function* agentRoleAfterRelease() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const tenantId = TenantIdSchema.make(tenant.tenantId);
          const scopeId = yield* tenantScopeIdOf(stage.admin, tenantId);
          const store = yield* storeOf(stage);
          const first = Option.getOrThrow(yield* store.loadPublishedCatalog());
          const agent = yield* stage.uuid;
          const agentRoleId = yield* stage.uuid;
          // An agent holds the routine action `run`, in a role of its own pinned to the first release.
          yield* stage.admin
            .unsafe(
              `insert into core.principals (principal_id, tenant_id, kind, display_name, status)
                 values ('${agent}', '${tenantId}', 'agent', 'Agent', 'active')`,
            )
            .pipe(Effect.orDie);
          yield* insertRoleWithCells(stage.admin, tenantId, {
            capabilityKeys: [TAG_CHANGE],
            catalogSnapshotId: first.id,
            createdBy: tenant.owner,
            roleId: agentRoleId,
            roleRevisionId: yield* stage.uuid,
            scopeId,
          });
          yield* insertMembership(stage.admin, tenantId, {
            agentId: agent,
            kind: 'member',
            recordedBy: tenant.owner,
            scopeId,
            validFrom: "'epoch'::timestamptz",
          });
          // The suite's clock starts at the epoch, so the assignment is valid from there, as the bootstrap's own are.
          const agentRevision = (yield* store.loadTenantChanges(tenant.scope)).roles.find(
            ({ role }) => role.id === agentRoleId,
          )?.revision.id;
          yield* stage.admin
            .unsafe(
              `insert into core.access_assignments
                 (incarnation_id, tenant_id, scope_id, agent_id, role_id, role_revision_id, status, assigned_by,
                  valid_from)
               values ('${yield* stage.uuid}', '${tenantId}', '${scopeId}', '${agent}', '${agentRoleId}',
                       '${agentRevision}', 'active', '${tenant.owner}', 'epoch'::timestamptz)`,
            )
            .pipe(Effect.orDie);
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);

          // The next release raises that action to sensitive. The agent's role was saved against the first
          // release, so the tenant still reconciles.
          const raised = composition([
            shellRead,
            partyRead,
            partyChange,
            declared(TAG_CHANGE, { modes: ['run', 'propose'], risk: 'sensitive' }),
          ]);
          expect((yield* publish(stage, raised)).outcome).toBe('published');
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);
          const release = Option.getOrThrow(yield* store.loadPublishedCatalog());

          // Saving another role pins the newest release and must neither fail nor strand the tenant.
          const loaded = yield* store.loadTenantChanges(tenant.scope);
          const fullAccess = loaded.roles.find(({ role }) => role.id !== agentRoleId);
          if (fullAccess === undefined) {
            return yield* Effect.die(new Error('The tenant has no full access role'));
          }
          const edit = planRoleCellEdit(
            fullAccess,
            [],
            fullAccess.revision.cells.filter(({ capabilityKey }) => capabilityKey === PARTY_READ),
            yield* stage.uuid,
          );
          if (edit === undefined) {
            return yield* Effect.die(new Error('The edit changes nothing'));
          }
          yield* stage.run(
            writeRoleRevision({
              catalogSnapshotId: release.id,
              decidedAt: yield* DateTime.nowAsDate,
              edit: { ...edit, targetRevisionId: RoleRevisionIdSchema.make(edit.targetRevisionId) },
              scope: tenant.scope,
            }),
          );
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);

          // A new role from the newest release leaves it reconcilable too.
          yield* stage.run(
            writeRoleCreation({
              catalogSnapshotId: release.id,
              cells: [{ capabilityKey: CapabilityKeySchema.make(PARTY_READ), mode: 'run', selector: { _tag: 'all' } }],
              decidedAt: yield* DateTime.nowAsDate,
              name: 'Reader',
              scope: tenant.scope,
              targetRevisionId: RoleRevisionIdSchema.make(yield* stage.uuid),
              targetRoleId: RoleIdSchema.make(yield* stage.uuid),
            }),
          );
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);

          // An edit that would leave the tenant unable to reconcile is refused before anything is written.
          const agentRole = (yield* store.loadTenantChanges(tenant.scope)).roles.find(
            ({ role }) => role.id === agentRoleId,
          );
          if (agentRole === undefined) {
            return yield* Effect.die(new Error('The agent role is gone'));
          }
          const widening = planRoleCellEdit(
            agentRole,
            [{ capabilityKey: CapabilityKeySchema.make(PARTY_CHANGE), mode: 'run', selector: { _tag: 'all' } }],
            [],
            yield* stage.uuid,
          );
          if (widening === undefined) {
            return yield* Effect.die(new Error('The edit changes nothing'));
          }
          const refused = yield* Effect.flip(
            stage.run(
              writeRoleRevision({
                catalogSnapshotId: release.id,
                decidedAt: yield* DateTime.nowAsDate,
                edit: { ...widening, targetRevisionId: RoleRevisionIdSchema.make(widening.targetRevisionId) },
                scope: tenant.scope,
              }),
            ),
          );
          // The agent-holder guard refuses this edit under the role lock, before the projection check (O48a).
          expect(refused.code).toBe('access_changes_write_refused');
          expect(
            (yield* store.loadTenantChanges(tenant.scope)).roles.find(({ role }) => role.id === agentRoleId)?.revision
              .id,
          ).toBe(agentRole.revision.id);
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'rejects forced incompatible publication, permits revocation and publishes after repair',
    () =>
      withStage((stage) =>
        Effect.gen(function* releaseThatFreezes() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const tenantId = TenantIdSchema.make(tenant.tenantId);
          const scopeId = yield* tenantScopeIdOf(stage.admin, tenantId);
          const store = yield* storeOf(stage);
          const first = Option.getOrThrow(yield* store.loadPublishedCatalog());
          // The next release gives that capability an amount input.
          const withAmount = composition([
            shellRead,
            partyRead,
            partyChange,
            declared(TAG_CHANGE, { amountInput: 'payload.amountMinor', modes: ['run', 'propose'] }),
          ]);
          expect((yield* publish(stage, withAmount, 'refuse', { check: true })).frozen).toEqual([]);
          const candidate = yield* Effect.fromResult(
            buildAccessCatalogRelease({
              modules: withAmount,
              publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe(first.publishedAt.getTime() + 1)),
            }),
          );
          const delegatedRoleId = yield* stage.uuid;
          const delegatedRevisionId = yield* stage.uuid;
          const delegationId = yield* stage.uuid;
          const until = '2035-01-01T00:00:00.000Z';
          // A capped delegation hands a person a role whose cell has no ceiling, because the capability
          // handled no money when the role was saved. The suite's clock starts at the epoch.
          yield* insertRoleWithCells(stage.admin, tenantId, {
            capabilityKeys: [TAG_CHANGE],
            catalogSnapshotId: first.id,
            createdBy: tenant.owner,
            roleId: delegatedRoleId,
            roleRevisionId: delegatedRevisionId,
            scopeId,
          });
          yield* stage.admin
            .unsafe(
              `insert into core.access_delegations
                 (delegation_id, tenant_id, scope_id, manager_id, granted_by, people, capability_keys, role_ids,
                  amount_ceiling_json, status, valid_from, until, can_redelegate)
               values ('${delegationId}', '${tenantId}', '${scopeId}', '${uid(3)}', '${tenant.owner}',
                       array['${unassigned}']::uuid[], array['${TAG_CHANGE}']::text[], array['${delegatedRoleId}']::uuid[],
                       '{"currency":"CZK","limitMinor":100000}'::jsonb, 'active', 'epoch'::timestamptz,
                       '${until}', false)`,
            )
            .pipe(Effect.orDie);
          yield* stage.admin
            .unsafe(
              `insert into core.access_assignments
                 (incarnation_id, tenant_id, scope_id, principal_id, role_id, role_revision_id, status, assigned_by,
                  valid_from, valid_until, delegated_by, delegation_envelope_json)
               values ('${yield* stage.uuid}', '${tenantId}', '${scopeId}', '${unassigned}', '${delegatedRoleId}',
                       '${delegatedRevisionId}', 'active', '${tenant.owner}', 'epoch'::timestamptz, '${until}',
                       '${delegationId}',
                       '{"amountCeiling":{"currency":"CZK","limitMinor":100000},"capabilityKeys":["${TAG_CHANGE}"],"delegationId":"${delegationId}","until":"${until}"}'::jsonb)`,
            )
            .pipe(Effect.orDie);
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);

          // A Role appeared after the clean preflight. Even a direct commit with the right
          // predecessor must recheck compatibility in the transaction holding the fence.
          const stale = yield* Effect.flip(
            stage.run(store.publishSuccessor({ expectedCurrentId: first.id, snapshot: candidate })),
          );
          expect(stale.code).toBe('access_changes_catalog_conflict');
          expect(stale.reason).toContain('access_projection_delegation_containment');
          const checked = yield* publish(stage, withAmount, 'refuse', { check: true });
          expect([checked.outcome, checked.frozen.map(({ tenantId: frozenId }) => frozenId)]).toEqual([
            'publication_required',
            [tenant.tenantId],
          ]);
          expect(checked.frozen[0]?.issue).toContain('access_projection_delegation_containment');
          // A check publishes nothing, and so does the refusal that follows without a name.
          expect(Option.getOrThrow(yield* store.loadPublishedCatalog()).id).toBe(first.id);
          const refused = yield* Effect.flip(publish(stage, withAmount));
          expect(refused).toMatchObject({ code: 'access_catalog_release_tenants_would_freeze' });
          expect(Option.getOrThrow(yield* store.loadPublishedCatalog()).id).toBe(first.id);

          // Even a legacy caller supplying the former override must not publish.
          const forced = yield* Effect.flip(publish(stage, withAmount, 'refuse', { acceptFrozen: [tenant.tenantId] }));
          expect(forced.code).toBe('access_catalog_release_tenants_would_freeze');
          const release = Option.getOrThrow(yield* store.loadPublishedCatalog());
          expect(release.id).toBe(first.id);

          const owned = (yield* rolesOf(stage, tenant)).find(({ role }) => role.id !== delegatedRoleId);
          if (owned === undefined) {
            return yield* Effect.die(new Error('The tenant has no full access role'));
          }
          const revocation = {
            additions: () => [],
            releaseId: release.id,
            removals: partyReadCells,
            roleId: owned.role.id,
          };
          yield* saveInEditor(stage, tenant, revocation);
          const revoked = (yield* rolesOf(stage, tenant)).find(({ role }) => role.id === owned.role.id);
          expect(revoked?.revision.id).not.toBe(owned.revision.id);
          expect(revoked?.revision.catalogSnapshotId).toBe(owned.revision.catalogSnapshotId);
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);
          expect(yield* gateOutcome(stage, tenant, PARTY_READ)).toBe('DENIED');

          // Remove the incompatible delegated cells before promoting. The unrelated revoke survives.
          yield* saveInEditor(stage, tenant, {
            additions: () => [],
            releaseId: release.id,
            removals: tagChangeCells,
            roleId: delegatedRoleId,
          });
          expect((yield* publish(stage, withAmount)).outcome).toBe('published');
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);
          expect(yield* gateOutcome(stage, tenant, PARTY_READ)).toBe('DENIED');
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'keeps a changed operation dark until explicit Adoption and after scoped undo (#2251)',
    () =>
      withStage((stage) =>
        Effect.gen(function* adoptedMeaning() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged Full access role follows releases and is never
          // adopted into; a person's change makes it an ordinary Role that adopts.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          const expanded = declared(TAG_CHANGE, { meaningVersion: 'edit-price', modes: ['run', 'propose'] });
          const decide = stage
            .decide({
              carrier: releaseCarrierOf(expanded),
              principalId: tenant.owner,
              tenantId: tenant.tenantId,
            })
            .pipe(Effect.map((answer) => answer.outcome));
          expect(yield* gateOutcome(stage, tenant, TAG_CHANGE)).toBe('ALLOWED');
          expect(yield* decide).toBe('DENIED');
          expect((yield* publish(stage, composition([shellRead, partyRead, partyChange, expanded]))).outcome).toBe(
            'published',
          );
          expect(yield* decide).toBe('DENIED');
          expect(yield* decide).toBe('DENIED');
          expect(yield* gateOutcome(stage, tenant, PARTY_READ)).toBe('ALLOWED');
          const item = itemOf(yield* viewOf(stage, tenant), TAG_CHANGE, 'declaration_changed');
          yield* adopt(stage, tenant, item, 'accept-price-edit');
          expect(yield* decide).toBe('ALLOWED');
          yield* undo(stage, tenant, item, 'undo-price-edit');
          expect(yield* decide).toBe('DENIED');
          expect(yield* gateOutcome(stage, tenant, PARTY_READ)).toBe('ALLOWED');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'governs the field paths of the newest published release, whatever the deployed code drops (T1-2)',
    () =>
      withStage((stage) =>
        Effect.gen(function* releasedFieldPaths() {
          const governed = (declaredFields: readonly string[]) => governedPathsOf(stage, declaredFields);

          // Before the first publication no path was ever protected, so the declaration alone decides.
          expect(yield* governed(['bonus'])).toEqual([['bonus']]);

          const first = withSalaryGroup(FIRST_BUILD, ['bonus', 'salary']);
          yield* bootstrapTenant(stage, first, { offset: 0, tenantId: stage.tenantId });
          // The release names two paths; code that dropped one still governs it, and a path code adds is held back from
          // every caller (a group nobody holds) until a release names it.
          expect(yield* governed(['salary'])).toEqual([['bonus', 'salary']]);
          expect(yield* governed(['salary', 'tips'])).toEqual([['bonus', 'salary'], ['tips']]);

          // Dropping the path from the latest release must never turn it into ungated data.
          const narrower = withSalaryGroup(composition([shellRead, partyRead, partyChange, tagChange, noteAdd]), [
            'salary',
          ]);
          expect((yield* publish(stage, narrower)).outcome).toBe('published');
          expect(yield* governed(['salary'])).toEqual([['salary'], ['bonus']]);
          expect(yield* governed(['salary', 'tips'])).toEqual([['salary'], ['tips'], ['bonus']]);

          // A renamed read still returns the protected paths even after its descriptor
          // drops the whole group. The next publication need not repeat the rename.
          const successor = 'party.registry.party.inspect';
          const renamed = declared(successor, { kind: 'read', lineage: { renamedFrom: [PARTY_READ] } });
          const later = declared(successor, { kind: 'read' });
          for (const declaration of [renamed, later]) {
            const next = composition([shellRead, declaration, partyChange, tagChange, noteAdd]);
            expect((yield* publish(stage, next)).outcome).toBe('published');
            const inherited = yield* stage.releasedFieldPaths.governed(successor, []);
            expect(inherited.flatMap(({ fields }) => fields).toSorted()).toEqual(['bonus', 'salary']);
            expect(inherited.every(isPendingFieldGroup)).toBe(true);
          }

          // A legacy publication might have governed a different path under the same key.
          // Only the affected parent becomes unavailable without a proven historical mapping.
          const legacy = yield* stage.uuid;
          yield* stage.admin`insert into core.access_catalog_snapshots (catalog_snapshot_id,digest,published_at)
            values (${legacy},repeat('e',64),'epoch')`;
          yield* stage.admin`insert into core.access_catalog_entries (catalog_snapshot_id,capability_key,entry_json)
            select ${legacy},capability_key,entry_json - 'fields' from core.access_catalog_entries
            where capability_key = ${SALARY_GROUP}
            limit 1`;
          expect(Exit.isFailure(yield* Effect.exit(governed(['salary'])))).toBe(true);
          const inheritedFailure = yield* Effect.flip(stage.releasedFieldPaths.governed(successor, []));
          expect(inheritedFailure.unknownFieldMapping).toBe(true);
          expect(yield* stage.releasedFieldPaths.governed(SHELL_READ, [])).toEqual([]);
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'restores the field reads of a release published before releases carried field paths',
    () =>
      withStage((stage) =>
        Effect.gen(function* historicalFieldPaths() {
          // The rows exactly as the earlier build stored them.
          yield* stage.admin`insert into core.access_catalog_snapshots (catalog_snapshot_id,digest,published_at)
            values (${PRE_FIELDS_RELEASE.id},${PRE_FIELDS_RELEASE.digest},'epoch')`;
          yield* Effect.forEach(
            PRE_FIELDS_RELEASE.entries,
            (entry) =>
              stage.admin`insert into core.access_catalog_entries (catalog_snapshot_id,capability_key,entry_json)
                values (${PRE_FIELDS_RELEASE.id},${entry.key},${jsonOf(entry)}::text::jsonb)`,
            { concurrency: 1 },
          );
          const governed = stage.releasedFieldPaths.governed('core.identity.legal-entity.read', []);
          expect((yield* Effect.flip(governed)).unknownFieldMapping).toBe(true);

          // Declarations that did not publish the release say nothing about it.
          const [identity] = PRE_FIELDS_DECLARATIONS;
          const [detail] = identity.descriptors;
          const elsewhere = [
            {
              ...identity,
              descriptors: [{ ...detail, accessFieldGroups: [] }],
            },
          ];
          const refused = yield* recordFieldPathsAsOperator(stage, elsewhere);
          expect(refused.status).not.toBe(0);
          expect(printedBy(refused)).toContain(`Releases still without paths: ${PRE_FIELDS_RELEASE.id}`);
          expect((yield* Effect.flip(governed)).unknownFieldMapping).toBe(true);

          // A check lists what the file would record and writes nothing.
          const checked = yield* recordFieldPathsAsOperator(stage, PRE_FIELDS_DECLARATIONS, ['--check']);
          expect(checked.status).toBe(0);
          expect(printedBy(checked)).toContain('governs legalName');
          expect(printedBy(checked)).toContain('Would record 1 field path(s)');
          expect((yield* Effect.flip(governed)).unknownFieldMapping).toBe(true);

          const recorded = yield* recordFieldPathsAsOperator(stage, PRE_FIELDS_DECLARATIONS);
          expect(recorded.status).toBe(0);
          expect(printedBy(recorded)).toContain(`Recorded 1 field path(s) for release(s) ${PRE_FIELDS_RELEASE.id}`);
          expect(printedBy(recorded)).toContain('Releases still without paths: none');
          // The deployed code declares no group here, so the released path stays held back from everyone.
          expect((yield* governed).map(({ fields }) => fields)).toEqual([['legalName']]);
          expect((yield* governed).every(isPendingFieldGroup)).toBe(true);
          const again = yield* recordFieldPathsAsOperator(stage, PRE_FIELDS_DECLARATIONS);
          expect(printedBy(again)).toContain('Recorded 0 field path(s)');
          // Another file finds the release already recorded, not still lacking.
          expect(printedBy(again)).toContain('Releases still without paths: none');

          // A recorded path is part of the release history and is never taken back.
          const removed = yield* Effect.exit(stage.admin`delete from core.access_catalog_field_paths`);
          expect(Exit.isFailure(removed)).toBe(true);
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'reads recorded field paths as the reviewed meaning of a grant saved without them',
    () =>
      withStage((stage) =>
        Effect.gen(function* recordedMeaning() {
          const listKey = 'party.registry.party.list';
          const partyList = declared(listKey, { kind: 'read' });
          const build = withSalaryGroup(composition([shellRead, partyRead, partyList, partyChange, tagChange]), [
            'salary',
          ]);
          const current = yield* Effect.fromResult(
            buildAccessCatalogRelease({ modules: build, publishedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)) }),
          ).pipe(Effect.orDie);
          // The same declarations as a release without field paths held them.
          const entries = current.entries.map(
            ({ admitsAdminSurface: _admits, fields: _fields, searchAliasesRecorded: _aliases, ...stored }) => stored,
          );
          const digest = catalogReleaseDigest(entries);
          const pathless = { ...current, digest, entries, id: catalogReleaseId(digest) };
          const store = yield* storeOf(stage);
          yield* store.publishCatalog({ snapshot: pathless });
          const tenant = yield* bootstrapTenant(stage, build, { offset: 0, tenantId: stage.tenantId });
          const salary = { accessDeclaration: decodeSalaryGroup(salaryGroupInput(['salary'])) };
          const parentRead = { capability: capabilityPolicyOf(releaseCarriers[PARTY_READ].accessDeclaration) };
          const salaryOutcome = stage
            .decide({ carrier: salary, parentRead, principalId: tenant.owner, tenantId: tenant.tenantId })
            .pipe(Effect.map(({ outcome }) => outcome));
          const searchGates = stage.releasedFieldPaths.otherReadGates({
            moduleId: MODULE,
            parentKey: listKey,
            resourceType: 'party',
          });
          expect(yield* salaryOutcome).toBe('DENIED');
          expect((yield* searchGates).everyField).toBe(true);

          yield* stage.admin`insert into core.access_catalog_field_paths (capability_key,catalog_snapshot_id,field_path)
            values (${SALARY_GROUP},${pathless.id},'salary')`;

          expect(yield* salaryOutcome).toBe('ALLOWED');
          expect(yield* searchGates).toEqual({ everyField: false, paths: ['salary'] });
          const [stored] = yield* store.loadReleaseHistory();
          expect(stored?.entries.find(({ key }) => key === SALARY_GROUP)?.fields).toEqual(['salary']);
          // The identity is still checked against the rows as published.
          expect(stored !== undefined && verifiedRelease(stored)).toBe(true);

          // The grant pinned on the older release keeps the field once a release with paths follows.
          const upgraded = build.map((module) => ({ ...module, searchAliasesRecorded: true as const }));
          expect((yield* publish(stage, upgraded, 'keep')).outcome).toBe('published');
          expect((yield* fullAccessRole(stage, tenant)).revision.catalogSnapshotId).toBe(pathless.id);
          expect(yield* salaryOutcome).toBe('ALLOWED');
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'enforces a membership suspension at the gate before any reconcile projects it',
    () =>
      withStage((stage) =>
        Effect.gen(function* suspensionAtTheGate() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const colleague = uid(3);
          expect(yield* answerFor(stage, tenant, colleague, PARTY_READ)).toMatch(/^ALLOWED/u);
          // Intent changes and nothing reconciles, as in a tenant that cannot: the graph still has the member.
          yield* stage.admin
            .unsafe(
              `update core.access_memberships set status = 'suspended'
                 where tenant_id = '${tenant.tenantId}' and principal_id = '${colleague}'`,
            )
            .pipe(Effect.orDie);
          expect(yield* answerFor(stage, tenant, colleague, PARTY_READ)).toMatch(/^DENIED/u);
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'promotes one rebuilt owner beside two retained ones, then removes an owner only on explicit approval',
    () =>
      withStage((stage) =>
        Effect.gen(function* selectivePromotion() {
          const ledger = 'inventory.ledger';
          const ledgerRead = declared(`${ledger}.entry.read`, { kind: 'read', moduleKey: ledger });
          const ruleRetire = declared('commerce.assortment.rule.retire', {
            modes: ['run', 'propose'],
            moduleKey: ASSORTMENT,
            risk: 'sensitive',
          });
          // A is Party, B is Assortment, C is the ledger.
          const original = composition([shellRead, partyRead, ruleRead, ruleRetire, ledgerRead]);
          yield* bootstrapTenant(stage, original, { offset: 0, tenantId: stage.tenantId });
          const rebuilt = composition([
            shellRead,
            partyRead,
            declared(RULE_READ, { kind: 'read', moduleKey: ASSORTMENT, risk: 'sensitive' }),
            ruleNote,
            ledgerRead,
          ]);
          const retained = { archived: [MODULE, ledger], modules: [MODULE, ledger], original };
          const run = (
            build: readonly AccessCatalogModule[],
            args: readonly string[],
            control?: PublicationControl,
            owners: RetainedOwners = retained,
          ) => runPublishCommand(stage, build, args, control, owners);
          const store = yield* storeOf(stage);
          const head = store.loadPublishedCatalog().pipe(Effect.map(Option.getOrThrow));
          const storedOf = (snapshotId: string) =>
            stage.admin<{ readonly capability_key: string; readonly entry: string }>`
              select capability_key, entry_json::text as entry from core.access_catalog_entries
              where catalog_snapshot_id = ${snapshotId} order by capability_key`;
          const first = yield* head;
          const firstEntries = yield* storedOf(first.id);

          // Missing retained proof and a foreign target change nothing.
          const unproven = yield* run(rebuilt, ['--application-live'], undefined, {
            ...retained,
            archived: [MODULE],
          });
          expect(unproven.status).toBe(1);
          expect(printedBy(unproven)).toContain(`missing retained declarations for ${ledger}`);
          const foreign = yield* run(rebuilt, ['--application-live'], 'wrong-target');
          expect(foreign.status).toBe(1);
          expect(printedBy(foreign)).toContain('no longer active');
          expect((yield* head).id).toBe(first.id);

          const promoted = yield* run(rebuilt, ['--application-live']);
          expect([promoted.status, printedBy(promoted)]).toEqual([0, expect.stringContaining(': published ')]);
          const second = yield* head;
          expect(promoted.stdout).toContain(second.id);
          const secondEntries = yield* storedOf(second.id);
          expect(secondEntries.map((row) => row.capability_key)).toEqual(
            ['commerce.assortment.rule.note', RULE_READ, SHELL_READ, `${ledger}.entry.read`, PARTY_READ].toSorted(),
          );
          const retainedKeys = new Set([SHELL_READ, PARTY_READ, `${ledger}.entry.read`]);
          expect(rowsOf(secondEntries, retainedKeys)).toEqual(rowsOf(firstEntries, retainedKeys));
          expect(yield* storedOf(first.id)).toEqual(firstEntries);

          const retried = yield* run(rebuilt, ['--application-live']);
          expect([retried.status, printedBy(retried)]).toEqual([0, expect.stringContaining(': unchanged ')]);
          expect(yield* store.loadReleaseHistory()).toHaveLength(2);

          // Leaving the ledger out of the approved composition is the only way its declarations go.
          const without = rebuilt.filter(({ moduleId }) => moduleId !== ledger);
          const onlyParty = { archived: [MODULE], modules: [MODULE], original };
          const kept = yield* run(without, ['--keep-superseded', '--application-live'], undefined, onlyParty);
          expect([kept.status, printedBy(kept)]).toEqual([0, expect.stringContaining('kept_current')]);
          expect((yield* head).id).toBe(second.id);
          const removed = yield* run(without, ['--application-live'], undefined, onlyParty);
          expect([removed.status, printedBy(removed)]).toEqual([0, expect.stringContaining(': published ')]);
          const third = yield* head;
          expect((yield* storedOf(third.id)).map((row) => row.capability_key)).not.toContain(`${ledger}.entry.read`);
          expect(yield* storedOf(second.id)).toEqual(secondEntries);
          return yield* Effect.void;
        }),
      ),
    { timeout: 240_000 },
  );

  suite.effect(
    'a bootstrap racing a later publication pins one complete release and owes exactly what it missed',
    () =>
      withStage((stage) =>
        Effect.gen(function* bootstrapRacingPublication() {
          yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const next = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          const tenantId = yield* stage.uuid;
          const bootstrap = bootstrapTenant(stage, next, { offset: 100, tenantId });
          const [, raced] = yield* Effect.all([publish(stage, next), Effect.exit(bootstrap)], { concurrency: 2 });
          // A bootstrap overtaken by the publication is refused; running it again completes it.
          if (Exit.isFailure(raced)) {
            expect(Cause.pretty(raced.cause)).toContain('access_changes_catalog_conflict');
          }
          const racing = Exit.isSuccess(raced) ? raced.value : yield* bootstrap;
          const repaired = yield* publish(stage, next);
          expect([repaired.outcome, repaired.incompleteTenants]).toEqual(['unchanged', []]);
          const history = yield* (yield* storeOf(stage)).loadReleaseHistory();
          expect(history).toHaveLength(2);
          const role = yield* fullAccessRole(stage, racing);
          const pinned = history.find(({ id }) => id === role.revision.catalogSnapshotId);
          const holdsNote = role.revision.cells.some(({ capabilityKey }) => capabilityKey === NOTE_ADD);
          const offered = (yield* viewOf(stage, racing)).items.map(({ capabilityKey }) => capabilityKey);
          // Either it started on the later release with everything, or it is offered what it missed.
          const pinnedLater = pinned?.entries.some(({ key }) => key === NOTE_ADD) === true;
          expect([holdsNote, offered]).toEqual(pinnedLater ? [true, []] : [false, [NOTE_ADD]]);
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'the publish command checks, publishes and refuses with its own exit status and no stack trace',
    () =>
      withStage((stage) =>
        Effect.gen(function* publishCommand() {
          yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const withNote = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          expect((yield* publish(stage, withNote)).outcome).toBe('published');
          const publishedWithExport = composition([shellRead, partyRead, partyChange, tagChange, noteAdd, partyExport]);
          const mixed = composition([shellRead, partyRead, partyChange, noteAdd, partyExport]);

          const run = (build: readonly AccessCatalogModule[], args: readonly string[]) =>
            runPublishCommand(stage, build, args);

          // A check publishes nothing: the current build is current, another is owed, and only the second fails.
          const current = yield* run(withNote, ['--check']);
          expect([current.status, printedBy(current)]).toEqual([0, expect.stringContaining('(check): unchanged')]);
          expect(current.stdout).toMatch(/matches approved Composition [a-f0-9]{64}\./u);
          const missing = yield* runPublishCommand(stage, withNote, ['--application-live'], 'missing-retained');
          expect(missing.status).toBe(1);
          expect(printedBy(missing)).toContain('missing retained declarations for party.registry');
          const selective = yield* runPublishCommand(stage, withNote, ['--application-live'], 'selective');
          expect([selective.status, printedBy(selective)]).toEqual([0, expect.stringContaining(': unchanged ')]);
          const oldId = /release=[a-f0-9-]+/u.exec(current.stdout)?.[0];
          const oldRevision = /composition=[a-f0-9]{64}/u.exec(current.stdout)?.[0];
          expect(oldId).toBeDefined();
          expect(oldRevision).toBeDefined();
          expect(selective.stdout).toContain(oldId);
          expect(selective.stdout).not.toContain(oldRevision);
          // The shared integration template grants all tables for setup. Restore production's
          // read-only catalog grants before attempting publication with the runtime identity.
          yield* stage.admin`revoke insert,update,delete on core.access_catalog_snapshots, core.access_catalog_entries from ontos_runtime`;
          const foreign = yield* runPublishCommand(stage, publishedWithExport, ['--application-live'], 'wrong-target');
          expect(foreign.status).toBe(1);
          expect(printedBy(foreign)).toContain('no longer active');
          const runtime = yield* runPublishCommand(stage, publishedWithExport, ['--application-live'], 'runtime');
          expect(runtime.status).toBe(1);
          expect(printedBy(runtime)).toContain('Access catalog publication failed');
          const stillCurrent = yield* run(withNote, ['--check']);
          expect(printedBy(stillCurrent)).toContain('(check): unchanged');
          // An older build under the migrator's flags keeps the current release and owes nothing.
          const older = yield* run(FIRST_BUILD, ['--check', '--keep-superseded']);
          expect([older.status, printedBy(older)]).toEqual([0, expect.stringContaining('(check): kept_current')]);
          expect(older.stdout).toMatch(/not verified equal to approved Composition [a-f0-9]{64}/u);
          expect(older.stdout).not.toContain('matches approved Composition');
          // A removal together with a changed meaning is not a rollback: the change reaches no tenant.
          const materialRead = declared(PARTY_READ, { kind: 'read', risk: 'sensitive' });
          const changedAndRemoved = composition([shellRead, materialRead, partyChange, noteAdd]);
          for (const args of [
            ['--check', '--keep-superseded'],
            ['--keep-superseded', '--application-live'],
          ]) {
            const heldBack = yield* run(changedAndRemoved, args);
            expect([heldBack.status, printedBy(heldBack)]).toEqual([1, expect.stringContaining(': kept_current ')]);
            expect(heldBack.stderr).toContain(PARTY_READ);
            expect(heldBack.stderr).not.toContain('\n    at ');
          }
          const owed = yield* run(publishedWithExport, ['--check']);
          expect(owed.status).toBe(1);
          expect(printedBy(owed)).toContain('publication_required');
          expect(owed.stderr).not.toContain('\n    at ');
          // Publishing needs the statement that the application is live, and says so without a stack trace.
          const unstated = yield* run(publishedWithExport, ['--keep-superseded']);
          expect(unstated.status).toBe(1);
          expect(unstated.stderr).toContain('--application-live');
          expect(unstated.stderr).not.toContain('\n    at ');
          // A build that adds a capability and drops one is kept, and the addition fails the step.
          const kept = yield* run(mixed, ['--keep-superseded', '--application-live']);
          expect(kept.status).toBe(1);
          expect(kept.stderr).toContain(PARTY_EXPORT);
          expect(kept.stderr).not.toContain('\n    at ');
          // A build that only adds is published.
          const rolledForward = yield* run(publishedWithExport, ['--keep-superseded', '--application-live']);
          expect([rolledForward.status, printedBy(rolledForward)]).toEqual([
            0,
            expect.stringContaining(': published '),
          ]);
          // A page that opens the administration surface is named to the operator, checking and publishing.
          const withAdminPage = [...publishedWithExport, agentsAdminPage];
          for (const args of [['--check'], ['--application-live']]) {
            const opened = yield* run(withAdminPage, args);
            expect(opened.stdout).toContain(
              'Administration admission change: shell-super-app.access-admin.agents now admits a company administrator',
            );
          }
          return yield* Effect.void;
        }),
      ),
    { timeout: 180_000 },
  );

  suite.effect(
    'keeps the current release for any build that does not declare all of it',
    () =>
      withStage((stage) =>
        Effect.gen(function* keepCurrentRelease() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // A second tenant installs the second module, so a release names it.
          yield* bootstrapTenant(stage, composition([shellRead, ruleRead]), { moduleKey: ASSORTMENT, offset: 100 });
          const current = composition([shellRead, partyRead, partyChange, tagChange, noteAdd, ruleRead]);
          const published = yield* publish(stage, current);
          expect(published.outcome).toBe('published');

          // An older build that lacks a module, and one that lacks released capabilities, equal no earlier release.
          for (const older of [
            composition([shellRead, partyRead, partyChange, tagChange, noteAdd]),
            composition([shellRead, partyRead, partyChange]),
          ]) {
            const kept = yield* publish(stage, older, 'keep');
            expect([kept.outcome, kept.catalogSnapshotId, kept.recordedItems]).toEqual([
              'kept_current',
              published.catalogSnapshotId,
              0,
            ]);
          }
          expect(
            (yield* viewOf(stage, tenant)).items.map(({ capabilityKey, kind }) => `${capabilityKey} ${kind}`),
          ).toEqual([`${NOTE_ADD} new`]);

          // A build that adds a capability and drops another is kept too, and the addition is reported, not lost.
          const mixed = yield* publish(
            stage,
            composition([shellRead, partyRead, partyChange, noteAdd, ruleRead, partyExport]),
            'keep',
          );
          expect([mixed.outcome, mixed.unpublished]).toEqual(['kept_current', [PARTY_EXPORT]]);

          // A build that declares all of it and more is a roll forward, with or without the flag.
          const forward = yield* publish(
            stage,
            composition([shellRead, partyRead, partyChange, tagChange, noteAdd, ruleRead, partyExport]),
            'keep',
          );
          expect(forward.outcome).toBe('published');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'reports a changed capability held back with a removal and tells it from a rollback to released meaning',
    () =>
      withStage((stage) =>
        Effect.gen(function* keptChangedMeaning() {
          yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const [first] = yield* (yield* storeOf(stage)).loadReleaseHistory();
          const materialRead = declared(PARTY_READ, { kind: 'read', risk: 'sensitive' });

          // The build removes one capability and gives another a meaning no release has published.
          const withRemoval = composition([shellRead, materialRead, partyChange]);
          for (const check of [true, false]) {
            const kept = yield* publish(stage, withRemoval, 'keep', { check });
            expect([kept.outcome, kept.catalogSnapshotId, kept.recordedItems]).toEqual(['kept_current', first?.id, 0]);
            expect(kept.unpublished).toEqual([PARTY_READ]);
            expect(kept.heldAtCurrent).toEqual([]);
          }

          // Once that meaning is released, a build declaring the earlier one is a rollback: it adds nothing
          // unreleased, and the report still names what stays different from the build.
          expect((yield* publish(stage, composition([shellRead, materialRead, partyChange, tagChange]))).outcome).toBe(
            'published',
          );
          for (const older of [FIRST_BUILD, composition([shellRead, partyRead, partyChange])]) {
            const rolledBack = yield* publish(stage, older, 'keep');
            expect([rolledBack.outcome, rolledBack.unpublished, rolledBack.heldAtCurrent]).toEqual([
              'kept_current',
              [],
              [PARTY_READ],
            ]);
          }

          // Past a released removal the earlier build declares something the current release does not serve,
          // so it is reported as unpublished even though it was released before.
          expect((yield* publish(stage, composition([shellRead, materialRead, partyChange]))).outcome).toBe(
            'published',
          );
          const pastRemoval = yield* publish(stage, FIRST_BUILD, 'keep');
          expect([pastRemoval.outcome, pastRemoval.unpublished, pastRemoval.heldAtCurrent]).toEqual([
            'kept_current',
            [TAG_CHANGE],
            [PARTY_READ],
          ]);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'reports incomplete Novinky without blocking a tenant when this build cannot read an owed kind',
    () =>
      withStage((stage) =>
        Effect.gen(function* futureKind() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          expect(
            (yield* publish(stage, composition([shellRead, partyRead, partyChange, tagChange, noteAdd, partyExport])))
              .outcome,
          ).toBe('published');
          const view = yield* viewOf(stage, tenant);
          const [hidden, shown] = [itemOf(view, NOTE_ADD, 'new'), itemOf(view, PARTY_EXPORT, 'new')];
          // A build that came later recorded a kind this one never heard of; the database constraint is the
          // one a later migration widens, so the case widens it the same way.
          yield* stage.admin
            .unsafe('alter table core.access_change_items drop constraint access_change_items_kind_ck')
            .pipe(Effect.orDie);
          // The case's own database holds the row as the later build wrote it, past the immutability trigger.
          yield* stage.admin.unsafe('alter table core.access_change_items disable trigger user').pipe(Effect.orDie);
          yield* stage.admin
            .unsafe(`update core.access_change_items set kind = 'a_later_kind' where item_id = '${hidden.id}'`)
            .pipe(Effect.orDie);
          const unavailable = yield* Effect.flip(viewOf(stage, tenant));
          expect(unavailable.code).toBe('access_changes_command_unavailable');
          expect(unavailable.reason).toContain('incomplete');
          const after = yield* (yield* storeOf(stage)).loadTenantChanges(tenant.scope);
          expect(after.items.map(({ id }) => id)).toEqual([shown.id]);
          // Everything else of the tenant still reads and reconciles.
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'suggests a new capability only to roles that still hold the whole catalog or follow its editor row',
    () =>
      withStage((stage) =>
        Effect.gen(function* suggestedRoles() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // The one role carries the "Plný přístup" template key, then a person narrows it to Core's own read.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey.startsWith('party.registry.'));
          const narrowed = yield* fullAccessRole(stage, tenant);
          expect(held(narrowed.revision.cells)).toEqual([`${SHELL_READ} run`]);
          expect(
            (yield* publish(stage, composition([shellRead, partyRead, partyChange, tagChange, noteAdd]))).outcome,
          ).toBe('published');
          // Not by its template key: the role holds nothing of the module's editor row any more.
          const view = yield* viewOf(stage, tenant);
          const item = itemOf(view, NOTE_ADD, 'new');
          expect(item.suggestedRoleIds).toEqual([]);
          const commands = yield* commandsOf(stage);
          const itemIds = [item.id];
          const declined = yield* commands.decline(tenant.scope, {
            catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
            idempotencyKey: 'decline-note',
            itemIds,
          });
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('DENIED');
          const roleChoices = [
            { itemId: item.id, reconsiderDeclineId: declined.decisionIds[0] ?? '', roleIds: [narrowed.role.id] },
          ];
          const preview = yield* commands.preview(tenant.scope, { itemIds, mode: 'adopt', roleChoices });
          expect(preview.addedCells.map(({ roleId }) => roleId)).toEqual([narrowed.role.id]);
          const request = {
            catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
            idempotencyKey: 'reconsider-note',
            itemIds,
            previewToken: preview.token,
            roleChoices,
          };
          const receipt = yield* commands.adopt(tenant.scope, request);
          expect((yield* commands.adopt(tenant.scope, request)).decisionIds).toEqual(receipt.decisionIds);
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('ALLOWED');
          const after = yield* viewOf(stage, tenant);
          expect(itemOf(after, NOTE_ADD, 'new').status).toBe('adopted');
          expect(
            after.decisions
              .filter(({ itemId }) => itemId === item.id)
              .map(({ decision }) => decision)
              .toSorted(),
          ).toEqual(['adopt', 'decline']);
          expect(yield* gateOutcome(stage, tenant, PARTY_READ)).toBe('DENIED');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'carries exactly what a customised Role still holds through a like-for-like rename (#2251)',
    () =>
      withStage((stage) =>
        Effect.gen(function* likeForLikeRename() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === TAG_CHANGE);
          const amend = declared('party.registry.party.amend', {
            lineage: { renamedFrom: [PARTY_CHANGE] },
            modes: ['run', 'propose'],
            risk: 'sensitive',
          });
          const retag = declared('party.registry.tag.retag', {
            lineage: { renamedFrom: [TAG_CHANGE] },
            modes: ['run', 'propose'],
          });
          const answer = (value: Declared, principalId: string) => outcomeOf(stage, tenant, value, principalId);
          expect((yield* publish(stage, composition([shellRead, partyRead, amend, retag]))).outcome).toBe('published');

          // Before and after any decision: the same effect for the same people, and nothing revoked returns.
          const effects = Effect.all(
            [answer(amend, tenant.owner), answer(amend, unassigned), answer(retag, tenant.owner)],
            { concurrency: 1 },
          );
          expect(yield* effects).toEqual(['ALLOWED', 'DENIED', 'DENIED']);
          expect((yield* stage.project(tenant.scope)).verified).toBe(true);
          expect(yield* effects).toEqual(['ALLOWED', 'DENIED', 'DENIED']);
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'keeps a narrowed choice narrow and leaves an unselected Role on its reviewed meaning',
    () =>
      withStage((stage) =>
        Effect.gen(function* narrowedChoice() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged Full access role follows releases and is never
          // adopted into; a person's change makes it an ordinary Role that adopts.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          const tenantId = TenantIdSchema.make(tenant.tenantId);
          const scopeId = yield* tenantScopeIdOf(stage.admin, tenantId);
          const store = yield* storeOf(stage);
          const first = Option.getOrThrow(yield* store.loadPublishedCatalog());
          // A second Role with its own holder beside the owner's.
          const roleId = yield* stage.uuid;
          yield* insertRoleWithCells(stage.admin, tenantId, {
            capabilityKeys: [TAG_CHANGE],
            catalogSnapshotId: first.id,
            createdBy: tenant.owner,
            roleId,
            roleRevisionId: yield* stage.uuid,
            scopeId,
          });
          const revisionId = (yield* store.loadTenantChanges(tenant.scope)).roles.find(({ role }) => role.id === roleId)
            ?.revision.id;
          yield* stage.admin
            .unsafe(
              `insert into core.access_assignments
                 (incarnation_id, tenant_id, scope_id, principal_id, role_id, role_revision_id, status, assigned_by,
                  valid_from)
               values ('${yield* stage.uuid}', '${tenantId}', '${scopeId}', '${unassigned}', '${roleId}',
                       '${revisionId}', 'active', '${tenant.owner}', 'epoch'::timestamptz)`,
            )
            .pipe(Effect.orDie);
          yield* stage.project(tenant.scope);

          const widened = declared(TAG_CHANGE, { meaningVersion: 'edit-price', modes: ['run', 'propose'] });
          const answer = (value: Declared, principalId: string) => outcomeOf(stage, tenant, value, principalId);
          const note = declared(NOTE_ADD, { modes: ['run', 'propose'] });
          yield* publish(stage, composition([shellRead, partyRead, partyChange, widened, note]));
          const view = yield* viewOf(stage, tenant);
          const full = (yield* rolesOf(stage, tenant)).find(({ role }) => role.id !== roleId);
          const fullRoleIds = [full?.role.id ?? ''];
          const commands = yield* commandsOf(stage);
          const decide = Effect.fnUntraced(function* decideItem(
            item: AccessChangesItemView,
            idempotencyKey: string,
            modes?: readonly AccessMode[],
          ) {
            const roleChoices = [
              modes === undefined
                ? { itemId: item.id, roleIds: fullRoleIds }
                : { itemId: item.id, modes, roleIds: fullRoleIds, selector: 'all' as const },
            ];
            const itemIds = [item.id];
            const preview = yield* commands.preview(tenant.scope, { itemIds, mode: 'adopt', roleChoices });
            const request = {
              catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
              idempotencyKey,
              itemIds,
              previewToken: preview.token,
              roleChoices,
            };
            return yield* commands.adopt(
              tenant.scope,
              item.namedEffect === undefined ? request : { ...request, namedEffect: item.namedEffect },
            );
          });

          // The wider meaning reaches only the chosen Role; the other one gets nothing new.
          yield* decide(itemOf(view, TAG_CHANGE, 'declaration_changed'), 'adopt-wider');
          expect(yield* answer(widened, tenant.owner)).toBe('ALLOWED');
          expect(yield* answer(widened, unassigned)).toBe('DENIED');

          // Choosing only the proposal leaves direct execution closed.
          yield* decide(itemOf(view, NOTE_ADD, 'new'), 'adopt-propose-only', ['propose']);
          const after = (yield* rolesOf(stage, tenant)).find(({ role }) => role.id === full?.role.id);
          expect(held(after?.revision.cells ?? []).filter((cell) => cell.startsWith(NOTE_ADD))).toEqual([
            `${NOTE_ADD} propose`,
          ]);
          expect(yield* answer(note, tenant.owner)).not.toBe('ALLOWED');
          // Another Tenant's person gets nothing from either choice.
          const other = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 100 });
          expect(yield* answer(widened, other.owner)).toBe('DENIED');
          return yield* Effect.void;
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'answers unavailable while the store is down and finishes the same requests once it is back',
    () =>
      withFaultyStage((stage, proxy) =>
        Effect.gen(function* storeOutage() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged Full access role follows releases and is never
          // adopted into; a person's change makes it an ordinary Role that adopts.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          const nextBuild = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          const store = yield* storeOf(stage);

          proxy.setOutage(true);
          const unpublished = yield* Effect.flip(publish(stage, nextBuild));
          expect(unpublished.code).toBe('access_catalog_release_store_refused');
          proxy.setOutage(false);
          expect(yield* store.loadReleaseHistory()).toHaveLength(1);

          yield* publish(stage, nextBuild);
          const view = yield* viewOf(stage, tenant);
          const item = itemOf(view, NOTE_ADD, 'new');
          const commands = yield* commandsOf(stage);
          const preview = yield* commands.preview(tenant.scope, { itemIds: [item.id], mode: 'adopt' });
          const request = {
            catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
            idempotencyKey: 'adopt-through-outage',
            itemIds: [item.id],
            namedEffect: item.namedEffect ?? '',
            previewToken: preview.token,
          };

          proxy.setOutage(true);
          for (const refused of [
            yield* Effect.flip(commands.read(tenant.scope)),
            yield* Effect.flip(commands.preview(tenant.scope, { itemIds: [item.id], mode: 'adopt' })),
            yield* Effect.flip(commands.adopt(tenant.scope, request)),
            yield* Effect.flip(
              commands.decline(tenant.scope, {
                catalogSnapshotId: request.catalogSnapshotId,
                idempotencyKey: 'no',
                itemIds: [item.id],
              }),
            ),
          ]) {
            expect(refused.code).toBe('access_changes_command_unavailable');
          }
          proxy.setOutage(false);

          // The outage wrote nothing: the item is still pending and the person's request still stands.
          expect(itemOf(yield* viewOf(stage, tenant), NOTE_ADD, 'new').status).toBe('pending');
          yield* commands.adopt(tenant.scope, request);
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('ALLOWED');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'recovers the skipped handoff after a lost publication commit reply and a later release',
    () =>
      withFaultyStage((stage, proxy) =>
        Effect.gen(function* lostPublicationReply() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          const second = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          const third = composition([shellRead, partyRead, partyChange, tagChange, noteAdd, partyExport]);
          proxy.dropReplyToCommitAfter('insert into "core"."access_catalog_entries"');
          const unknown = yield* Effect.flip(publish(stage, second));
          expect(unknown.code).toBe('access_catalog_release_store_refused');
          expect(proxy.dropped()).toBe(1);
          const store = yield* storeOf(stage);
          const history = yield* store.loadReleaseHistory();
          expect(history).toHaveLength(2);
          const actual = yield* publish(stage, second, 'refuse', { check: true });
          expect(actual.outcome).toBe('unchanged');
          expect(actual.catalogSnapshotId).toBe(history[1]?.id);
          expect(actual.incompleteTenants).toEqual([tenant.tenantId]);
          // A new tenant starts on R2 and is owed only R3. The first is owed both.
          const later = yield* bootstrapTenant(stage, second, { offset: 100, tenantId: yield* stage.uuid });
          const completed = yield* publish(stage, third);
          expect(completed.recordedItems).toBe(3);
          expect(completed.incompleteTenants).toEqual([]);
          const view = yield* viewOf(stage, tenant);
          expect(itemOf(view, NOTE_ADD, 'new').catalogSnapshotId).toBe(actual.catalogSnapshotId);
          expect(itemOf(view, PARTY_EXPORT, 'new').catalogSnapshotId).toBe(completed.catalogSnapshotId);
          expect((yield* viewOf(stage, later)).items).toHaveLength(1);
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('DENIED');
          expect((yield* publish(stage, third)).recordedItems).toBe(0);
          expect(yield* store.loadReleaseHistory()).toHaveLength(3);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'reports a committed Adoption as unavailable while SpiceDB cannot project and reconciles once on retry',
    () =>
      withStage((stage) =>
        Effect.gen(function* projectionOutage() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged Full access role follows releases and is never
          // adopted into; a person's change makes it an ordinary Role that adopts.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          yield* publish(stage, composition([shellRead, partyRead, partyChange, tagChange, noteAdd]));
          const view = yield* viewOf(stage, tenant);
          const item = itemOf(view, NOTE_ADD, 'new');
          const commands = yield* commandsOf(stage);
          const preview = yield* commands.preview(tenant.scope, { itemIds: [item.id], mode: 'adopt' });
          const request = {
            catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
            idempotencyKey: 'adopt-outage',
            itemIds: [item.id],
            namedEffect: item.namedEffect ?? '',
            previewToken: preview.token,
          };
          const before = (yield* fullAccessRole(stage, tenant)).revisions;

          const unavailable = stage.offlineCommands;
          const failed = yield* Effect.flip(unavailable.adopt(tenant.scope, request));
          // The decision is recorded first, so an outage of its projection says the change is saved and pending.
          expect(failed.code).toBe('access_changes_command_saved_projection_pending');
          const committed = yield* viewOf(stage, tenant);
          expect(committed.decisions).toHaveLength(1);
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).not.toBe('ALLOWED');
          // Someone revokes before the retry; the retry only reconciles and returns nothing that was taken.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === TAG_CHANGE);
          const repaired = yield* commands.adopt(tenant.scope, request);
          expect(repaired.decisionIds).toEqual(committed.decisions.map(({ id }) => id));
          expect((yield* fullAccessRole(stage, tenant)).revisions).toBe(before + 2);
          expect(yield* gateOutcome(stage, tenant, TAG_CHANGE)).toBe('DENIED');
          expect((yield* viewOf(stage, tenant)).decisions).toHaveLength(1);
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('ALLOWED');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'resumes an adoption whose commit reply was lost with the connection, without a second decision',
    () =>
      withFaultyStage((stage, proxy) =>
        Effect.gen(function* lostReply() {
          const tenant = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: stage.tenantId });
          // ADR-0030 (accepted 19 December 2026, #2249): the unchanged Full access role follows releases and is never
          // adopted into; a person's change makes it an ordinary Role that adopts.
          yield* editRole(stage, tenant, (cell) => cell.capabilityKey === PARTY_CHANGE && cell.mode === 'propose');
          yield* publish(stage, composition([shellRead, partyRead, partyChange, tagChange, noteAdd]));
          const view = yield* viewOf(stage, tenant);
          const item = itemOf(view, NOTE_ADD, 'new');
          const commands = yield* commandsOf(stage);
          const preview = yield* commands.preview(tenant.scope, { itemIds: [item.id], mode: 'adopt' });
          const request = {
            catalogSnapshotId: view.release?.catalogSnapshotId ?? '',
            idempotencyKey: 'adopt-lost-reply',
            itemIds: [item.id],
            namedEffect: item.namedEffect ?? '',
            previewToken: preview.token,
          };
          const before = (yield* fullAccessRole(stage, tenant)).revisions;

          proxy.dropReplyToCommitAfter('insert into "core"."access_change_decisions"');
          const lost = yield* Effect.flip(commands.adopt(tenant.scope, request));
          expect(proxy.dropped()).toBe(1);
          expect(lost.code).toBe('access_changes_command_unavailable');
          // PostgreSQL committed the decision the caller never heard about.
          const committed = yield* viewOf(stage, tenant);
          expect(itemOf(committed, NOTE_ADD, 'new').status).toBe('adopted');
          expect(committed.decisions).toHaveLength(1);

          const retried = yield* commands.adopt(tenant.scope, request);
          expect(retried.decisionIds).toEqual(committed.decisions.map(({ id }) => id));
          expect((yield* viewOf(stage, tenant)).decisions).toHaveLength(1);
          expect((yield* fullAccessRole(stage, tenant)).revisions).toBe(before + 1);
          expect(yield* gateOutcome(stage, tenant, NOTE_ADD)).toBe('ALLOWED');
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'continues a verified publication after one tenant fails and retries only missing items',
    () =>
      withStage((stage) =>
        Effect.gen(function* isolatedHandoff() {
          const [a = '', b = ''] = [yield* stage.uuid, yield* stage.uuid].toSorted();
          const first = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: a });
          const second = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 100, tenantId: b });
          const next = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          yield* stage.admin
            .unsafe(`alter table core.access_change_items add constraint simulate_outage check (tenant_id <> '${a}')`)
            .pipe(Effect.orDie);
          const partial = yield* publish(stage, next);
          expect(partial.incompleteTenants).toEqual([a]);
          expect(partial.recordedItems).toBe(1);
          const pending = yield* publish(stage, next, 'refuse', { check: true });
          expect(pending.incompleteTenants).toEqual([a]);
          expect(pending.recordedItems).toBe(0);
          expect((yield* Effect.flip(viewOf(stage, first))).code).toBe('access_changes_command_unavailable');
          expect((yield* viewOf(stage, second)).items).toHaveLength(1);
          expect(yield* gateOutcome(stage, first, PARTY_READ)).toBe('ALLOWED');
          expect(yield* gateOutcome(stage, first, NOTE_ADD)).toBe('DENIED');
          yield* stage.admin
            .unsafe('alter table core.access_change_items drop constraint simulate_outage')
            .pipe(Effect.orDie);
          const retries = yield* Effect.all([publish(stage, next), publish(stage, next)], { concurrency: 2 });
          expect(retries.map(({ recordedItems }) => recordedItems).toSorted((left, right) => left - right)).toEqual([
            0, 1,
          ]);
          expect((yield* viewOf(stage, first)).items).toHaveLength(1);
          expect((yield* viewOf(stage, second)).items).toHaveLength(1);
        }),
      ),
    { timeout: 120_000 },
  );

  suite.effect(
    'finishes a publication whose process was killed between two tenants, recording each item once',
    () =>
      withStage((stage) =>
        Effect.gen(function* killedPublisher() {
          // Tenants are planned in id order, so the second one is the one the run is stopped at.
          const [firstId = '', secondId = ''] = [yield* stage.uuid, yield* stage.uuid].toSorted();
          const first = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 0, tenantId: firstId });
          const second = yield* bootstrapTenant(stage, FIRST_BUILD, { offset: 100, tenantId: secondId });
          const nextBuild = composition([shellRead, partyRead, partyChange, tagChange, noteAdd]);
          const store = yield* storeOf(stage);
          const items = (tenantId: string) =>
            stage.admin.unsafe<{ readonly capability_key: string }>(
              `select capability_key from core.access_change_items where tenant_id = '${tenantId}' order by 1`,
            );
          yield* killPublisherAtTenant(stage, nextBuild, secondId);

          // The release and the first tenant's items stand; the second tenant has nothing and nothing was granted.
          expect(yield* store.loadReleaseHistory()).toHaveLength(2);
          expect(yield* items(first.tenantId)).toEqual([{ capability_key: NOTE_ADD }]);
          expect(yield* items(second.tenantId)).toEqual([]);
          expect((yield* Effect.flip(viewOf(stage, second))).code).toBe('access_changes_command_unavailable');
          expect(yield* gateOutcome(stage, first, NOTE_ADD)).toBe('DENIED');

          const rerun = yield* runPublishCommand(stage, nextBuild, ['--application-live']);
          expect([rerun.status, printedBy(rerun)]).toEqual([0, expect.stringContaining('unchanged')]);
          expect(printedBy(rerun)).toContain('newItems=1');
          expect(printedBy(rerun)).toContain('[release-full-access] 2 Tenant(s) follow release');
          expect(yield* store.loadReleaseHistory()).toHaveLength(2);
          expect(yield* items(first.tenantId)).toEqual([{ capability_key: NOTE_ADD }]);
          expect(yield* items(second.tenantId)).toEqual([{ capability_key: NOTE_ADD }]);
          expect(yield* gateOutcome(stage, second, NOTE_ADD)).toBe('ALLOWED');
        }),
      ),
    { timeout: 120_000 },
  );
});
