import { v1 } from '@authzed/authzed-node';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { sha256 } from '@noble/hashes/sha2.js';
import { Cause, Context, Deferred, DateTime, Effect, Exit, Fiber, Layer, Option, Ref, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { Scope } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { spiceDbTransport } from '#spicedb-transport';
import { TenantAccessBootstrap, TenantAccessBootstrapLive } from '../../src/access/bootstrap/index.ts';
import { AccessChangesStoreLive } from '../../src/access/changes/persistence/drizzle-store.ts';
import { AccessChangesStore } from '../../src/access/changes/persistence/store.ts';
import type { AccessChangesStoreService } from '../../src/access/changes/persistence/store.ts';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '../../src/access/compiler/spice-db-compiler.ts';
import { assignmentObjectId, objectTypeOf } from '../../src/access/compiler/object-id.ts';
import { DecisionCheck } from '../../src/access/decision/engine.ts';
import { withOptional } from '../../src/access/decision/optional.ts';
import { makeSpiceDbDecisionCheckPort } from '../../src/access/decision/spicedb-check-port.ts';
import { AccessDecisionLive } from '../../src/access/enforcement/service.ts';
import { AccessDecisionGate } from '../../src/access/enforcement/contract.ts';
import type { GateInput } from '../../src/access/enforcement/contract.ts';
import type { AccessDecision } from '../../src/access/decision/contract.ts';
import { OwnerAuthorizationOverlay } from '../../src/access/enforcement/owner-overlay.ts';
import type { OwnerAccessFacts } from '../../src/access/enforcement/owner-overlay.ts';
import { LegalEntityIdSchema, ModuleKeySchema, RecordKeySchema, TenantIdSchema } from '../../src/access/ids.ts';
import type { TenantId } from '../../src/access/ids.ts';
import { AccessCatalogSnapshotWriterLive } from '../../src/access/intent/catalog-snapshot-writer.ts';
import { AccessMembershipStoreLive } from '../../src/access/intent/memberships.ts';
import { AccessProjectionCompiler } from '../../src/access/intent/projection-compiler.ts';
import { AccessProjectionWriter, AccessProjectionWriterLive } from '../../src/access/intent/projection-writer.ts';
import { TenantIntentLoaderLive } from '../../src/access/intent/tenant-intent-loader.ts';
import { AccessWriteJournalStoreLive } from '../../src/access/lifecycle/persistence/journal-store.ts';
import {
  AccessDecisionLogLive,
  AccessEnforcementPortsLive,
  AccessIntentLive,
  AccessPrincipalKindSourceLive,
  LegalEntityCandidatesLive,
} from '../../src/actions/runtime-wiring.ts';
import {
  ActionAlreadyCommitted,
  ActionPermissionCheckError,
  ActionPermissionDenied,
} from '../../src/actions/errors.ts';
import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import type { ActionRuntimeService } from '../../src/actions/runtime.ts';
import { decodeAccessDeclarationOrThrow } from '../../src/authorization/access-declaration.ts';
import type { AccessCatalogModule } from '../../src/authorization/access-declaration.ts';
import { CoreDatabase } from '../../src/db/client.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { coreRelations } from '../../src/db/schema.ts';
import type { CoreDatabaseExecutor } from '../../src/db/types.ts';
import type { TrustedPrincipalContext } from '../../src/actions/principal-context.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { assetCurrentRead } from '../../src/generated-reads/asset-current.ts';
import { assetDownloadRead } from '../../src/generated-reads/asset-download.ts';
import { assetMetadataRead } from '../../src/generated-reads/asset-metadata.ts';
import { streamMediaObject } from '../../src/media/byte-stream.ts';
import { MediaDownloadSource } from '../../src/media/download-contract.ts';
import { MediaDownloadAborted, streamConfirmedBytes } from '../../src/media/download.ts';
import {
  MediaAssetNotFound,
  MediaContentErased,
  MediaForbidden,
  MediaIntegrityFailed,
  MediaNotReady,
  MediaUnavailable,
} from '../../src/media/errors.ts';
import { MediaIntegrityRecorder, integrityRecordRequest } from '../../src/media/integrity-recorder.ts';
import { ProvenMediaIntegrityFinding } from '../../src/media/integrity-contract.ts';
import { MediaRestoreHold, makeMediaRestoreHold, parseRestoreHold } from '../../src/media/restore-hold.ts';
import { releasedMediaRestoreHold } from '../../src/testing/media-restore-hold.ts';
import { ObjectStorage, ObjectStorageNetworkError } from '../../src/media/object-storage.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import { StoredMediaObjectVerification, verifyStoredMediaObject } from '../../src/media/verification.ts';
import { MediaIntegrityFindingSchema } from '../../src/media/verified-read.ts';
import type { MediaIntegrityFinding, MediaVerifiableAsset } from '../../src/media/verified-read.ts';
import { changeDocumentLinkAction } from '../../src/modules/actions/change-document-link.action.ts';
import { confirmAssetAction } from '../../src/modules/actions/confirm-asset.action.ts';
import { recordAssetIntegrityFailureAction } from '../../src/modules/actions/record-asset-integrity-failure.action.ts';
import { renameDisplayFilenameAction } from '../../src/modules/actions/rename-display-filename.action.ts';
import { recordAssetDisposalOutcomeAction } from '../../src/modules/actions/record-asset-disposal-outcome.action.ts';
import { requestAssetDisposalAction } from '../../src/modules/actions/request-asset-disposal.action.ts';
import { uploadAssetAction } from '../../src/modules/actions/upload-asset.action.ts';
import { defineSystemModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { bindLiveAccessGate } from '../../src/operations/access-gate.ts';
import type { BoundAccessGate } from '../../src/operations/access-gate.ts';
import { loadSpiceDbConfig, parseSpiceDbConfig } from '../../src/permissions/config.ts';
import { newSpiceDbGrpcClient } from '../../src/permissions/spicedb-grpc-rpc.ts';
import { ONTOS_SPICEDB_SCHEMA } from '../../src/permissions/schema.ts';
import { MediaAssetRefSchema } from '../../src/resources/media-asset.ts';
import { ReadHandlerNotFound, ReadPermissionDenied, ReadPermissionUnavailable } from '../../src/reads/errors.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import type { ReadRuntimeService } from '../../src/reads/runtime.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import type { InMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import {
  ScenarioTemplate,
  cloneDatabase,
  createTemplateDatabase,
  dropDatabase,
  replacedDatabase,
} from '../support/access-scenarios/database.ts';
import {
  insertAssignment,
  insertMembership,
  insertRoleWithCells,
  legalEntityScopeIdOf,
  scenarioOf,
  scopeOf,
  seedTenantRows,
  tenantScopeIdOf,
} from '../support/access-scenarios/scenario.ts';
import type { AccessScenario } from '../support/access-scenarios/scenario.ts';
import { openActionRuntimeOptions } from '../support/action-runtime-options.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';
import { openModuleStateGate } from '../support/open-module-state-gate.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

/*
 * The single Core/SpiceDB gate over every Core Media capability that exists, proven against a REAL SpiceDB and a
 * REAL PostgreSQL (lane d20-08). Each case runs the real Action and Read definitions through the real runtimes,
 * the real access seam (AccessDecisionLive over AccessEnforcementPortsLive and the tenant intent loader), and a
 * database of its own cloned beside the integration environment's. No scripted gate is installed: the answer
 * comes from the engine, through the seam, into the runner, and a refused request leaves the handler's effect
 * (a row, a name, a status) untouched. The provider is the in-memory double, never storage proof.
 *
 * Grants here are fixtures written into a throwaway database; nothing ships a default grant.
 */

const uid = (value: number) => `00000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;

const OWNER = uid(2);
const PLAIN = uid(3);
const ADMIN_ONLY = uid(4);
const AGENT = uid(8);
const COMPANY_A = uid(5);
const COMPANY_B = uid(6);
const FOREIGN_OWNER = uid(9);
const UPLOAD_HOLDER = uid(10);
const CONFIRM_HOLDER = uid(11);
const METADATA_HOLDER = uid(12);
const RENAME_HOLDER = uid(13);
const PROPOSE_HOLDER = uid(14);
const INTEGRITY_HOLDER = uid(15);
const DOWNLOAD_HOLDER = uid(16);
const OTHER_DOWNLOAD_HOLDER = uid(17);
const CURRENT_HOLDER = uid(18);
const DISPOSE_HOLDER = uid(19);
const SYSTEM_MACHINE = uid(20);
const INTEGRATION_MACHINE = uid(21);
const IMPORT_MACHINE = uid(22);

const UPLOAD = 'core.media.asset.upload';
const CONFIRM = 'core.media.asset.confirm';
const METADATA = 'core.media.asset-metadata.read';
const RENAME = 'core.media.display-filename.rename';
const INTEGRITY = 'core.media.asset-integrity.fail';
const DOWNLOAD = 'core.media.asset-download.read';
const CURRENT = 'core.media.asset-current.read';
const INGEST = 'core.media.ingest';
const INTEGRITY_WORKLOAD = 'core.media.integrity';
const DOCUMENT_OWNER_WORKLOAD = 'core.media.catalog-document-download';
const LINK = 'core.media.document-link.change';
const DISPOSE = 'core.media.asset.dispose';
const RECORD_DISPOSAL = 'core.media.asset.disposal.record';
/** What disposing takes: the request's capability and the one that records its outcome. */
const DISPOSER = [DISPOSE, RECORD_DISPOSAL];

/** The catalog a bootstrap releases: the real Core Media declarations, taken from the real descriptors. */
const mediaModules: readonly AccessCatalogModule[] = [
  {
    descriptors: [
      uploadAssetAction.descriptor,
      confirmAssetAction.descriptor,
      renameDisplayFilenameAction.descriptor,
      recordAssetIntegrityFailureAction.descriptor,
      assetMetadataRead.descriptor,
      assetDownloadRead.descriptor,
      assetCurrentRead.descriptor,
      changeDocumentLinkAction.descriptor,
      requestAssetDisposalAction.descriptor,
      recordAssetDisposalOutcomeAction.descriptor,
    ].flatMap((descriptor) =>
      descriptor.accessDeclaration === undefined
        ? []
        : [{ accessDeclaration: descriptor.accessDeclaration, entrypoint: descriptor.entrypoint }],
    ),
    moduleId: 'core.media',
  },
];

const encoder = new TextEncoder();
const content = encoder.encode('the bytes of one governed media asset');
const digestOf = (bytes: Uint8Array) => Hex.encode(sha256(bytes));

const failureOf = <Value, Failure>(exit: Exit.Exit<Value, Failure>): Failure | undefined =>
  Exit.isFailure(exit) ? exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined) : undefined;

/** Whatever typed failure an effect ended with, or none when it succeeded. */
const failedWith = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  Effect.exit(effect).pipe(Effect.map(failureOf));

/** Whether an effect ended as disposed content, and whether it ended as the answer of an asset that is not there. */
const erased = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  failedWith(effect).pipe(Effect.map(Schema.is(MediaContentErased)));
const absent = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  failedWith(effect).pipe(Effect.map(Schema.is(ReadHandlerNotFound)));

/** The refusal an Action ended with, or none when it ran (or failed for another reason). */
const refusalOf = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      const failure = failureOf(exit);
      return Schema.is(ActionPermissionDenied)(failure) || Schema.is(ActionPermissionCheckError)(failure)
        ? failure
        : undefined;
    }),
  );
/** The gate's reason codes of an Action refusal; empty when the effect did not end in a denial. */
const reasonsOfAction = (refusal: ActionPermissionDenied | ActionPermissionCheckError | undefined): readonly string[] =>
  Schema.is(ActionPermissionDenied)(refusal) ? (refusal.reasons ?? []) : [];

const readRefusalOf = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      const failure = failureOf(exit);
      return Schema.is(ReadPermissionDenied)(failure) || Schema.is(ReadPermissionUnavailable)(failure)
        ? failure
        : undefined;
    }),
  );

/** The engine port of a REAL transport whose endpoint refuses connections, with every other port as in production. */
const unreachableEnginePorts = Effect.fn('CoreMediaAuthorizationTest.unreachableEngine')(function* unreachable(
  live: Effect.Success<ReturnType<typeof loadSpiceDbConfig>>,
  rpcEndpoint: string,
) {
  const dead = yield* parseSpiceDbConfig(
    withOptional(
      { SPICEDB_ENDPOINT: rpcEndpoint, SPICEDB_PRESHARED_KEY: live.preSharedKey },
      'SPICEDB_CA_CERT',
      live.caCertificate,
    ),
  ).pipe(Effect.orDie);
  const rpc = yield* Effect.acquireRelease(
    Effect.sync(() => spiceDbTransport.open(dead, 1500)),
    (opened) => Effect.sync(() => opened.close()),
  );
  return Layer.mergeAll(
    AccessIntentLive,
    AccessDecisionLogLive,
    AccessPrincipalKindSourceLive,
    LegalEntityCandidatesLive,
    Layer.succeed(DecisionCheck, makeSpiceDbDecisionCheckPort(rpc)),
  );
});

interface ComposedRuntime {
  readonly bootstrap: (typeof TenantAccessBootstrap)['Service'];
  readonly boundGate: BoundAccessGate;
  readonly changes: AccessChangesStoreService;
  readonly gate: (typeof AccessDecisionGate)['Service'];
  readonly runAction: ActionRuntimeService['runAction'];
  readonly runRead: ReadRuntimeService['runRead'];
  readonly writer: (typeof AccessProjectionWriter)['Service'];
}

type Engine =
  | { readonly kind: 'live' }
  /** A REAL SpiceDB client pointed at an address nothing listens on: a transport failure, not a scripted outcome. */
  | { readonly kind: 'unreachable'; readonly rpcEndpoint: string };

/**
 * The real graph a deployment composes: the seam over the tenant intent loader and the engine port, and the Action
 * and Read runtimes wired to the bound gate. Only the engine port differs between the live and the unreachable
 * runtime, so the same composition answers 503 when the engine cannot be reached.
 */
const buildRuntime = (input: {
  readonly engine: Engine;
  readonly executor: CoreDatabaseExecutor;
}): Effect.Effect<ComposedRuntime, never, SecureRandom.SecureRandom | Scope.Scope> =>
  Effect.gen(function* buildRuntimeEffect() {
    const crypto = yield* SecureRandom.SecureRandom;
    const configuration = yield* loadSpiceDbConfig().pipe(Effect.orDie);
    const compiler = makeAccessProjectionCompiler(makeAccessProjectionTransport(configuration));
    const ownerOverlayFacts = yield* Ref.make<readonly (OwnerAccessFacts | undefined)[]>([]);
    const overlay: (typeof OwnerAuthorizationOverlay)['Service'] = {
      authorize: (_transaction, authorizationInput) =>
        Ref.update(ownerOverlayFacts, (facts) => [...facts, authorizationInput.ownerFacts]).pipe(
          Effect.as('allowed' as const),
        ),
    };
    const core = Layer.succeed(CoreDatabase, { executor: input.executor });
    const platforms = Layer.mergeAll(
      core,
      Layer.succeed(AccessProjectionCompiler, compiler),
      Layer.succeed(OwnerAuthorizationOverlay, overlay),
      NodeServices.layer,
    );
    const intent = TenantIntentLoaderLive.pipe(Layer.provide(platforms));
    const journal = AccessWriteJournalStoreLive.pipe(Layer.provide(platforms));
    const changes = AccessChangesStoreLive.pipe(Layer.provide(platforms));
    const memberships = AccessMembershipStoreLive.pipe(Layer.provide(platforms));
    const stores = Layer.mergeAll(platforms, intent, journal, changes, memberships);
    const catalog = AccessCatalogSnapshotWriterLive.pipe(Layer.provide(stores));
    const writer = AccessProjectionWriterLive.pipe(Layer.provide(stores));
    const bootstrap = TenantAccessBootstrapLive.pipe(Layer.provide(Layer.mergeAll(stores, catalog, writer)));
    const base = Layer.mergeAll(stores, catalog, writer, bootstrap);
    const ports =
      input.engine.kind === 'live'
        ? AccessEnforcementPortsLive
        : yield* unreachableEnginePorts(configuration, input.engine.rpcEndpoint);
    const enforcement = AccessDecisionLive.pipe(Layer.provideMerge(ports), Layer.provide(base));
    const context = yield* Layer.build(Layer.mergeAll(base, enforcement));
    const boundGate = yield* bindLiveAccessGate.pipe(Effect.provideContext(context));
    // Like the Shell host: no owner registration, so every Core Media operation must be a genuine Core one to run.
    const actions = makeActionRuntime(
      { executor: input.executor },
      makeActionRepository(crypto),
      { checkActionPermission: () => Effect.succeed('allowed' as const) },
      testOperationalScopeResolver,
      {
        accessDecision: boundGate,
        moduleEntrypointGateway: openModuleEntrypointGateway,
        moduleStateGate: openModuleStateGate,
        openGovernedTransaction: openActionRuntimeOptions.openGovernedTransaction,
        ownerAuthorizationOverlay: overlay,
        resolveCompositionRevision: () => Effect.succeed('a'.repeat(64)),
      },
    );
    const reads = makeReadRuntime(
      { executor: input.executor },
      openModuleEntrypointGateway,
      testOperationalScopeResolver,
      {
        legalEntities: () => Effect.succeed([]),
        modules: () => Effect.succeed([]),
        resources: () => Effect.succeed([]),
        tenants: () => Effect.succeed([]),
      },
      { accessDecision: boundGate, ownerAuthorizationOverlay: overlay },
    );
    return {
      bootstrap: Context.get(context, TenantAccessBootstrap),
      boundGate,
      changes: Context.get(context, AccessChangesStore),
      gate: Context.get(context, AccessDecisionGate),
      runAction: actions.runAction,
      runRead: reads.runRead,
      writer: Context.get(context, AccessProjectionWriter),
    };
  });

const bootstrapTenant = (
  runtime: ComposedRuntime,
  tenantId: TenantId,
  input: {
    readonly legalEntityIds: readonly string[];
    readonly modules: readonly AccessCatalogModule[];
    readonly principalId: string;
  },
) =>
  scopeOf({ principalId: input.principalId, tenantId }).pipe(
    Effect.flatMap((scope) =>
      runtime.bootstrap.bootstrapTenantAccess({
        legalEntityIds: input.legalEntityIds.map((value) => LegalEntityIdSchema.make(value)),
        modules: input.modules,
        scope,
      }),
    ),
    Effect.orDie,
  );

const buildScenarioTemplate = Effect.gen(function* buildScenarioTemplateEffect() {
  const connections = yield* loadDatabaseConnectionPair();
  const crypto = yield* SecureRandom.SecureRandom;
  const database = `d20_media_template_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  const admin = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 });
  yield* admin.unsafe(`create database "${database}"`);
  yield* Effect.addFinalizer(() => dropDatabase(admin, database));
  yield* Effect.scoped(
    Effect.gen(function* migrateScenarioTemplate() {
      const template = yield* makeTestPgClient(replacedDatabase(connections.admin.connectionString, database), {
        maxConnections: 1,
      });
      yield* createTemplateDatabase(template);
    }),
  );
  return { database };
}).pipe(Effect.orDie);

const nodeServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const suiteLayer = Layer.mergeAll(
  nodeServices,
  Layer.effect(ScenarioTemplate, buildScenarioTemplate).pipe(Layer.provide(nodeServices)),
);

const acquireDatabase = Effect.gen(function* acquireDatabaseEffect() {
  const { database: template } = yield* ScenarioTemplate;
  const connections = yield* loadDatabaseConnectionPair();
  const crypto = yield* SecureRandom.SecureRandom;
  const database = `d20_media_${(yield* crypto.uuidV4()).replaceAll('-', '')}`;
  const admin = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 });
  yield* cloneDatabase(admin, template, database);
  yield* Effect.addFinalizer(() => dropDatabase(admin, database));
  const adminClient = yield* makeTestPgClient(replacedDatabase(connections.admin.connectionString, database), {
    maxConnections: 2,
  });
  const runtimeClient = yield* makeTestPgClient(replacedDatabase(connections.runtime.connectionString, database), {
    maxConnections: 2,
  });
  return { admin: adminClient, runtime: runtimeClient } as const;
}).pipe(Effect.orDie);

interface MediaWorld {
  readonly bootstrapForeign: (input: {
    readonly legalEntityIds: readonly string[];
    readonly principalId: string;
    readonly tenantId: string;
  }) => Effect.Effect<void>;
  readonly dead: ComposedRuntime;
  readonly live: ComposedRuntime;
  readonly scenario: AccessScenario;
  readonly spiceDb: Effect.Success<ReturnType<typeof loadSpiceDbConfig>>;
  readonly storage: InMemoryObjectStorage;
}

const withMediaWorld = <Value, Failure>(
  run: (world: MediaWorld) => Effect.Effect<Value, Failure, SecureRandom.SecureRandom>,
) =>
  Effect.scoped(
    Effect.gen(function* mediaWorld() {
      const configuration = yield* loadSpiceDbConfig().pipe(Effect.orDie);
      const { admin, runtime: runtimeClient } = yield* acquireDatabase;
      const executor = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
      yield* Effect.acquireUseRelease(
        Effect.sync(() => newSpiceDbGrpcClient(configuration)),
        (client) =>
          Effect.tryPromise(() =>
            client.promises.writeSchema(v1.WriteSchemaRequest.create({ schema: ONTOS_SPICEDB_SCHEMA })),
          ).pipe(Effect.orDie),
        (client) => Effect.sync(() => client.close()),
      );
      const live = yield* buildRuntime({ engine: { kind: 'live' }, executor });
      const dead = yield* buildRuntime({ engine: { kind: 'unreachable', rpcEndpoint: '127.0.0.1:1' }, executor });
      const storage = yield* makeInMemoryObjectStorage();
      const crypto = yield* SecureRandom.SecureRandom;
      const tenantId = TenantIdSchema.make(yield* crypto.uuidV4());
      const scenario = scenarioOf({
        admin,
        bootstrap: (input) => bootstrapTenant(live, tenantId, input),
        changes: live.changes,
        gate: (input: GateInput): Effect.Effect<AccessDecision> => live.gate.decide(input),
        ownerOverlayFacts: yield* Ref.make<readonly (OwnerAccessFacts | undefined)[]>([]),
        runAction: live.runAction,
        runActionUnavailable: dead.runAction,
        runRead: live.runRead,
        runReadUnavailable: dead.runRead,
        tenantId,
        unavailableGate: dead.boundGate,
        writer: live.writer,
      });
      return yield* run({
        bootstrapForeign: (input) =>
          seedTenantRows(admin, {
            legalEntityIds: input.legalEntityIds,
            moduleKeys: ['core.media'],
            principals: [{ kind: 'human', principalId: input.principalId }],
            tenantId: input.tenantId,
          }).pipe(
            Effect.andThen(
              bootstrapTenant(live, TenantIdSchema.make(input.tenantId), {
                legalEntityIds: input.legalEntityIds,
                modules: mediaModules,
                principalId: input.principalId,
              }),
            ),
            Effect.asVoid,
          ),
        dead,
        live,
        scenario,
        spiceDb: configuration,
        storage,
      });
    }),
  );

/** One seeded, bootstrapped tenant with a principal of every kind the matrix needs. */
const seedMediaTenant = Effect.fn('CoreMediaAuthorizationTest.seed')(function* seedMediaTenant(
  world: MediaWorld,
  options: { readonly installCoreMedia?: boolean } = {},
) {
  const { scenario } = world;
  yield* scenario.seedTenant({
    legalEntityIds: [COMPANY_A, COMPANY_B],
    moduleKeys: options.installCoreMedia === false ? [] : ['core.media'],
    principals: [
      { kind: 'human', principalId: OWNER },
      { kind: 'human', principalId: PLAIN },
      { kind: 'human', principalId: ADMIN_ONLY },
      { kind: 'agent', principalId: AGENT },
      { kind: 'human', principalId: UPLOAD_HOLDER },
      { kind: 'human', principalId: CONFIRM_HOLDER },
      { kind: 'human', principalId: METADATA_HOLDER },
      { kind: 'human', principalId: RENAME_HOLDER },
      { kind: 'human', principalId: PROPOSE_HOLDER },
      { kind: 'human', principalId: INTEGRITY_HOLDER },
      { kind: 'human', principalId: DOWNLOAD_HOLDER },
      { kind: 'human', principalId: OTHER_DOWNLOAD_HOLDER },
      { kind: 'human', principalId: CURRENT_HOLDER },
      { kind: 'human', principalId: DISPOSE_HOLDER },
      { kind: 'system', principalId: SYSTEM_MACHINE },
      { kind: 'integration', principalId: INTEGRATION_MACHINE },
      { kind: 'service', principalId: IMPORT_MACHINE },
    ],
  });
  const bootstrapped = yield* scenario.bootstrap({
    legalEntityIds: [COMPANY_A, COMPANY_B],
    modules: mediaModules,
    principalId: OWNER,
  });
  const tenantScope = yield* tenantScopeIdOf(scenario.admin, scenario.tenantId);
  return { bootstrapped, tenantScope };
});
type SeededTenant = Effect.Success<ReturnType<typeof seedMediaTenant>>;

const reconcile = (scenario: AccessScenario) =>
  scenario.scopeFor(OWNER).pipe(
    Effect.flatMap((scope) => scenario.writer.reconcileTenant({ scope })),
    Effect.tapError((failure) => Effect.logWarning(`media reconcile refused: ${failure.code} ${failure.reason}`)),
    Effect.orDie,
  );

const BOOTSTRAP_INSTANT = "'1970-01-01T00:00:00Z'::timestamptz";

/** Gives one human exactly the named capabilities as a role of their own, assigned in one scope. */
const grantOnly = Effect.fn('CoreMediaAuthorizationTest.grant')(function* grantOnly(
  world: MediaWorld,
  seeded: SeededTenant,
  input: {
    readonly keys: readonly string[];
    readonly legalEntityId?: string;
    readonly mode?: 'propose' | 'run';
    readonly principalId: string;
    readonly selector?: Parameters<typeof insertRoleWithCells>[2]['selector'];
    readonly slot: number;
  },
) {
  const { scenario } = world;
  const base = 1000 + input.slot * 10;
  const scopeId =
    input.legalEntityId === undefined
      ? seeded.tenantScope
      : yield* legalEntityScopeIdOf(scenario.admin, scenario.tenantId, input.legalEntityId);
  const role = withOptional(
    withOptional(
      withOptional(
        {
          capabilityKeys: input.keys,
          catalogSnapshotId: seeded.bootstrapped.catalogSnapshotId,
          createdBy: OWNER,
          roleId: uid(base),
          roleRevisionId: uid(base + 1),
          scopeId,
        },
        'legalEntityId',
        input.legalEntityId,
      ),
      'mode',
      input.mode,
    ),
    'selector',
    input.selector,
  );
  yield* insertRoleWithCells(scenario.admin, scenario.tenantId, role);
  // A holder is a member of the tenant (and of the company a company role lives in), once.
  for (const memberScope of new Set([seeded.tenantScope, scopeId])) {
    const existing = yield* scenario.admin.unsafe<{ count: string }>(
      `select count(*)::text as count from core.access_memberships
       where tenant_id = $1 and scope_id = $2 and principal_id = $3 and kind = 'member'`,
      [scenario.tenantId, memberScope, input.principalId],
    );
    if (existing[0]?.count === '0') {
      yield* insertMembership(scenario.admin, scenario.tenantId, {
        kind: 'member',
        principalId: input.principalId,
        recordedBy: OWNER,
        scopeId: memberScope,
        validFrom: BOOTSTRAP_INSTANT,
      });
    }
  }
  yield* insertAssignment(scenario.admin, scenario.tenantId, {
    assignedBy: OWNER,
    incarnationId: uid(base + 2),
    principalId: input.principalId,
    roleId: uid(base),
    roleRevisionId: uid(base + 1),
    scopeId,
  });
  return { assignmentId: uid(base + 2), roleId: uid(base), scopeId };
});

/** A member of the tenant who holds no role: the tenant membership is real, so a denial is the missing grant. */
const memberWithoutRole = (
  world: MediaWorld,
  seeded: SeededTenant,
  principalId: string,
  kind: 'access_admin' | 'member' | 'owner',
) =>
  insertMembership(world.scenario.admin, world.scenario.tenantId, {
    kind,
    principalId,
    recordedBy: OWNER,
    scopeId: seeded.tenantScope,
    validFrom: BOOTSTRAP_INSTANT,
  });

/** The carrier a descriptor hands the gate: only what it declares, so a missing declaration stays missing. */
const carrierOf = (descriptor: {
  readonly accessActor?: GateInput['carrier']['accessActor'];
  readonly accessDeclaration?: GateInput['carrier']['accessDeclaration'];
  readonly accessWorkload?: GateInput['carrier']['accessWorkload'];
}): GateInput['carrier'] =>
  withOptional(
    withOptional(
      withOptional({}, 'accessDeclaration', descriptor.accessDeclaration),
      'accessWorkload',
      descriptor.accessWorkload,
    ),
    'accessActor',
    descriptor.accessActor,
  );

const targetOf = (recordKey: string) => ({
  moduleKey: ModuleKeySchema.make('core.media'),
  recordKey: RecordKeySchema.make(recordKey),
});

const DECISION_AT = DateTime.toDateUtc(DateTime.makeUnsafe('2030-01-01T00:00:00Z'));

const transport = (key: string) => ({ correlationId: `d20-${key}`, idempotencyKey: `d20-${key}` });

interface UploadOptions {
  readonly ingestionSource?: 'import' | 'integration' | 'system' | 'user';
  readonly legalEntityId?: string;
  readonly runtime?: 'dead' | 'live';
  readonly savedReply?: 'answer';
}

/** One reserve through the real upload Action. */
const reserve = (world: MediaWorld, principalId: string, key: string, options: UploadOptions = {}) =>
  world.scenario.scopeFor(principalId, options.legalEntityId).pipe(
    Effect.flatMap((principal) =>
      (options.runtime === 'dead' ? world.dead : world.live).runAction(
        withOptional(
          {
            payload: {
              declaredByteSize: content.byteLength,
              declaredContentSha256: digestOf(content),
              displayFilename: 'Brochure.pdf',
              ingestionSource: options.ingestionSource ?? 'user',
              mimeType: 'application/pdf',
            },
            principal,
            registration: uploadAssetAction,
            transport: transport(key),
          },
          'savedReply',
          options.savedReply,
        ),
      ),
    ),
    Effect.provideService(ObjectStorage, world.storage.service),
  );

const displayFilenameOf = (name: string) =>
  Schema.decodeUnknownSync(renameDisplayFilenameAction.descriptor.payloadSchema.fields.displayFilename)(name);

const renameAs = (
  world: MediaWorld,
  principalId: string,
  mediaAssetRef: MediaRef,
  key: string,
  options: { readonly legalEntityId?: string; readonly name?: string; readonly runtime?: 'dead' | 'live' } = {},
) =>
  world.scenario.scopeFor(principalId, options.legalEntityId).pipe(
    Effect.flatMap((principal) =>
      (options.runtime === 'dead' ? world.dead : world.live).runAction({
        payload: {
          displayFilename: displayFilenameOf(options.name ?? 'Renamed.pdf'),
          mediaAssetRef,
        },
        principal,
        registration: renameDisplayFilenameAction,
        transport: transport(key),
      }),
    ),
    Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold),
  );

const readAs = (
  world: MediaWorld,
  principalId: string,
  mediaAssetRef: MediaRef,
  options: { readonly legalEntityId?: string; readonly runtime?: 'dead' | 'live' } = {},
) =>
  world.scenario.scopeFor(principalId, options.legalEntityId).pipe(
    Effect.flatMap((principal) =>
      (options.runtime === 'dead' ? world.dead : world.live).runRead({
        input: { mediaAssetRef },
        principal,
        registration: assetMetadataRead,
        transport: { correlationId: `d20-read-${mediaAssetRef.resourceId}` },
      }),
    ),
    Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold),
  );

type MediaRef = typeof MediaAssetRefSchema.Type;

const refOf = (tenantId: string, mediaAssetId: string): MediaRef =>
  Schema.decodeUnknownSync(MediaAssetRefSchema)({
    moduleId: 'core.media',
    resourceId: mediaAssetId,
    resourceType: 'core.media.asset',
    tenantId,
  });

interface AssetRow {
  readonly display_filename: string;
  readonly ingested_by_principal_id: string | null;
  readonly ingestion_source: string;
  readonly processing_status: string;
}

const rowOf = (world: MediaWorld, mediaAssetId: string, tenantId: string = world.scenario.tenantId) =>
  world.scenario.admin
    .unsafe<AssetRow>(
      `select display_filename, ingested_by_principal_id, ingestion_source, processing_status
       from core.media_assets where tenant_id = $1 and media_asset_id = $2`,
      [tenantId, mediaAssetId],
    )
    .pipe(Effect.map((rows) => rows[0]));

const assetCount = (world: MediaWorld, tenantId: string = world.scenario.tenantId) =>
  world.scenario.admin
    .unsafe<{ count: string }>(`select count(*)::text as count from core.media_assets where tenant_id = $1`, [tenantId])
    .pipe(Effect.map((rows) => Number(rows[0]?.count ?? '0')));

/** An asset row exactly as the upload Actions leave it, so a rename or a read has something to act on. */
const seedAsset = Effect.fn('CoreMediaAuthorizationTest.seedAsset')(function* seedAsset(
  world: MediaWorld,
  options: { readonly ingestedBy?: string; readonly legalEntityId?: string; readonly tenantId?: string } = {},
) {
  const crypto = yield* SecureRandom.SecureRandom;
  const mediaAssetId = yield* crypto.uuidV4();
  const tenantId = options.tenantId ?? world.scenario.tenantId;
  yield* world.scenario.admin.unsafe(
    `insert into core.media_assets (media_asset_id, tenant_id, legal_entity_id, ingestion_source, ingested_by_principal_id, storage_provider,
       storage_key, storage_object_version_ref, display_filename, mime_type, byte_size, content_sha256, sealed_at, processing_status)
     values ($1, $2, $3, 'integration', $4, 'secret-provider', $5, 'secret-version', 'Brochure.pdf', 'application/pdf', 4096, $6, now(), 'ready')`,
    [
      mediaAssetId,
      tenantId,
      options.legalEntityId ?? null,
      options.ingestedBy ?? null,
      deriveMediaStorageKey({ mediaAssetId, tenantId }),
      'b'.repeat(64),
    ],
  );
  return refOf(tenantId, mediaAssetId);
});

/** Stores the reserved bytes through the real byte hop and reads them back: the evidence the confirm Action consumes. */
const storeAndVerify = Effect.fn('CoreMediaAuthorizationTest.storeAndVerify')(function* storeAndVerify(
  world: MediaWorld,
  principalId: string,
  mediaAssetRef: MediaRef,
) {
  const row = yield* world.scenario.admin.unsafe<{
    byte_size: bigint;
    content_sha256: string | null;
    ingested_by_principal_id: string | null;
    mime_type: string;
    processing_status: string;
    sealed_at: Date | null;
    storage_key: string;
    storage_provider: string;
  }>(`select * from core.media_assets where tenant_id = $1 and media_asset_id = $2`, [
    world.scenario.tenantId,
    mediaAssetRef.resourceId,
  ]);
  const [asset] = row;
  if (asset === undefined) {
    return yield* Effect.die('The reserved asset row is missing');
  }
  yield* streamMediaObject({
    asset: {
      byteSize: asset.byte_size,
      contentDisposalRequestedAt: null,
      contentSha256: asset.content_sha256,
      ingestedByPrincipalId: asset.ingested_by_principal_id,
      mimeType: asset.mime_type,
      processingStatus: asset.processing_status,
      sealedAt: asset.sealed_at,
      storageKey: asset.storage_key,
      storageProvider: asset.storage_provider,
    },
    body: Stream.fromIterable([content]),
    principalId,
  }).pipe(Effect.provideService(ObjectStorage, world.storage.service), Effect.orDie);
  return yield* verifyStoredMediaObject({
    expected: { byteSize: Number(asset.byte_size), contentSha256: asset.content_sha256 ?? undefined },
    storageKey: deriveMediaStorageKey({
      mediaAssetId: mediaAssetRef.resourceId,
      tenantId: world.scenario.tenantId,
    }),
    storageProvider: asset.storage_provider,
  }).pipe(Effect.provideService(ObjectStorage, world.storage.service));
});

const confirmAs = (
  world: MediaWorld,
  principalId: string,
  mediaAssetRef: MediaRef,
  verification: Effect.Success<ReturnType<typeof storeAndVerify>>,
  key: string,
  options: { readonly runtime?: 'dead' | 'live' } = {},
) =>
  world.scenario.scopeFor(principalId).pipe(
    Effect.flatMap((principal) =>
      (options.runtime === 'dead' ? world.dead : world.live).runAction({
        payload: { mediaAssetRef },
        principal,
        registration: confirmAssetAction,
        transport: transport(key),
      }),
    ),
    Effect.provideService(StoredMediaObjectVerification, verification),
  );

const statusOfAsset = (world: MediaWorld, ref: MediaRef) =>
  rowOf(world, ref.resourceId).pipe(Effect.map((row) => row?.processing_status));

/** A finding of corruption measured against exactly the identity `seedAsset` gives a row. */
const seededFinding = (tenantId: string, mediaAssetId: string) =>
  Schema.decodeUnknownEffect(MediaIntegrityFindingSchema)({
    observed: { byteSize: 4096, contentSha256: 'c'.repeat(64) },
    providerId: 'secret-provider',
    recorded: { byteSize: 4096, contentSha256: 'b'.repeat(64), versionRef: 'secret-version' },
    storageKey: deriveMediaStorageKey({ mediaAssetId, tenantId }),
  }).pipe(Effect.orDie);

const recordIntegrityAs = (
  world: MediaWorld,
  principalId: string,
  mediaAssetRef: MediaRef,
  key: string,
  options: { readonly runtime?: 'dead' | 'live' } = {},
) =>
  Effect.gen(function* recordIntegrity() {
    const finding = yield* seededFinding(mediaAssetRef.tenantId, mediaAssetRef.resourceId);
    const principal = yield* world.scenario.scopeFor(principalId);
    return yield* (options.runtime === 'dead' ? world.dead : world.live)
      .runAction({
        payload: { mediaAssetRef },
        principal,
        registration: recordAssetIntegrityFailureAction,
        transport: transport(key),
      })
      .pipe(Effect.provideService(ProvenMediaIntegrityFinding, finding));
  });

/** A recorder that records nothing: the rows that are not about corruption must never reach it. */
const noRecorder: typeof MediaIntegrityRecorder.Service = {
  record: () => Effect.die('No corruption may be recorded here'),
};

/**
 * A provider whose body delivers two slices and then waits for the gate before the last one: a transfer in flight with
 * real timing and no sleep. It reads the real stored object, so only the pacing differs.
 */
const gatedStorage = (inner: ObjectStorageService, gate: Deferred.Deferred<true>): ObjectStorageService => ({
  ...inner,
  get: (key) =>
    inner.get(key).pipe(
      Effect.map((opened) => ({
        ...opened,
        body: Stream.concat(
          Stream.fromIterable([content.slice(0, 12), content.slice(12, 24)]),
          gate.pipe(
            Deferred.await,
            Stream.fromEffect,
            Stream.map(() => content.slice(24)),
          ),
        ),
      })),
    ),
});

/** What a transfer's consumer does with each chunk: keep it and signal that bytes are flowing. */
const receiverOf = (received: Uint8Array[], flowing: Deferred.Deferred<true>) => (chunk: Uint8Array) =>
  Effect.sync(() => received.push(chunk)).pipe(Effect.andThen(Deferred.succeed(flowing, true)));

const documentOf = (tenantId: string, resourceId = 'datasheet-1') =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.document-assignment',
    tenantId,
  }) as const;

/**
 * One download request as the Shell edge runs it: the governed `download` Read first (a fresh decision), then, only
 * for an allowed request, the verified bytes. It mirrors the host composition exactly, so every refusal below is the
 * real gate's and the real runtime's.
 */
const downloadAs = (
  world: MediaWorld,
  principalId: string,
  mediaAssetRef: MediaRef,
  options: {
    /** The document a workload names; `null` names none. A person's download ignores it. */
    readonly document?: string | null;
    readonly legalEntityId?: string;
    readonly recorder?: typeof MediaIntegrityRecorder.Service;
    readonly runtime?: 'dead' | 'live';
    readonly storage?: ObjectStorageService;
    readonly tenantScopeOf?: string;
  } = {},
) =>
  Effect.gen(function* download() {
    const principal = yield* world.scenario.scopeFor(principalId, options.legalEntityId);
    let offered = Option.none<MediaVerifiableAsset>();
    const authorization = yield* (options.runtime === 'dead' ? world.dead : world.live)
      .runRead({
        input:
          options.document === null
            ? { mediaAssetRef }
            : { documentRef: documentOf(mediaAssetRef.tenantId, options.document), mediaAssetRef },
        principal,
        registration: assetDownloadRead,
        transport: { correlationId: `d20-download-${mediaAssetRef.resourceId}` },
      })
      .pipe(
        Effect.provideService(MediaDownloadSource, {
          offer: (asset) =>
            Effect.sync(() => {
              offered = Option.some(asset);
            }),
        }),
        Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold),
      );
    if (Option.isNone(offered)) {
      return yield* Effect.die('The download Read offered no stored object');
    }
    return yield* streamConfirmedBytes(offered.value, authorization).pipe(
      Effect.provideService(ObjectStorage, options.storage ?? world.storage.service),
      Effect.provideService(MediaIntegrityRecorder, options.recorder ?? noRecorder),
    );
  });

const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** Which Catalog document one asset is, or no longer is: the real document link Action as one principal. */
const linkAs = (
  world: MediaWorld,
  principalId: string,
  mediaAssetRef: MediaRef,
  change: 'END' | 'LINK' | 'RECOVER_RESTRICTION',
  key: string,
  document: { readonly resourceId?: string; readonly tenantId?: string } = {},
  hold: typeof MediaRestoreHold.Service = releasedMediaRestoreHold,
) =>
  world.scenario.scopeFor(principalId).pipe(
    Effect.flatMap((principal) =>
      world.live.runAction({
        payload: {
          change,
          documentRef: documentOf(document.tenantId ?? mediaAssetRef.tenantId, document.resourceId),
          mediaAssetRef,
        },
        principal,
        registration: changeDocumentLinkAction,
        transport: transport(key),
      }),
    ),
    Effect.provideService(MediaRestoreHold, hold),
  );

/** One disposal request through the real Action, with a decision that no blocker stands against. */
const disposeAs = (
  world: MediaWorld,
  principalId: string,
  mediaAssetRef: MediaRef,
  key: string,
  options: { readonly intent?: 'propose'; readonly legalEntityId?: string } = {},
) =>
  world.scenario.scopeFor(principalId, options.legalEntityId).pipe(
    Effect.flatMap((principal) =>
      world.live.runAction({
        payload: {
          decision: {
            blockerAssessment: { assessedByRef: 'assessment-1', blockers: [] },
            decisionRef: 'privacy-decision-1',
            decisionRevision: 1,
            disposition: 'DELETE',
          },
          mediaAssetRef,
        },
        principal,
        registration: requestAssetDisposalAction,
        transport: withOptional(transport(key), 'intent', options.intent),
      }),
    ),
  );

const disposalCount = (world: MediaWorld) =>
  world.scenario.admin
    .unsafe<{ count: string }>(
      `select (select count(*) from core.media_asset_disposals where tenant_id = $1)
            + (select count(*) from core.media_assets
                where tenant_id = $1 and content_disposal_requested_at is not null) as count`,
      [world.scenario.tenantId],
    )
    .pipe(Effect.map((rows) => Number(rows[0]?.count ?? '-1')));

const activeLinkCount = (world: MediaWorld, ref: MediaRef) =>
  world.scenario.admin
    .unsafe<{ count: string }>(
      `select count(*)::text as count from core.media_links
       where tenant_id = $1 and media_asset_id = $2 and deleted_at is null`,
      [world.scenario.tenantId, ref.resourceId],
    )
    .pipe(Effect.map((rows) => Number(rows[0]?.count ?? '0')));

/**
 * The Current V1 owner read (#1443) through the real runtime as one principal: one governed call for a whole set of
 * refs. The provider is the in-memory double unless the case injects another, and the call reads no byte.
 */
/** The requester's scope with the calling module sealed beside it, exactly as the gateway verifier seals it (D4). */
const relayedBy = <Requester extends TrustedPrincipalContext>(requester: Requester, appId: string): Requester =>
  trustVerifiedGatewayPrincipalContext(requester, 'a'.repeat(64), undefined, {
    appId,
    buildMarker: `${appId}-build`,
    principalId: uid(7777),
  });

const currentAs = (
  world: MediaWorld,
  principalId: string,
  mediaAssetRefs: readonly [MediaRef, ...MediaRef[]],
  options: {
    readonly legalEntityId?: string;
    readonly runtime?: 'dead' | 'live';
    readonly storage?: ObjectStorageService;
  } = {},
) =>
  world.scenario.scopeFor(principalId, options.legalEntityId).pipe(
    Effect.flatMap((principal) =>
      (options.runtime === 'dead' ? world.dead : world.live).runRead({
        input: { mediaAssetRefs },
        principal,
        registration: assetCurrentRead,
        transport: { correlationId: `d20-current-${mediaAssetRefs[0].resourceId}` },
      }),
    ),
    Effect.provideService(ObjectStorage, options.storage ?? world.storage.service),
    Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold),
  );

/** The whole body of a download, collected, and whether it ended cleanly. */
const bodyOf = (download: Effect.Success<ReturnType<typeof downloadAs>>) =>
  download.body.pipe(
    Stream.runCollect,
    Effect.exit,
    Effect.map((exit) => (Exit.isSuccess(exit) ? Buffer.concat(exit.value) : exit)),
  );

/** A ready asset whose bytes really are in the provider: reserved, stored and confirmed through the real Actions. */
const readyWithBytes = Effect.fn('CoreMediaAuthorizationTest.readyWithBytes')(function* readyWithBytes(
  world: MediaWorld,
  key: string,
) {
  const reserved = yield* reserve(world, OWNER, `${key}-reserve`);
  const verification = yield* storeAndVerify(world, OWNER, reserved.mediaAssetRef);
  yield* confirmAs(world, OWNER, reserved.mediaAssetRef, verification, `${key}-confirm`);
  return reserved.mediaAssetRef;
});

const providerCalls = (world: MediaWorld) => world.storage.calls.pipe(Effect.map((calls) => calls.length));

/** The decision events a download left: one row per request, kind `download`, only metadata. */
const downloadEventCount = (world: MediaWorld, ref: MediaRef) =>
  world.scenario.admin
    .unsafe<{ count: string }>(
      `select count(*)::text as count from core.data_access_events
       where tenant_id = $1 and access_kind = 'download' and target_resource_id = $2`,
      [world.scenario.tenantId, ref.resourceId],
    )
    .pipe(Effect.map((rows) => Number(rows[0]?.count ?? '0')));

/** The recorder of the host: proven corruption goes to the integrity Action under the bound integrity workload. */
const integrityRecorderOf = (world: MediaWorld) =>
  world.scenario.scopeFor(SYSTEM_MACHINE).pipe(
    Effect.map((principal): typeof MediaIntegrityRecorder.Service => ({
      record: (finding: MediaIntegrityFinding, mediaAssetRef) =>
        world.live
          .runAction({
            ...integrityRecordRequest(finding, mediaAssetRef),
            principal,
            registration: recordAssetIntegrityFailureAction,
          })
          .pipe(Effect.provideService(ProvenMediaIntegrityFinding, finding), Effect.orDie, Effect.asVoid),
    })),
  );

/**
 * The result of one operation of the matrix: did the handler run, and if not, was the stop the gate's own refusal.
 * An Action's refusal carries the gate's reason codes; a read's refusal is the typed denial without them.
 */
interface Attempt {
  readonly gateRefused: boolean;
  readonly ran: boolean;
  readonly reasons: readonly string[];
}

/** Which operations of one round ran their handler. */
const ranOf = (attempts: Readonly<Record<string, Attempt>>) =>
  Object.fromEntries(Object.entries(attempts).map(([operation, attempt]) => [operation, attempt.ran]));

const attemptOf = <Value, Failure>(effect: Effect.Effect<Value, Failure>): Effect.Effect<Attempt> =>
  Effect.exit(effect).pipe(
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) {
        return { gateRefused: false, ran: true, reasons: [] };
      }
      const failure = failureOf(exit);
      if (Schema.is(ActionPermissionDenied)(failure)) {
        return { gateRefused: true, ran: false, reasons: failure.reasons ?? [] };
      }
      return { gateRefused: Schema.is(ReadPermissionDenied)(failure), ran: false, reasons: [] };
    }),
  );

it.layer(suiteLayer, { excludeTestServices: true })(
  'core media authorization against SpiceDB and PostgreSQL',
  (suite) => {
    suite.effect(
      'upload, confirm, metadata read and rename are separate permissions: the holder of one runs it and is refused the other three, and a member, an admin and an owner without a role are refused each',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* separateCapabilities() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [UPLOAD], principalId: UPLOAD_HOLDER, slot: 1 });
            yield* grantOnly(world, seeded, { keys: [CONFIRM], principalId: CONFIRM_HOLDER, slot: 2 });
            yield* grantOnly(world, seeded, { keys: [METADATA], principalId: METADATA_HOLDER, slot: 3 });
            yield* grantOnly(world, seeded, { keys: [RENAME], principalId: RENAME_HOLDER, slot: 4 });
            yield* memberWithoutRole(world, seeded, PLAIN, 'member');
            // Administration is structural: an owner of the tenant and an access admin of a company still hold no use
            // of any capability without a role.
            yield* memberWithoutRole(world, seeded, ADMIN_ONLY, 'member');
            yield* memberWithoutRole(world, seeded, ADMIN_ONLY, 'owner');
            yield* insertMembership(scenario.admin, scenario.tenantId, {
              kind: 'access_admin',
              principalId: ADMIN_ONLY,
              recordedBy: OWNER,
              scopeId: yield* legalEntityScopeIdOf(scenario.admin, scenario.tenantId, COMPANY_A),
              validFrom: BOOTSTRAP_INSTANT,
            });
            yield* reconcile(scenario);

            // The owner reserves and stores one file for the confirm cases, and one ready asset serves the read and rename.
            const reserved = yield* reserve(world, OWNER, 'owner-reserve');
            const verification = yield* storeAndVerify(world, OWNER, reserved.mediaAssetRef);
            const readyRef = yield* seedAsset(world);

            const attempts = (principalId: string) => {
              const stamp = principalId.slice(-2);
              return {
                confirm: attemptOf(
                  confirmAs(world, principalId, reserved.mediaAssetRef, verification, `confirm-${stamp}`),
                ),
                metadata: attemptOf(readAs(world, principalId, readyRef)),
                rename: attemptOf(
                  renameAs(world, principalId, readyRef, `rename-${stamp}`, { name: `By-${stamp}.pdf` }),
                ),
                upload: attemptOf(reserve(world, principalId, `upload-${stamp}`)),
              };
            };
            const matrix = [
              { holds: 'none', principalId: PLAIN },
              { holds: 'none', principalId: ADMIN_ONLY },
              { holds: 'upload', principalId: UPLOAD_HOLDER },
              { holds: 'metadata', principalId: METADATA_HOLDER },
              { holds: 'rename', principalId: RENAME_HOLDER },
              // The confirm holder goes last: its confirm is the one that moves the file to ready.
              { holds: 'confirm', principalId: CONFIRM_HOLDER },
            ] as const;
            const before = yield* assetCount(world);
            let allowedUploads = 0;
            for (const { holds, principalId } of matrix) {
              const asked = attempts(principalId);
              for (const operation of ['upload', 'confirm', 'metadata', 'rename'] as const) {
                const attempt = yield* asked[operation];
                expect(attempt.ran, `${principalId.slice(-2)} ${operation}`).toBe(holds === operation);
                if (holds !== operation) {
                  // The stop is the gate's own refusal, never a handler failure; an Action names the missing grant.
                  expect(attempt.gateRefused, `${principalId.slice(-2)} ${operation}`).toBe(true);
                  if (operation !== 'metadata') {
                    expect(attempt.reasons, `${principalId.slice(-2)} ${operation}`).toContain(
                      'deny.insufficient_grant',
                    );
                  }
                } else if (operation === 'upload') {
                  allowedUploads += 1;
                }
              }
            }
            // Only the allowed upload reserved a row; every refused one left no asset behind.
            expect(yield* assetCount(world)).toBe(before + allowedUploads);
            // Only the rename holder's rename ran, and only the confirm holder's confirm moved the file.
            expect((yield* rowOf(world, readyRef.resourceId))?.display_filename).toBe(
              `By-${RENAME_HOLDER.slice(-2)}.pdf`,
            );
            expect((yield* rowOf(world, reserved.mediaAssetRef.resourceId))?.processing_status).toBe('ready');
          }),
        ),
    );

    suite.effect(
      'the bootstrapped owner may upload, confirm, read metadata and rename: a whole upload runs end to end',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* ownerRunsAll() {
            yield* seedMediaTenant(world);
            const reserved = yield* reserve(world, OWNER, 'happy-reserve');
            expect(reserved.processingStatus).toBe('uploaded');
            const verification = yield* storeAndVerify(world, OWNER, reserved.mediaAssetRef);
            const confirmed = yield* confirmAs(world, OWNER, reserved.mediaAssetRef, verification, 'happy-confirm');
            expect(confirmed.processingStatus).toBe('ready');
            const metadata = yield* readAs(world, OWNER, reserved.mediaAssetRef);
            expect(metadata).toMatchObject({ displayFilename: 'Brochure.pdf', processingStatus: 'ready' });
            yield* renameAs(world, OWNER, reserved.mediaAssetRef, 'happy-rename', { name: 'Final.pdf' });
            expect((yield* rowOf(world, reserved.mediaAssetRef.resourceId))?.display_filename).toBe('Final.pdf');
          }),
        ),
    );

    suite.effect('a rename that may only be proposed needs approval and never runs, while a run grant does', () =>
      withMediaWorld((world) =>
        Effect.gen(function* needsApproval() {
          const seeded = yield* seedMediaTenant(world);
          yield* grantOnly(world, seeded, { keys: [RENAME], mode: 'propose', principalId: PROPOSE_HOLDER, slot: 5 });
          yield* grantOnly(world, seeded, { keys: [RENAME], principalId: RENAME_HOLDER, slot: 6 });
          yield* reconcile(world.scenario);
          const ref = yield* seedAsset(world);
          const refusal = yield* refusalOf(
            renameAs(world, PROPOSE_HOLDER, ref, 'propose-rename', { name: 'Parked.pdf' }),
          );
          expect(Schema.is(ActionPermissionDenied)(refusal) ? refusal.code : undefined).toBe(
            'action_approval_required',
          );
          expect((yield* rowOf(world, ref.resourceId))?.display_filename).toBe('Brochure.pdf');
          // The negative control: a run grant for the very same Action runs it.
          yield* renameAs(world, RENAME_HOLDER, ref, 'run-rename', { name: 'Run.pdf' });
          expect((yield* rowOf(world, ref.resourceId))?.display_filename).toBe('Run.pdf');
        }),
      ),
    );

    suite.effect(
      'an engine that cannot be reached stops upload, confirm, rename and the metadata read: a retryable refusal, no handler effect, and the same grants run on the live engine',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* engineUnavailable() {
            yield* seedMediaTenant(world);
            const reserved = yield* reserve(world, OWNER, 'unavailable-prepare');
            const verification = yield* storeAndVerify(world, OWNER, reserved.mediaAssetRef);
            const readyRef = yield* seedAsset(world);
            const before = yield* assetCount(world);

            const upload = yield* refusalOf(reserve(world, OWNER, 'unavailable-upload', { runtime: 'dead' }));
            const confirm = yield* refusalOf(
              confirmAs(world, OWNER, reserved.mediaAssetRef, verification, 'unavailable-confirm', { runtime: 'dead' }),
            );
            const rename = yield* refusalOf(
              renameAs(world, OWNER, readyRef, 'unavailable-rename', { runtime: 'dead' }),
            );
            const read = yield* readRefusalOf(readAs(world, OWNER, readyRef, { runtime: 'dead' }));
            for (const refusal of [upload, confirm, rename]) {
              expect(Schema.is(ActionPermissionCheckError)(refusal)).toBe(true);
            }
            expect(Schema.is(ReadPermissionUnavailable)(read)).toBe(true);
            // Nothing moved: no row, no new status, no new name.
            expect(yield* assetCount(world)).toBe(before);
            expect((yield* rowOf(world, reserved.mediaAssetRef.resourceId))?.processing_status).toBe('uploaded');
            expect((yield* rowOf(world, readyRef.resourceId))?.display_filename).toBe('Brochure.pdf');
            const decision = yield* world.dead.boundGate.decide({
              carrier: carrierOf(renameDisplayFilenameAction.descriptor),
              legalEntityScope: 'optional',
              now: DECISION_AT,
              scope: yield* world.scenario.scopeFor(OWNER),
              target: targetOf(readyRef.resourceId),
            });
            expect(decision.outcome).toBe('UNAVAILABLE');

            // The negative control: the same owner on the live engine runs each of them.
            yield* reserve(world, OWNER, 'unavailable-upload-live');
            yield* confirmAs(world, OWNER, reserved.mediaAssetRef, verification, 'unavailable-confirm-live');
            yield* renameAs(world, OWNER, readyRef, 'unavailable-rename-live', { name: 'Live.pdf' });
            expect(yield* readAs(world, OWNER, readyRef)).toMatchObject({ displayFilename: 'Live.pdf' });

            // A machine is stopped too while the engine is unreachable, bound or not: the outage is never an allow.
            const beforeMachine = yield* assetCount(world);
            const unbound = yield* refusalOf(
              reserve(world, INTEGRATION_MACHINE, 'machine-dead-unbound', { runtime: 'dead' }),
            );
            expect(Schema.is(ActionPermissionCheckError)(unbound)).toBe(true);
            expect(yield* assetCount(world)).toBe(beforeMachine);
            yield* world.scenario.bindWorkload({ principalId: INTEGRATION_MACHINE, workloadKey: INGEST });
            const boundDead = yield* Effect.exit(
              reserve(world, INTEGRATION_MACHINE, 'machine-dead-bound', { runtime: 'dead' }),
            );
            expect(Schema.is(ActionPermissionCheckError)(failureOf(boundDead))).toBe(true);
            expect(yield* assetCount(world)).toBe(beforeMachine);
          }),
        ),
    );

    suite.effect(
      'a missing declaration, an entry the tenant release never published and a missing installation row are not allows',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* notAnAllow() {
            yield* seedMediaTenant(world);
            const { scenario } = world;
            const ref = yield* seedAsset(world);

            // A protected entrypoint that reached the gate with no carrier at all is refused by the seam itself.
            const missing = yield* scenario.decide({ carrier: {}, legalEntityScope: 'optional', principalId: OWNER });
            expect(missing.outcome).toBe('DENIED');
            expect(missing.reasons.map(({ code }) => code)).toContain('deny.declaration_missing');

            // A well-formed declaration whose capability no release published gives even the full-access owner nothing.
            const unreleasedEntrypoint = defineSystemModuleEntrypoint({
              access: 'read',
              authorization: { kind: 'protected' },
              entrypointKey: 'core.media.api.asset-unreleased',
              moduleKey: 'core.media',
              role: 'api',
            });
            const unreleased = decodeAccessDeclarationOrThrow(
              {
                key: 'core.media.asset-unreleased.read',
                kind: 'read',
                modes: ['run'],
                placement: { group: 'media', level: 'basic' },
                risk: 'routine',
                selectors: ['all'],
              },
              unreleasedEntrypoint,
            );
            const unreleasedDecision = yield* world.live.gate.decide({
              carrier: { accessDeclaration: unreleased },
              legalEntityScope: 'optional',
              now: DECISION_AT,
              scope: yield* scenario.scopeFor(OWNER),
              target: targetOf(ref.resourceId),
            });
            expect(unreleasedDecision.outcome).toBe('DENIED');

            // The negative control: the declarations that were released do allow the owner.
            const released = yield* scenario.decide({
              carrier: carrierOf(uploadAssetAction.descriptor),
              legalEntityScope: 'optional',
              principalId: OWNER,
            });
            expect(released.outcome).toBe('ALLOWED');

            // Ending the tenant's core.media installation stops upload, confirm, metadata read and rename for the very
            // owner who held them.
            const reservedBefore = yield* reserve(world, OWNER, 'inst-reserve-live');
            const confirmVerification = yield* storeAndVerify(world, OWNER, reservedBefore.mediaAssetRef);
            yield* scenario.admin.unsafe(
              `update core.tenant_module_states set state = 'suspended', updated_at = now()
             where tenant_id = $1 and module_key = 'core.media'`,
              [scenario.tenantId],
            );
            yield* reconcile(scenario);
            const uploadCount = yield* assetCount(world);
            const refused = {
              confirm: yield* attemptOf(
                confirmAs(world, OWNER, reservedBefore.mediaAssetRef, confirmVerification, 'inst-confirm'),
              ),
              metadata: yield* attemptOf(readAs(world, OWNER, ref)),
              rename: yield* attemptOf(renameAs(world, OWNER, ref, 'inst-rename', { name: 'Installed.pdf' })),
              upload: yield* attemptOf(reserve(world, OWNER, 'inst-upload')),
            };
            for (const [operation, attempt] of Object.entries(refused)) {
              expect(attempt.ran, operation).toBe(false);
              expect(attempt.gateRefused, operation).toBe(true);
            }
            expect(yield* assetCount(world)).toBe(uploadCount);
            expect((yield* rowOf(world, ref.resourceId))?.display_filename).toBe('Brochure.pdf');

            // Reinstalling restores exactly what the owner held, and nothing the owner did not.
            yield* scenario.admin.unsafe(
              `update core.tenant_module_states set state = 'active', updated_at = now()
             where tenant_id = $1 and module_key = 'core.media'`,
              [scenario.tenantId],
            );
            yield* reconcile(scenario);
            expect((yield* attemptOf(readAs(world, OWNER, ref))).ran).toBe(true);
          }),
        ),
    );

    suite.effect('a tenant that never installed core.media has no capability to allow, even for its owner', () =>
      withMediaWorld((world) =>
        Effect.gen(function* neverInstalled() {
          yield* seedMediaTenant(world, { installCoreMedia: false });
          const ref = yield* seedAsset(world);
          const before = yield* assetCount(world);
          for (const attempt of [
            yield* attemptOf(reserve(world, OWNER, 'never-upload')),
            yield* attemptOf(renameAs(world, OWNER, ref, 'never-rename')),
            yield* attemptOf(readAs(world, OWNER, ref)),
          ]) {
            expect(attempt.ran).toBe(false);
            expect(attempt.gateRefused).toBe(true);
          }
          expect(yield* assetCount(world)).toBe(before);
          expect((yield* rowOf(world, ref.resourceId))?.display_filename).toBe('Brochure.pdf');
        }),
      ),
    );

    suite.effect(
      'machine origins hold no implicit grant: the ingest workload binding admits the two upload legs only, per principal and per key',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* machineWorkloads() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const readyRef = yield* seedAsset(world);
            const machines = [
              { origin: 'system', principalId: SYSTEM_MACHINE },
              { origin: 'integration', principalId: INTEGRATION_MACHINE },
              { origin: 'import', principalId: IMPORT_MACHINE },
            ] as const;
            // Someone else's reservation: a machine that was never bound must not confirm it either.
            const foreign = yield* reserve(world, OWNER, 'machine-owner-reserve');
            const foreignVerification = yield* storeAndVerify(world, OWNER, foreign.mediaAssetRef);
            for (const { origin, principalId } of machines) {
              const before = yield* assetCount(world);
              // Unbound: the principal kind and the stated origin alone grant nothing, on either leg.
              const unboundUpload = yield* refusalOf(
                reserve(world, principalId, `${origin}-unbound`, { ingestionSource: origin }),
              );
              expect(reasonsOfAction(unboundUpload)).toContain('deny.workload_unbound');
              const unboundConfirm = yield* refusalOf(
                confirmAs(world, principalId, foreign.mediaAssetRef, foreignVerification, `${origin}-unbound-confirm`),
              );
              expect(reasonsOfAction(unboundConfirm)).toContain('deny.workload_unbound');
              expect(yield* assetCount(world)).toBe(before);

              // A binding for another workload key does not admit the carrier that names core.media.ingest.
              yield* scenario.bindWorkload({ principalId, workloadKey: `core.media.${origin}-other` });
              const otherKey = yield* refusalOf(
                reserve(world, principalId, `${origin}-other-key`, { ingestionSource: origin }),
              );
              expect(reasonsOfAction(otherKey)).toContain('deny.workload_unbound');

              // The binding of the carrier's own key admits both legs of an upload, and the origin stays provenance.
              yield* scenario.bindWorkload({ principalId, workloadKey: INGEST });
              const reserved = yield* reserve(world, principalId, `${origin}-bound`, { ingestionSource: origin });
              expect(yield* rowOf(world, reserved.mediaAssetRef.resourceId)).toMatchObject({
                ingested_by_principal_id: principalId,
                ingestion_source: origin,
                processing_status: 'uploaded',
              });
              const verification = yield* storeAndVerify(world, principalId, reserved.mediaAssetRef);
              const confirmed = yield* confirmAs(
                world,
                principalId,
                reserved.mediaAssetRef,
                verification,
                `${origin}-confirm`,
              );
              expect(confirmed.processingStatus).toBe('ready');

              // The workload carrier is the upload's alone: rename and metadata read are people's declarations, so a
              // bound machine is refused there whatever it is bound to.
              const rename = yield* refusalOf(renameAs(world, principalId, readyRef, `${origin}-rename`));
              expect(reasonsOfAction(rename)).toContain('deny.workload_forbidden');
              const read = yield* attemptOf(readAs(world, principalId, readyRef));
              expect(read).toMatchObject({ gateRefused: true, ran: false });
              // The bytes are a person's declaration too: a bound machine gets none (#1791).
              const bytes = yield* attemptOf(downloadAs(world, principalId, readyRef));
              expect(bytes).toMatchObject({ gateRefused: true, ran: false });
              expect((yield* rowOf(world, readyRef.resourceId))?.display_filename).toBe('Brochure.pdf');

              // Revoking the binding ends the admission for the very next request.
              yield* scenario.revokeWorkload({ principalId, workloadKey: INGEST });
              const revoked = yield* refusalOf(
                reserve(world, principalId, `${origin}-revoked`, { ingestionSource: origin }),
              );
              expect(reasonsOfAction(revoked)).toContain('deny.workload_unbound');
            }

            // A human is never admitted by the machine carrier's binding: with no declared grant, the stated origin is
            // only a label and a human without a role is refused for every origin.
            yield* memberWithoutRole(world, seeded, PLAIN, 'member');
            yield* reconcile(scenario);
            const before = yield* assetCount(world);
            for (const origin of ['user', 'system', 'integration', 'import'] as const) {
              const refusal = yield* refusalOf(reserve(world, PLAIN, `plain-${origin}`, { ingestionSource: origin }));
              expect(reasonsOfAction(refusal)).toContain('deny.insufficient_grant');
            }
            expect(yield* assetCount(world)).toBe(before);
          }),
        ),
    );

    suite.effect(
      'recording proven corruption is its own capability and its own workload: nothing else, no ingest binding and no unreachable engine closes an asset',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* integrityCarriers() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [INTEGRITY], principalId: INTEGRITY_HOLDER, slot: 7 });
            yield* grantOnly(world, seeded, {
              keys: [UPLOAD, CONFIRM, METADATA, RENAME],
              principalId: UPLOAD_HOLDER,
              slot: 8,
            });
            yield* memberWithoutRole(world, seeded, PLAIN, 'member');
            yield* reconcile(scenario);
            const byPerson = yield* seedAsset(world);
            const byMachine = yield* seedAsset(world);
            const revoked = yield* seedAsset(world);
            const statusOf = (ref: MediaRef) => statusOfAsset(world, ref);
            // A member without a role, and the holder of upload, confirm, metadata and rename, are refused: the gate's
            // own reason.
            for (const principalId of [PLAIN, UPLOAD_HOLDER]) {
              const refusal = yield* refusalOf(recordIntegrityAs(world, principalId, byPerson, `deny-${principalId}`));
              expect(reasonsOfAction(refusal)).toContain('deny.insufficient_grant');
            }
            // An engine that cannot be reached stops even the holder: a retryable refusal, no effect.
            const unreachable = yield* refusalOf(
              recordIntegrityAs(world, INTEGRITY_HOLDER, byPerson, 'dead-engine', { runtime: 'dead' }),
            );
            expect(unreachable).toBeDefined();
            // Machines: no kind, no origin and no ingest binding stands in for the integrity workload.
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: INGEST });
            for (const key of ['unbound', 'ingest-only']) {
              const refusal = yield* refusalOf(recordIntegrityAs(world, SYSTEM_MACHINE, byMachine, `machine-${key}`));
              expect(reasonsOfAction(refusal)).toContain('deny.workload_unbound');
            }
            expect(yield* statusOf(byPerson)).toBe('ready');
            expect(yield* statusOf(byMachine)).toBe('ready');
            // The holder of the capability runs it; the bound integrity workload runs it for a machine.
            yield* recordIntegrityAs(world, INTEGRITY_HOLDER, byPerson, 'holder');
            expect(yield* statusOf(byPerson)).toBe('failed');
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: INTEGRITY_WORKLOAD });
            yield* recordIntegrityAs(world, SYSTEM_MACHINE, byMachine, 'machine-bound');
            expect(yield* statusOf(byMachine)).toBe('failed');
            // Revoking the binding ends the admission for the very next request, and the asset stays ready.
            yield* scenario.revokeWorkload({ principalId: SYSTEM_MACHINE, workloadKey: INTEGRITY_WORKLOAD });
            const afterRevoke = yield* refusalOf(recordIntegrityAs(world, SYSTEM_MACHINE, revoked, 'machine-revoked'));
            expect(reasonsOfAction(afterRevoke)).toContain('deny.workload_unbound');
            expect(yield* statusOf(revoked)).toBe('ready');
          }),
        ),
    );

    suite.effect(
      'an agent is refused upload, confirm, metadata read and rename in this wave, even holding them through a role',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* agentRefused() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* insertRoleWithCells(scenario.admin, scenario.tenantId, {
              capabilityKeys: [UPLOAD, CONFIRM, METADATA, RENAME],
              catalogSnapshotId: seeded.bootstrapped.catalogSnapshotId,
              createdBy: OWNER,
              roleId: uid(900),
              roleRevisionId: uid(901),
              scopeId: seeded.tenantScope,
            });
            yield* insertMembership(scenario.admin, scenario.tenantId, {
              agentId: AGENT,
              kind: 'member',
              recordedBy: OWNER,
              scopeId: seeded.tenantScope,
            });
            yield* insertAssignment(scenario.admin, scenario.tenantId, {
              agentId: AGENT,
              assignedBy: OWNER,
              incarnationId: uid(902),
              roleId: uid(900),
              roleRevisionId: uid(901),
              scopeId: seeded.tenantScope,
            });
            yield* reconcile(scenario);
            const ref = yield* seedAsset(world);
            const reserved = yield* reserve(world, OWNER, 'agent-owner-reserve');
            const verification = yield* storeAndVerify(world, OWNER, reserved.mediaAssetRef);
            const before = yield* assetCount(world);
            const upload = yield* refusalOf(reserve(world, AGENT, 'agent-upload'));
            const rename = yield* refusalOf(renameAs(world, AGENT, ref, 'agent-rename'));
            const confirm = yield* refusalOf(
              confirmAs(world, AGENT, reserved.mediaAssetRef, verification, 'agent-confirm'),
            );
            const read = yield* attemptOf(readAs(world, AGENT, ref));
            expect(reasonsOfAction(upload)).toContain('deny.agent_forbidden');
            expect(reasonsOfAction(confirm)).toContain('deny.agent_forbidden');
            expect((yield* rowOf(world, reserved.mediaAssetRef.resourceId))?.processing_status).toBe('uploaded');
            expect(reasonsOfAction(rename)).toContain('deny.agent_forbidden');
            expect(read).toMatchObject({ gateRefused: true, ran: false });
            expect(yield* assetCount(world)).toBe(before);
            expect((yield* rowOf(world, ref.resourceId))?.display_filename).toBe('Brochure.pdf');
            // The negative control: the human who administers the same tenant runs the same capabilities.
            expect((yield* attemptOf(readAs(world, OWNER, ref))).ran).toBe(true);
          }),
        ),
    );

    suite.effect(
      'an existing asset, its uploader and a media link grant nothing: only a granted capability reads or renames it',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* noImplicitGrant() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [UPLOAD], principalId: UPLOAD_HOLDER, slot: 1 });
            yield* grantOnly(world, seeded, { keys: [METADATA], principalId: METADATA_HOLDER, slot: 3 });
            yield* memberWithoutRole(world, seeded, PLAIN, 'member');
            yield* reconcile(scenario);

            // The uploader reserves a file of their own: they ingested it, but that is a fact, not a permission.
            const reserved = yield* reserve(world, UPLOAD_HOLDER, 'uploader-reserve');
            const own = reserved.mediaAssetRef;
            expect((yield* rowOf(world, own.resourceId))?.ingested_by_principal_id).toBe(UPLOAD_HOLDER);
            // A business reference to the asset (a media link written by another owner's flow) is also only a fact.
            yield* scenario.admin.unsafe(
              `insert into core.media_links (tenant_id, media_asset_id, action_invocation_id, link_source, target_module_key,
               target_resource_type, target_resource_id, link_kind)
             values ($1, $2, $2, 'user', 'commerce.catalog', 'commerce.catalog.product', 'product-1', 'image')`,
              [scenario.tenantId, own.resourceId],
            );
            const beforeName = (yield* rowOf(world, own.resourceId))?.display_filename;

            const uploaderRead = yield* attemptOf(readAs(world, UPLOAD_HOLDER, own));
            const uploaderRename = yield* refusalOf(renameAs(world, UPLOAD_HOLDER, own, 'uploader-rename'));
            const plainRead = yield* attemptOf(readAs(world, PLAIN, own));
            const readerRename = yield* refusalOf(renameAs(world, METADATA_HOLDER, own, 'reader-rename'));
            expect(uploaderRead).toMatchObject({ gateRefused: true, ran: false });
            expect(plainRead).toMatchObject({ gateRefused: true, ran: false });
            expect(reasonsOfAction(uploaderRename)).toContain('deny.insufficient_grant');
            expect(reasonsOfAction(readerRename)).toContain('deny.insufficient_grant');
            expect((yield* rowOf(world, own.resourceId))?.display_filename).toBe(beforeName);

            // The negative control: the metadata capability itself reads the very same asset.
            expect(yield* readAs(world, METADATA_HOLDER, own)).toMatchObject({ processingStatus: 'uploaded' });
          }),
        ),
    );

    suite.effect(
      'a foreign tenant and a foreign company get nothing: refs, identities and grants stay inside the trusted scope',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* tenantAndCompanyScope() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const foreignTenantId = uid(7000);
            yield* world.bootstrapForeign({
              legalEntityIds: [uid(7001)],
              principalId: FOREIGN_OWNER,
              tenantId: foreignTenantId,
            });
            const own = yield* seedAsset(world);
            const foreign = yield* seedAsset(world, { tenantId: foreignTenantId });

            // The foreign tenant's owner holds every capability in THEIR tenant, yet their trusted scope can neither
            // read nor rename an asset of this one: the ref of another tenant is the answer a missing asset gets.
            const foreignScope = yield* scopeOf({
              principalId: FOREIGN_OWNER,
              tenantId: TenantIdSchema.make(foreignTenantId),
            });
            const read = yield* Effect.exit(
              world.live
                .runRead({
                  input: { mediaAssetRef: own },
                  principal: foreignScope,
                  registration: assetMetadataRead,
                  transport: { correlationId: 'foreign-read' },
                })
                .pipe(Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold)),
            );
            expect(Schema.is(ReadHandlerNotFound)(failureOf(read))).toBe(true);
            const rename = yield* Effect.exit(
              world.live
                .runAction({
                  payload: {
                    displayFilename: displayFilenameOf('Stolen.pdf'),
                    mediaAssetRef: own,
                  },
                  principal: foreignScope,
                  registration: renameDisplayFilenameAction,
                  transport: transport('foreign-rename'),
                })
                .pipe(Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold)),
            );
            expect(Schema.is(MediaAssetNotFound)(failureOf(rename))).toBe(true);
            expect((yield* rowOf(world, own.resourceId))?.display_filename).toBe('Brochure.pdf');
            // And the reverse: this tenant's owner meets the same answer for the foreign asset.
            const reverse = yield* Effect.exit(readAs(world, OWNER, foreign));
            expect(Schema.is(ReadHandlerNotFound)(failureOf(reverse))).toBe(true);
            expect((yield* rowOf(world, foreign.resourceId, foreignTenantId))?.display_filename).toBe('Brochure.pdf');

            // The foreign owner's identity is no principal of this tenant: asked in this tenant's scope the gate refuses.
            const decision = yield* scenario.decide({
              carrier: carrierOf(assetMetadataRead.descriptor),
              legalEntityScope: 'optional',
              principalId: FOREIGN_OWNER,
            });
            expect(decision.outcome).toBe('DENIED');

            // These capabilities declare an OPTIONAL legal entity, so the gate decides in the tenant context: a role held
            // only inside one company never authorizes them, whichever company the request names (or none).
            yield* grantOnly(world, seeded, {
              keys: [UPLOAD, METADATA, RENAME, DOWNLOAD],
              legalEntityId: COMPANY_A,
              principalId: UPLOAD_HOLDER,
              slot: 1,
            });
            yield* reconcile(scenario);
            const before = yield* assetCount(world);
            for (const legalEntityId of [COMPANY_A, COMPANY_B, undefined]) {
              const named = withOptional({}, 'legalEntityId', legalEntityId);
              const stamp = legalEntityId ?? 'none';
              const refused = yield* refusalOf(reserve(world, UPLOAD_HOLDER, `company-role-${stamp}`, named));
              expect(reasonsOfAction(refused)).toContain('deny.insufficient_grant');
              const renameRefused = yield* refusalOf(
                renameAs(world, UPLOAD_HOLDER, own, `company-rename-${stamp}`, named),
              );
              expect(reasonsOfAction(renameRefused)).toContain('deny.insufficient_grant');
              expect(yield* attemptOf(readAs(world, UPLOAD_HOLDER, own, named))).toMatchObject({
                gateRefused: true,
                ran: false,
              });
              // No bytes either, in the asset's own company, another one or none (#1791).
              expect(yield* attemptOf(downloadAs(world, UPLOAD_HOLDER, own, named))).toMatchObject({
                gateRefused: true,
                ran: false,
              });
            }
            expect((yield* rowOf(world, own.resourceId))?.display_filename).toBe('Brochure.pdf');
            expect(yield* assetCount(world)).toBe(before);
            // The negative control: the same capability granted in the tenant context runs for any named company, and
            // the company stays an attribute of the asset, never an authorization input.
            yield* grantOnly(world, seeded, { keys: [UPLOAD], principalId: UPLOAD_HOLDER, slot: 2 });
            yield* reconcile(scenario);
            const inB = yield* reserve(world, UPLOAD_HOLDER, 'tenant-role-b', { legalEntityId: COMPANY_B });
            expect(yield* rowOf(world, inB.mediaAssetRef.resourceId)).toMatchObject({ processing_status: 'uploaded' });
          }),
        ),
    );

    suite.effect(
      'knowing a media asset id grants nothing: a grant on named records reaches exactly those records',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* exactTargets() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const assetA = yield* seedAsset(world, { legalEntityId: COMPANY_A });
            const assetB = yield* seedAsset(world, { legalEntityId: COMPANY_A });
            // The existing target mechanism of the declaration's `all` selector: one role names one exact asset id.
            yield* grantOnly(world, seeded, {
              keys: [METADATA],
              principalId: METADATA_HOLDER,
              selector: { _tag: 'targets', recordKeys: [RecordKeySchema.make(assetA.resourceId)] },
              slot: 3,
            });
            yield* reconcile(scenario);
            expect(yield* readAs(world, METADATA_HOLDER, assetA)).toMatchObject({ processingStatus: 'ready' });
            // The same person holds the capability, knows the other asset's exact ref, and still gets nothing of it.
            const other = yield* attemptOf(readAs(world, METADATA_HOLDER, assetB));
            expect(other).toMatchObject({ gateRefused: true, ran: false });
          }),
        ),
    );

    suite.effect(
      'a revoked grant stops the next request: unassigning, removing the engine relationship and revoking one cell each take effect at once, and no earlier result or decision is reused',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* revocation() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const granted = yield* grantOnly(world, seeded, {
              keys: [UPLOAD, METADATA, RENAME],
              principalId: UPLOAD_HOLDER,
              slot: 1,
            });
            yield* reconcile(scenario);
            const ref = yield* seedAsset(world);
            const runAll = (suffix: string) =>
              Effect.all(
                {
                  metadata: attemptOf(readAs(world, UPLOAD_HOLDER, ref)),
                  rename: attemptOf(renameAs(world, UPLOAD_HOLDER, ref, `rename-${suffix}`, { name: `${suffix}.pdf` })),
                  upload: attemptOf(reserve(world, UPLOAD_HOLDER, `upload-${suffix}`)),
                },
                { concurrency: 1 },
              );
            const allRan = { metadata: true, rename: true, upload: true };
            const noneRan = { metadata: false, rename: false, upload: false };

            expect(ranOf(yield* runAll('first'))).toEqual(allRan);
            // While granted, a lost reply is answered again from the saved reply: the control for the refusal below.
            const saved = yield* reserve(world, UPLOAD_HOLDER, 'upload-saved', { savedReply: 'answer' });
            expect(yield* reserve(world, UPLOAD_HOLDER, 'upload-saved', { savedReply: 'answer' })).toEqual(saved);

            // Unassigning the role: the very next request of each capability is refused, and the earlier upload result is
            // not replayed to a holder who no longer has the permission.
            yield* scenario.admin.unsafe(
              `update core.access_assignments set status = 'revoked' where tenant_id = $1 and incarnation_id = $2`,
              [scenario.tenantId, granted.assignmentId],
            );
            yield* reconcile(scenario);
            const countAfterRevoke = yield* assetCount(world);
            expect(ranOf(yield* runAll('revoked'))).toEqual(noneRan);
            const replay = yield* Effect.exit(reserve(world, UPLOAD_HOLDER, 'upload-saved', { savedReply: 'answer' }));
            expect(Schema.is(ActionAlreadyCommitted)(failureOf(replay))).toBe(true);
            expect(yield* assetCount(world)).toBe(countAfterRevoke);
            expect((yield* rowOf(world, ref.resourceId))?.display_filename).toBe('first.pdf');

            // A fresh assignment of the same role restores the capabilities: the refusal was the revocation, nothing else.
            yield* insertAssignment(scenario.admin, scenario.tenantId, {
              assignedBy: OWNER,
              incarnationId: uid(1013),
              principalId: UPLOAD_HOLDER,
              roleId: granted.roleId,
              roleRevisionId: uid(1011),
              scopeId: granted.scopeId,
            });
            yield* reconcile(scenario);
            expect(ranOf(yield* runAll('regranted'))).toEqual(allRan);

            // Removing the engine relationship of the assignment, without any reconcile, stops the next request too.
            const client = newSpiceDbGrpcClient(world.spiceDb);
            yield* Effect.tryPromise(() =>
              client.promises.deleteRelationships(
                v1.DeleteRelationshipsRequest.create({
                  relationshipFilter: v1.RelationshipFilter.create({
                    optionalResourceId: assignmentObjectId(scenario.tenantId, granted.scopeId, uid(1013)),
                    resourceType: objectTypeOf('assignment'),
                  }),
                }),
              ),
            ).pipe(Effect.orDie, Effect.ensuring(Effect.sync(() => client.close())));
            expect(ranOf(yield* runAll('unrelated'))).toEqual(noneRan);
            yield* reconcile(scenario);
            expect(ranOf(yield* runAll('reconciled'))).toEqual(allRan);

            // Revoking one cell removes that capability alone: the rename stops while the upload and the read still run.
            yield* scenario.admin.unsafe(
              `update core.access_grant_incarnations set status = 'retired'
             where tenant_id = $1 and role_id = $2 and capability_key = $3`,
              [scenario.tenantId, granted.roleId, RENAME],
            );
            yield* reconcile(scenario);
            expect(ranOf(yield* runAll('cell'))).toEqual({ metadata: true, rename: false, upload: true });
            expect((yield* rowOf(world, ref.resourceId))?.display_filename).toBe('reconciled.pdf');
          }),
        ),
    );
    suite.effect(
      'the download is its own permission: metadata, rename and every other grant give no bytes, the holder gets exactly the confirmed ones, and no refusal reaches the provider',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* downloadIsSeparate() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [METADATA], principalId: METADATA_HOLDER, slot: 3 });
            yield* grantOnly(world, seeded, { keys: [RENAME], principalId: RENAME_HOLDER, slot: 4 });
            yield* grantOnly(world, seeded, { keys: [UPLOAD, CONFIRM], principalId: UPLOAD_HOLDER, slot: 1 });
            yield* grantOnly(world, seeded, { keys: [DOWNLOAD], principalId: DOWNLOAD_HOLDER, slot: 9 });
            yield* memberWithoutRole(world, seeded, PLAIN, 'member');
            yield* reconcile(scenario);
            const ref = yield* readyWithBytes(world, 'sep');

            const matrix = [
              { holds: 'none', principalId: PLAIN },
              { holds: 'metadata', principalId: METADATA_HOLDER },
              { holds: 'rename', principalId: RENAME_HOLDER },
              { holds: 'upload', principalId: UPLOAD_HOLDER },
              { holds: 'download', principalId: DOWNLOAD_HOLDER },
            ] as const;
            for (const { holds, principalId } of matrix) {
              const callsBefore = yield* providerCalls(world);
              const download = yield* attemptOf(downloadAs(world, principalId, ref));
              expect(download.ran, `${principalId.slice(-2)} download`).toBe(holds === 'download');
              if (holds !== 'download') {
                // The stop is the gate's own refusal, and the provider was never asked for anything.
                expect(download.gateRefused, `${principalId.slice(-2)} download`).toBe(true);
                expect(yield* providerCalls(world)).toBe(callsBefore);
              }
              // Download is not the other capabilities either: only the metadata holder reads, only the rename holder renames.
              const metadata = yield* attemptOf(readAs(world, principalId, ref));
              expect(metadata.ran, `${principalId.slice(-2)} metadata`).toBe(holds === 'metadata');
              const rename = yield* attemptOf(
                renameAs(world, principalId, ref, `sep-rename-${principalId.slice(-2)}`, { name: 'x.pdf' }),
              );
              expect(rename.ran, `${principalId.slice(-2)} rename`).toBe(holds === 'rename');
            }

            // The holder's download delivers exactly the confirmed size and SHA-256, and leaves one `download` event.
            const eventsBefore = yield* downloadEventCount(world, ref);
            const download = yield* downloadAs(world, DOWNLOAD_HOLDER, ref);
            const delivered = yield* bodyOf(download);
            expect(Buffer.isBuffer(delivered) ? delivered.equals(Buffer.from(content)) : false).toBe(true);
            expect(download.authorization.byteSize).toBe(content.byteLength);
            expect(download.authorization.contentSha256).toBe(digestOf(content));
            expect(yield* downloadEventCount(world, ref)).toBe(eventsBefore + 1);
            // Every request is its own decision: a second download is a second event, nothing was reused.
            yield* bodyOf(yield* downloadAs(world, DOWNLOAD_HOLDER, ref));
            expect(yield* downloadEventCount(world, ref)).toBe(eventsBefore + 2);
            // The negative controls: the download holder still cannot read metadata or rename.
            expect((yield* attemptOf(readAs(world, DOWNLOAD_HOLDER, ref))).gateRefused).toBe(true);
            expect(
              (yield* attemptOf(renameAs(world, DOWNLOAD_HOLDER, ref, 'sep-dl-rename', { name: 'y.pdf' }))).gateRefused,
            ).toBe(true);
            // The tenant owner of a freshly bootstrapped tenant holds the download too (full access, sensitive included).
            expect((yield* attemptOf(downloadAs(world, OWNER, ref))).ran).toBe(true);
          }),
        ),
    );

    suite.effect(
      'a non-ready asset, an unknown id and another tenant give no bytes, no provider call and the not-found answer is one answer',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* noBytesWithoutReadyAsset() {
            const seeded = yield* seedMediaTenant(world);
            yield* grantOnly(world, seeded, { keys: [DOWNLOAD], principalId: DOWNLOAD_HOLDER, slot: 9 });
            const foreignTenantId = uid(7000);
            yield* world.bootstrapForeign({
              legalEntityIds: [uid(7001)],
              principalId: FOREIGN_OWNER,
              tenantId: foreignTenantId,
            });
            yield* reconcile(world.scenario);
            const uploaded = (yield* reserve(world, OWNER, 'nr-open')).mediaAssetRef;
            const ready = yield* readyWithBytes(world, 'nr');
            const foreign = yield* seedAsset(world, { tenantId: foreignTenantId });
            const unknown = refOf(world.scenario.tenantId, uid(8000));
            const callsBefore = yield* providerCalls(world);

            // Reserved but not confirmed: nothing may be presented as the confirmed asset.
            const notReady = yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, uploaded));
            expect(Schema.is(MediaNotReady)(notReady)).toBe(true);
            // A failed asset is not ready either, and the failure is the same request-level answer (the real
            // corruption path is proven in the corruption row below; here the closed row is the fixture).
            yield* world.scenario.admin.unsafe(
              `update core.media_assets set processing_status = 'failed' where tenant_id = $1 and media_asset_id = $2`,
              [world.scenario.tenantId, ready.resourceId],
            );
            expect(Schema.is(MediaNotReady)(yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, ready)))).toBe(true);
            // The foreign tenant's asset and an unknown id are one and the same answer, with no provider call.
            const foreignAnswer = yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, foreign));
            const unknownAnswer = yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, unknown));
            expect(Schema.is(ReadHandlerNotFound)(foreignAnswer)).toBe(true);
            expect(Schema.is(ReadHandlerNotFound)(unknownAnswer)).toBe(true);
            expect(foreignAnswer).toEqual(unknownAnswer);
            // And the reverse: the foreign owner's trusted scope cannot download this tenant's asset.
            const foreignScope = yield* scopeOf({
              principalId: FOREIGN_OWNER,
              tenantId: TenantIdSchema.make(foreignTenantId),
            });
            const reverse = yield* Effect.exit(
              world.live
                .runRead({
                  input: { mediaAssetRef: ready },
                  principal: foreignScope,
                  registration: assetDownloadRead,
                  transport: { correlationId: 'foreign-download' },
                })
                .pipe(
                  Effect.provideService(MediaDownloadSource, { offer: () => Effect.die('must not be offered') }),
                  Effect.provideService(MediaRestoreHold, releasedMediaRestoreHold),
                ),
            );
            expect(Schema.is(ReadHandlerNotFound)(failureOf(reverse))).toBe(true);
            expect(yield* providerCalls(world)).toBe(callsBefore);
          }),
        ),
    );

    suite.effect(
      'a denied, unreachable or undeclared decision fails closed with its own typed refusal and no byte, and approval cannot even be granted for a download',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* failsClosed() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [DOWNLOAD], principalId: DOWNLOAD_HOLDER, slot: 9 });
            yield* memberWithoutRole(world, seeded, PLAIN, 'member');
            yield* reconcile(scenario);
            const ref = yield* readyWithBytes(world, 'closed');
            const callsBefore = yield* providerCalls(world);

            // DENIED: no grant at all.
            const denied = yield* failedWith(downloadAs(world, PLAIN, ref));
            expect(Schema.is(ReadPermissionDenied)(denied)).toBe(true);
            // NEEDS_APPROVAL cannot be granted for a download at all: the declaration offers `run` only, so a role cell
            // that would only propose it is refused when the grant is written to the engine, and nothing is projected.
            // (Any other non-ALLOWED outcome the Read runtime refuses the same way: src/reads/runtime.ts.)
            yield* grantOnly(world, seeded, {
              keys: [DOWNLOAD],
              mode: 'propose',
              principalId: PROPOSE_HOLDER,
              slot: 5,
            });
            const projected = yield* Effect.exit(
              scenario.scopeFor(OWNER).pipe(Effect.flatMap((scope) => scenario.writer.reconcileTenant({ scope }))),
            );
            expect(Exit.isFailure(projected)).toBe(true);
            expect(String(failureOf(projected)?.reason)).toContain('does not declare the propose mode');
            // UNAVAILABLE: an engine that cannot be reached is a retryable refusal, never an allow.
            const unavailable = yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, ref, { runtime: 'dead' }));
            expect(Schema.is(ReadPermissionUnavailable)(unavailable)).toBe(true);
            const unreachable = yield* world.dead.boundGate.decide({
              carrier: carrierOf(assetDownloadRead.descriptor),
              legalEntityScope: 'optional',
              now: DECISION_AT,
              scope: yield* scenario.scopeFor(DOWNLOAD_HOLDER),
              target: targetOf(ref.resourceId),
            });
            expect(unreachable.outcome).toBe('UNAVAILABLE');
            // A missing declaration is refused by the seam, whatever the principal holds.
            const missing = yield* scenario.decide({ carrier: {}, legalEntityScope: 'optional', principalId: OWNER });
            expect(missing.outcome).toBe('DENIED');
            // Each outcome is distinct from the others and from a missing asset, and none reached the provider.
            expect(Schema.is(ReadHandlerNotFound)(denied)).toBe(false);
            expect(yield* providerCalls(world)).toBe(callsBefore);
            // The negative control: the same holder downloads on the live engine.
            expect(Buffer.isBuffer(yield* bodyOf(yield* downloadAs(world, DOWNLOAD_HOLDER, ref)))).toBe(true);
          }),
        ),
    );

    suite.effect('an agent is refused the download as a sensitive read: it can neither be granted nor run', () =>
      withMediaWorld((world) =>
        Effect.gen(function* agentDownload() {
          const seeded = yield* seedMediaTenant(world);
          const { scenario } = world;
          yield* insertMembership(scenario.admin, scenario.tenantId, {
            agentId: AGENT,
            kind: 'member',
            recordedBy: OWNER,
            scopeId: seeded.tenantScope,
          });
          yield* reconcile(scenario);
          const ref = yield* readyWithBytes(world, 'agent-dl');
          const callsBefore = yield* providerCalls(world);
          const decision = yield* world.live.boundGate.decide({
            carrier: carrierOf(assetDownloadRead.descriptor),
            legalEntityScope: 'optional',
            now: DECISION_AT,
            scope: yield* scenario.scopeFor(AGENT),
            target: targetOf(ref.resourceId),
          });
          expect(decision.outcome).toBe('DENIED');
          expect(Schema.is(ReadPermissionDenied)(yield* failedWith(downloadAs(world, AGENT, ref)))).toBe(true);
          // A role that would let an agent run the sensitive download is refused when the grant is written to the engine.
          yield* insertRoleWithCells(scenario.admin, scenario.tenantId, {
            capabilityKeys: [DOWNLOAD],
            catalogSnapshotId: seeded.bootstrapped.catalogSnapshotId,
            createdBy: OWNER,
            roleId: uid(910),
            roleRevisionId: uid(911),
            scopeId: seeded.tenantScope,
          });
          yield* insertAssignment(scenario.admin, scenario.tenantId, {
            agentId: AGENT,
            assignedBy: OWNER,
            incarnationId: uid(912),
            roleId: uid(910),
            roleRevisionId: uid(911),
            scopeId: seeded.tenantScope,
          });
          const projected = yield* Effect.exit(
            scenario.scopeFor(OWNER).pipe(Effect.flatMap((scope) => scenario.writer.reconcileTenant({ scope }))),
          );
          expect(Exit.isFailure(projected)).toBe(true);
          expect(yield* providerCalls(world)).toBe(callsBefore);
        }),
      ),
    );

    suite.effect(
      'a revoked grant stops the next download at once, while a transfer already authorized at its start finishes with the confirmed bytes (#1436 H1=A)',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* transferSurvivesRevocation() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const granted = yield* grantOnly(world, seeded, {
              keys: [DOWNLOAD],
              principalId: DOWNLOAD_HOLDER,
              slot: 9,
            });
            yield* grantOnly(world, seeded, { keys: [DOWNLOAD], principalId: OTHER_DOWNLOAD_HOLDER, slot: 11 });
            yield* reconcile(scenario);
            const ref = yield* readyWithBytes(world, 'transfer');

            const gate = yield* Deferred.make<true>();
            const firstChunkSeen = yield* Deferred.make<true>();
            const gated = gatedStorage(world.storage.service, gate);

            // The request starts while the grant stands: it is authorized once, at its start.
            const started = yield* downloadAs(world, DOWNLOAD_HOLDER, ref, { storage: gated });
            const received: Uint8Array[] = [];
            const transfer = yield* Stream.runForEach(started.body, receiverOf(received, firstChunkSeen)).pipe(
              Effect.forkChild,
            );
            yield* Deferred.await(firstChunkSeen);
            expect(received.length).toBeGreaterThan(0);

            // The permission is revoked while bytes are still flowing.
            yield* scenario.admin.unsafe(
              `update core.access_assignments set status = 'revoked' where tenant_id = $1 and incarnation_id = $2`,
              [scenario.tenantId, granted.assignmentId],
            );
            yield* reconcile(scenario);

            // A new request, a reconnect and a retry of the very same asset are each a new decision: all refused now,
            // with nothing left over from the earlier decision, and no provider byte read for them.
            const callsBefore = yield* providerCalls(world);
            for (const attempt of ['new-request', 'reconnect', 'retry']) {
              const refused = yield* attemptOf(downloadAs(world, DOWNLOAD_HOLDER, ref));
              expect(refused, attempt).toMatchObject({ gateRefused: true, ran: false });
            }
            expect(yield* providerCalls(world)).toBe(callsBefore);
            // The revocation is the holder's alone: another holder of the same capability still downloads.
            expect((yield* attemptOf(downloadAs(world, OTHER_DOWNLOAD_HOLDER, ref))).ran).toBe(true);

            // The transfer that was authorized at its start finishes: exactly the confirmed size and SHA-256.
            yield* Deferred.succeed(gate, true);
            yield* Fiber.join(transfer);
            const assembled = Buffer.concat(received);
            expect(assembled.byteLength).toBe(started.authorization.byteSize);
            expect(digestOf(assembled)).toBe(started.authorization.contentSha256);
            expect(assembled.equals(Buffer.from(content))).toBe(true);

            // A fresh assignment restores the capability for the next request only: the refusal was the revocation.
            yield* insertAssignment(scenario.admin, scenario.tenantId, {
              assignedBy: OWNER,
              incarnationId: uid(1093),
              principalId: DOWNLOAD_HOLDER,
              roleId: granted.roleId,
              roleRevisionId: uid(1091),
              scopeId: granted.scopeId,
            });
            yield* reconcile(scenario);
            expect((yield* attemptOf(downloadAs(world, DOWNLOAD_HOLDER, ref))).ran).toBe(true);
          }),
        ),
    );

    suite.effect(
      'proven corruption aborts the body without a clean end and is closed as failed by the integrity workload, while an outage changes nothing',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* corruptDownload() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [DOWNLOAD], principalId: DOWNLOAD_HOLDER, slot: 9 });
            yield* reconcile(scenario);
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: INTEGRITY_WORKLOAD });
            const recorder = yield* integrityRecorderOf(world);
            const ref = yield* readyWithBytes(world, 'corrupt');
            const key = deriveMediaStorageKey({ mediaAssetId: ref.resourceId, tenantId: world.scenario.tenantId });
            const rowBefore = yield* rowOf(world, ref.resourceId);

            // An outage changes nothing: the request is unavailable, the asset stays ready and downloads once it is back.
            const outage: ObjectStorageService = {
              ...world.storage.service,
              get: () =>
                Effect.fail(
                  new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'fault injection' }),
                ),
            };
            expect(
              Schema.is(MediaUnavailable)(
                yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, ref, { storage: outage })),
              ),
            ).toBe(true);
            expect((yield* rowOf(world, ref.resourceId))?.processing_status).toBe('ready');

            // The same-size bytes are replaced out of band: the body aborts, never ending cleanly, short of the announced length.
            const tampered = encoder.encode('THE BYTES OF ONE GOVERNED MEDIA ASSET!'.slice(0, content.byteLength));
            expect(tampered.byteLength).toBe(content.byteLength);
            yield* world.storage.service.put({ body: Stream.make(tampered), contentType: 'application/pdf', key });
            const download = yield* downloadAs(world, DOWNLOAD_HOLDER, ref, { recorder });
            const exit = yield* download.body.pipe(Stream.runCollect, Effect.exit);
            expect(Exit.isFailure(exit)).toBe(true);
            expect(Schema.is(MediaDownloadAborted)(failureOf(exit))).toBe(true);
            // The finding went through the integrity Action under the bound workload: closed as failed, identity kept.
            const afterFirst = yield* rowOf(world, ref.resourceId);
            expect(afterFirst?.processing_status).toBe('failed');
            expect(afterFirst).toMatchObject({ display_filename: rowBefore?.display_filename });
            // And a later request is no longer a download of the confirmed asset.
            expect(Schema.is(MediaNotReady)(yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, ref)))).toBe(true);

            // A complete object of ANOTHER size is the same proof: refused before any byte, closed as failed.
            const second = yield* readyWithBytes(world, 'corrupt-size');
            const secondKey = deriveMediaStorageKey({
              mediaAssetId: second.resourceId,
              tenantId: world.scenario.tenantId,
            });
            yield* world.storage.service.put({
              body: Stream.make(encoder.encode('another, longer body than the confirmed one')),
              contentType: 'application/pdf',
              key: secondKey,
            });
            const sizeRefusal = yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, second, { recorder }));
            expect(Schema.is(MediaIntegrityFailed)(sizeRefusal)).toBe(true);
            expect((yield* rowOf(world, second.resourceId))?.processing_status).toBe('failed');
          }),
        ),
    );
    suite.effect(
      'Current is its own permission: no other media grant yields it, the holder gets one answer per ref, and a refused call never reaches the provider',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* currentIsSeparate() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [METADATA], principalId: METADATA_HOLDER, slot: 3 });
            yield* grantOnly(world, seeded, { keys: [RENAME], principalId: RENAME_HOLDER, slot: 4 });
            yield* grantOnly(world, seeded, { keys: [UPLOAD, CONFIRM], principalId: UPLOAD_HOLDER, slot: 1 });
            yield* grantOnly(world, seeded, { keys: [DOWNLOAD], principalId: DOWNLOAD_HOLDER, slot: 9 });
            yield* grantOnly(world, seeded, { keys: [CURRENT], principalId: CURRENT_HOLDER, slot: 12 });
            yield* memberWithoutRole(world, seeded, PLAIN, 'member');
            yield* reconcile(scenario);
            const ref = yield* readyWithBytes(world, 'cur-sep');

            for (const principalId of [PLAIN, METADATA_HOLDER, RENAME_HOLDER, UPLOAD_HOLDER, DOWNLOAD_HOLDER]) {
              const callsBefore = yield* providerCalls(world);
              const refused = yield* attemptOf(currentAs(world, principalId, [ref]));
              // The stop is the gate's own refusal for the whole call: no entry, no handler, no provider call.
              expect(refused, principalId.slice(-2)).toMatchObject({ gateRefused: true, ran: false });
              expect(yield* providerCalls(world)).toBe(callsBefore);
            }

            // The holder, and the bootstrapped owner, get exactly one AVAILABLE entry with the constant revision 1.
            for (const principalId of [CURRENT_HOLDER, OWNER]) {
              const answer = yield* currentAs(world, principalId, [ref]);
              expect(answer.entries).toEqual([
                { current: { resourceRef: ref, revision: 1 }, kind: 'AVAILABLE', resourceRef: ref },
              ]);
            }
            // Current grants neither metadata nor bytes.
            expect((yield* attemptOf(readAs(world, CURRENT_HOLDER, ref))).gateRefused).toBe(true);
            expect((yield* attemptOf(downloadAs(world, CURRENT_HOLDER, ref))).gateRefused).toBe(true);
          }),
        ),
    );

    suite.effect(
      'Current answers each ref from the live row and the provider: only a ready, present asset is AVAILABLE, and nothing else is ever promoted, stored or switched',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* currentStates() {
            yield* seedMediaTenant(world);
            const foreignTenantId = uid(7100);
            yield* world.bootstrapForeign({
              legalEntityIds: [uid(7101)],
              principalId: FOREIGN_OWNER,
              tenantId: foreignTenantId,
            });
            yield* reconcile(world.scenario);
            const { tenantId } = world.scenario;
            const setAt = (mediaAssetId: string, processingStatus: string) =>
              world.scenario.admin.unsafe(
                `update core.media_assets set processing_status = $3 where tenant_id = $1 and media_asset_id = $2`,
                [tenantId, mediaAssetId, processingStatus],
              );
            const ready = yield* readyWithBytes(world, 'cur-ready');
            const uploaded = (yield* reserve(world, OWNER, 'cur-uploaded')).mediaAssetRef;
            const scanning = yield* readyWithBytes(world, 'cur-scanning');
            yield* setAt(scanning.resourceId, 'scanning');
            const failed = yield* readyWithBytes(world, 'cur-failed');
            yield* setAt(failed.resourceId, 'failed');
            const foreign = yield* seedAsset(world, { tenantId: foreignTenantId });
            const unknown = refOf(tenantId, uid(8100));
            // A ref that names the foreign tenant with this tenant's asset id is the same answer as a missing asset.
            const mislabelled = refOf(foreignTenantId, ready.resourceId);
            const refs = [ready, uploaded, scanning, failed, foreign, unknown, mislabelled] as const;
            const rowsBefore = yield* assetCount(world);
            const linksBefore = yield* world.scenario.admin.unsafe(`select 1 from core.media_links`);
            const callsBefore = yield* world.storage.calls.pipe(Effect.map((calls) => calls.length));

            const answer = yield* currentAs(world, OWNER, refs);
            expect(answer.entries.map(({ kind, resourceRef }) => [kind, resourceRef.resourceId])).toEqual([
              ['AVAILABLE', ready.resourceId],
              ['CURRENT_UNVERIFIED', uploaded.resourceId],
              ['CURRENT_UNVERIFIED', scanning.resourceId],
              ['CURRENT_UNVERIFIED', failed.resourceId],
              ['ABSENT', foreign.resourceId],
              ['ABSENT', unknown.resourceId],
              ['ABSENT', ready.resourceId],
            ]);
            // Every entry is the requested ref exactly, and only the AVAILABLE one carries revision 1 and no revisionId.
            expect(answer.entries.map(({ resourceRef }) => resourceRef)).toEqual([...refs]);
            const serialized = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(answer);
            expect(serialized).not.toContain('revisionId');
            expect(answer.entries.filter(({ kind }) => kind === 'AVAILABLE')).toHaveLength(1);
            // The call changed nothing, wrote no link and asked the provider for one stat, of the ready asset.
            expect(yield* assetCount(world)).toBe(rowsBefore);
            expect(yield* world.scenario.admin.unsafe(`select 1 from core.media_links`)).toEqual(linksBefore);
            expect((yield* rowOf(world, ready.resourceId))?.processing_status).toBe('ready');
            const newCalls = (yield* world.storage.calls).slice(callsBefore);
            // Only the ready asset reached the provider; a row that is not ready is refused before any call.
            expect(newCalls.map(({ operation }) => operation)).toEqual(['stat']);
          }),
        ),
    );

    suite.effect(
      'Current never repeats an old answer: a replaced object, a missing object, an outage and a later revocation each change the next answer, and a new upload leaves the earlier asset alone',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* currentIsLive() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const granted = yield* grantOnly(world, seeded, { keys: [CURRENT], principalId: CURRENT_HOLDER, slot: 12 });
            yield* reconcile(scenario);
            const a = yield* readyWithBytes(world, 'cur-a');
            const firstKind = ({ entries }: Effect.Success<ReturnType<typeof currentAs>>) => entries[0]?.kind;
            const kindOf = (ref: MediaRef, options: Parameters<typeof currentAs>[3] = {}) =>
              currentAs(world, CURRENT_HOLDER, [ref], options).pipe(Effect.map(firstKind));
            expect(yield* kindOf(a)).toBe('AVAILABLE');

            // A second upload B never changes the Current of A: A is still its own V1 with revision 1.
            const b = yield* readyWithBytes(world, 'cur-b');
            const both = yield* currentAs(world, CURRENT_HOLDER, [a, b]);
            expect(both.entries.map(({ kind }) => kind)).toEqual(['AVAILABLE', 'AVAILABLE']);
            expect(both.entries.map((entry) => (entry.kind === 'AVAILABLE' ? entry.current.revision : 0))).toEqual([
              1, 1,
            ]);

            // The object of A is replaced by a longer one out of band: the next answer is not AVAILABLE, nothing is closed.
            const key = deriveMediaStorageKey({ mediaAssetId: a.resourceId, tenantId: scenario.tenantId });
            yield* world.storage.service.put({
              body: Stream.make(encoder.encode('another and a longer body than the confirmed one')),
              contentType: 'application/pdf',
              key,
            });
            expect(yield* kindOf(a)).toBe('CURRENT_UNVERIFIED');
            expect((yield* rowOf(world, a.resourceId))?.processing_status).toBe('ready');
            // The very same bytes are put back: the next answer follows the provider again, with no memory of the last one.
            yield* world.storage.service.put({ body: Stream.make(content), contentType: 'application/pdf', key });
            expect(yield* kindOf(a)).toBe('AVAILABLE');

            // A provider that holds no object for a ready row: unverified, never ABSENT, never corruption.
            const emptyProvider = yield* makeInMemoryObjectStorage();
            expect(yield* kindOf(a, { storage: emptyProvider.service })).toBe('CURRENT_UNVERIFIED');
            // A provider outage is UNAVAILABLE for this request and changes nothing durable.
            const outage: ObjectStorageService = {
              ...world.storage.service,
              stat: () =>
                Effect.fail(
                  new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'fault injection' }),
                ),
            };
            for (let attempt = 0; attempt < 3; attempt += 1) {
              expect(yield* kindOf(a, { storage: outage })).toBe('UNAVAILABLE');
            }
            expect((yield* rowOf(world, a.resourceId))?.processing_status).toBe('ready');
            expect(yield* kindOf(a)).toBe('AVAILABLE');

            // An unreachable decision engine fails the whole call closed: no entry at all, and the provider is not asked.
            const callsBefore = yield* providerCalls(world);
            const unavailable = yield* failedWith(currentAs(world, CURRENT_HOLDER, [a], { runtime: 'dead' }));
            expect(Schema.is(ReadPermissionUnavailable)(unavailable)).toBe(true);
            expect(yield* providerCalls(world)).toBe(callsBefore);

            // Revoking the grant stops the very next call: the earlier AVAILABLE is no evidence.
            yield* scenario.admin.unsafe(
              `update core.access_assignments set status = 'revoked' where tenant_id = $1 and incarnation_id = $2`,
              [scenario.tenantId, granted.assignmentId],
            );
            yield* reconcile(scenario);
            const revoked = yield* attemptOf(currentAs(world, CURRENT_HOLDER, [a]));
            expect(revoked).toMatchObject({ gateRefused: true, ran: false });
            expect(yield* providerCalls(world)).toBe(callsBefore);
          }),
        ),
    );

    suite.effect(
      'an agent is refused Current even holding it through a role, and the refusal never reaches the provider',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* currentRefusals() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* insertRoleWithCells(scenario.admin, scenario.tenantId, {
              capabilityKeys: [CURRENT],
              catalogSnapshotId: seeded.bootstrapped.catalogSnapshotId,
              createdBy: OWNER,
              roleId: uid(920),
              roleRevisionId: uid(921),
              scopeId: seeded.tenantScope,
            });
            yield* insertMembership(scenario.admin, scenario.tenantId, {
              agentId: AGENT,
              kind: 'member',
              recordedBy: OWNER,
              scopeId: seeded.tenantScope,
            });
            yield* insertAssignment(scenario.admin, scenario.tenantId, {
              agentId: AGENT,
              assignedBy: OWNER,
              incarnationId: uid(922),
              roleId: uid(920),
              roleRevisionId: uid(921),
              scopeId: seeded.tenantScope,
            });
            yield* reconcile(scenario);
            const ref = yield* readyWithBytes(world, 'cur-agent');
            const callsBefore = yield* providerCalls(world);
            expect(yield* attemptOf(currentAs(world, AGENT, [ref]))).toMatchObject({ gateRefused: true, ran: false });
            expect(yield* providerCalls(world)).toBe(callsBefore);
          }),
        ),
    );
    suite.effect(
      "Current honours the selected company like metadata does: another company's asset is ABSENT, never FORBIDDEN, and a repeated ref is answered once per occurrence",
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* currentCompanyScope() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [CURRENT], principalId: CURRENT_HOLDER, slot: 12 });
            yield* reconcile(scenario);
            const own = yield* readyWithBytes(world, 'cur-co-own');
            const other = yield* readyWithBytes(world, 'cur-co-other');
            yield* scenario.admin.unsafe(
              `update core.media_assets set legal_entity_id = $3 where tenant_id = $1 and media_asset_id = $2`,
              [scenario.tenantId, other.resourceId, COMPANY_B],
            );
            const asCompanyA = yield* currentAs(world, CURRENT_HOLDER, [own, other, own], { legalEntityId: COMPANY_A });
            expect(asCompanyA.entries.map(({ kind }) => kind)).toEqual(['AVAILABLE', 'ABSENT', 'AVAILABLE']);
            // The tenant-wide owner sees both: the narrowing is the holder's selected company, not the asset.
            const asOwner = yield* currentAs(world, OWNER, [own, other]);
            expect(asOwner.entries.map(({ kind }) => kind)).toEqual(['AVAILABLE', 'AVAILABLE']);
          }),
        ),
    );
    suite.effect(
      "a requester's selected company narrows Current: another company's asset is ABSENT, exactly what an asset that never existed gets, the relayed gate decides on the requester's own right, and no company selected sees the whole tenant",
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* relayedCompanyScope() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [CURRENT], principalId: CURRENT_HOLDER, slot: 12 });
            yield* reconcile(scenario);
            const companyLess = yield* readyWithBytes(world, 'cur-rel-none');
            const inCompanyA = yield* readyWithBytes(world, 'cur-rel-a');
            const inCompanyB = yield* readyWithBytes(world, 'cur-rel-b');
            for (const [mediaAssetId, companyId] of [
              [inCompanyA.resourceId, COMPANY_A],
              [inCompanyB.resourceId, COMPANY_B],
            ] as const) {
              yield* scenario.admin.unsafe(
                `update core.media_assets set legal_entity_id = $3 where tenant_id = $1 and media_asset_id = $2`,
                [scenario.tenantId, mediaAssetId, companyId],
              );
            }
            const neverExisted = { ...inCompanyB, resourceId: uid(9901) };
            const asked = [companyLess, inCompanyA, inCompanyB, neverExisted] as const;
            // The gate decides a requester Catalog relays under a selected company exactly as it decides them in the
            // tenant context: the requester's own Current right, never the company, authorizes (`rights`).
            const relayedDecision = Effect.fn('CoreMediaAuthorizationTest.relayedCompanyDecision')(
              function* relayedCompanyDecision(principalId: string, legalEntityId: string) {
                return yield* world.live.boundGate.decide({
                  carrier: carrierOf(assetCurrentRead.descriptor),
                  legalEntityScope: 'optional',
                  now: DECISION_AT,
                  scope: relayedBy(yield* scenario.scopeFor(principalId, legalEntityId), 'catalog'),
                  target: targetOf(companyLess.resourceId),
                });
              },
            );
            for (const legalEntityId of [COMPANY_A, COMPANY_B]) {
              expect((yield* relayedDecision(CURRENT_HOLDER, legalEntityId)).outcome).toBe('ALLOWED');
              expect((yield* relayedDecision(PLAIN, legalEntityId)).outcome).toBe('DENIED');
            }
            // What the relayed requester then asks is run as that same requester under the same selected company.
            const relayedAs = (legalEntityId?: string) =>
              currentAs(world, CURRENT_HOLDER, asked, withOptional({}, 'legalEntityId', legalEntityId));
            const asCompanyA = yield* relayedAs(COMPANY_A);
            // The company-less asset and company A's own are available; company B's is the answer a missing asset gets.
            expect(asCompanyA.entries.map(({ kind }) => kind)).toEqual(['AVAILABLE', 'AVAILABLE', 'ABSENT', 'ABSENT']);
            expect(asCompanyA.entries[2]).toEqual({ kind: 'ABSENT', resourceRef: inCompanyB });
            expect(asCompanyA.entries[3]).toEqual({ kind: 'ABSENT', resourceRef: neverExisted });
            // The platform rule of an `optional` company: none selected is the whole tenant, so no narrowing at all.
            const asTenant = yield* relayedAs();
            expect(asTenant.entries.map(({ kind }) => kind)).toEqual(['AVAILABLE', 'AVAILABLE', 'AVAILABLE', 'ABSENT']);
            // The other company's holder sees the mirror image.
            const asCompanyB = yield* relayedAs(COMPANY_B);
            expect(asCompanyB.entries.map(({ kind }) => kind)).toEqual(['AVAILABLE', 'ABSENT', 'AVAILABLE', 'ABSENT']);
          }),
        ),
    );
    suite.effect(
      'a module that relays its requester gets Current only for a requester who holds it, only from an allow-listed module, and never any other media capability',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* relayedRequester() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [CURRENT], principalId: CURRENT_HOLDER, slot: 12 });
            yield* grantOnly(world, seeded, { keys: [METADATA, DOWNLOAD], principalId: METADATA_HOLDER, slot: 3 });
            yield* reconcile(scenario);
            const ref = yield* readyWithBytes(world, 'cur-relayed');
            const callsBefore = yield* providerCalls(world);

            // The gate's answer for a requester relayed by a module: the requester's own right decides, `rights`.
            const decisionFor = Effect.fn('CoreMediaAuthorizationTest.relayedDecision')(function* relayedDecision(
              descriptor: Parameters<typeof carrierOf>[0],
              principalId: string,
              appId: string,
            ) {
              return yield* world.live.boundGate.decide({
                carrier: carrierOf(descriptor),
                legalEntityScope: 'optional',
                now: DECISION_AT,
                scope: relayedBy(yield* scenario.scopeFor(principalId), appId),
                target: targetOf(ref.resourceId),
              });
            });
            const current = assetCurrentRead.descriptor;
            // Catalog and Content relay a requester who holds Current: allowed, and that very read answers the call.
            for (const module of ['catalog', 'content']) {
              expect((yield* decisionFor(current, CURRENT_HOLDER, module)).outcome).toBe('ALLOWED');
            }
            expect((yield* currentAs(world, CURRENT_HOLDER, [ref])).entries.map(({ kind }) => kind)).toEqual([
              'AVAILABLE',
            ]);
            // The module adds no permission: a requester without Current is refused, whoever relays them.
            for (const requester of [METADATA_HOLDER, PLAIN]) {
              for (const module of ['catalog', 'content']) {
                expect((yield* decisionFor(current, requester, module)).outcome).toBe('DENIED');
              }
            }
            // Only the allow-listed module may relay: another module, even for a holder, is refused by the gate.
            const otherModule = yield* decisionFor(current, CURRENT_HOLDER, 'pricing');
            expect(otherModule.outcome).toBe('DENIED');
            expect(otherModule.reasons.map(({ code }) => code)).toContain('deny.actor_unbound');
            // A relayed requester reaches no other Core Media capability: the carriers declare no module actor.
            for (const descriptor of [assetMetadataRead.descriptor, assetDownloadRead.descriptor]) {
              const decision = yield* decisionFor(descriptor, METADATA_HOLDER, 'catalog');
              expect(decision.outcome).toBe('DENIED');
              expect(decision.reasons.map(({ code }) => code)).toContain('deny.actor_forbidden');
            }
            // Refusals reached no provider: only the one allowed call stat'ed the object.
            const stats = (yield* world.storage.calls)
              .slice(callsBefore)
              .filter(({ operation }) => operation === 'stat');
            expect(stats).toHaveLength(1);
          }),
        ),
    );
    suite.effect(
      'the document owner workload gets the bytes of exactly the linked asset: no other asset, tenant, company, workload or person gets them through it',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* ownerWorkloadExactAsset() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [METADATA], principalId: METADATA_HOLDER, slot: 3 });
            yield* reconcile(scenario);
            const linked = yield* readyWithBytes(world, 'owner-linked');
            const unlinked = yield* readyWithBytes(world, 'owner-unlinked');
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: DOCUMENT_OWNER_WORKLOAD });
            // The binding alone reaches nothing: without a link the asset is the answer a missing one gets.
            expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(downloadAs(world, SYSTEM_MACHINE, linked)))).toBe(
              true,
            );
            yield* linkAs(world, OWNER, linked, 'LINK', 'owner-link');
            yield* linkAs(world, OWNER, linked, 'LINK', 'owner-link-again');
            expect(yield* activeLinkCount(world, linked)).toBe(1);

            const download = yield* downloadAs(world, SYSTEM_MACHINE, linked);
            expect(yield* bodyOf(download)).toEqual(Buffer.from(content));
            expect(yield* downloadEventCount(world, linked)).toBe(1);
            const callsBefore = yield* providerCalls(world);

            // Another asset of the same tenant, an id that does not exist and another tenant's ref.
            for (const ref of [unlinked, refOf(scenario.tenantId, uid(999)), refOf(uid(998), linked.resourceId)]) {
              expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(downloadAs(world, SYSTEM_MACHINE, ref)))).toBe(
                true,
              );
            }
            // A company selected for a company-less asset, and none selected for a company's own asset.
            expect(
              Schema.is(ReadHandlerNotFound)(
                yield* failedWith(downloadAs(world, SYSTEM_MACHINE, linked, { legalEntityId: COMPANY_A })),
              ),
            ).toBe(true);
            const inCompanyA = yield* seedAsset(world, { legalEntityId: COMPANY_A });
            // The workload selects no company, so a company's own asset is never disclosed: the link is refused, not recorded.
            expect(
              Schema.is(MediaForbidden)(
                yield* failedWith(linkAs(world, OWNER, inCompanyA, 'LINK', 'owner-link-company')),
              ),
            ).toBe(true);
            expect(yield* activeLinkCount(world, inCompanyA)).toBe(0);
            for (const company of [{}, { legalEntityId: COMPANY_B }]) {
              expect(
                Schema.is(ReadHandlerNotFound)(
                  yield* failedWith(downloadAs(world, SYSTEM_MACHINE, inCompanyA, company)),
                ),
              ).toBe(true);
            }
            // No other machine, whatever else it is bound for, and no metadata-only person.
            yield* scenario.bindWorkload({ principalId: INTEGRATION_MACHINE, workloadKey: INGEST });
            yield* scenario.bindWorkload({ principalId: IMPORT_MACHINE, workloadKey: INTEGRITY_WORKLOAD });
            for (const principalId of [INTEGRATION_MACHINE, IMPORT_MACHINE, METADATA_HOLDER, PLAIN]) {
              expect(
                Schema.is(ReadPermissionDenied)(yield* readRefusalOf(downloadAs(world, principalId, linked))),
              ).toBe(true);
            }
            // The workload holds this one Read: not the metadata of the very asset it may download.
            expect(Schema.is(ReadPermissionDenied)(yield* readRefusalOf(readAs(world, SYSTEM_MACHINE, linked)))).toBe(
              true,
            );
            expect(yield* providerCalls(world)).toBe(callsBefore);
          }),
        ),
    );

    suite.effect(
      'two documents of one asset share no grant: each is read only through its own link, and a link of another or made-up document opens nothing',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* ownerWorkloadPerDocument() {
            yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* reconcile(scenario);
            const shared = yield* readyWithBytes(world, 'two-documents');
            const mislinked = yield* readyWithBytes(world, 'wrong-document');
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: DOCUMENT_OWNER_WORKLOAD });
            const refused = (ref: MediaRef, document: string | null) =>
              failedWith(downloadAs(world, SYSTEM_MACHINE, ref, { document })).pipe(
                Effect.map(Schema.is(ReadHandlerNotFound)),
              );
            const bytes = (ref: MediaRef, document: string) =>
              downloadAs(world, SYSTEM_MACHINE, ref, { document }).pipe(Effect.flatMap(bodyOf));

            yield* linkAs(world, OWNER, shared, 'LINK', 'link-a', { resourceId: 'document-a' });
            // The link of document A is no grant for document B of the same asset, nor for a caller naming none.
            expect(yield* bytes(shared, 'document-a')).toEqual(Buffer.from(content));
            expect(yield* refused(shared, 'document-b')).toBe(true);
            expect(yield* refused(shared, null)).toBe(true);
            yield* linkAs(world, OWNER, shared, 'LINK', 'link-b', { resourceId: 'document-b' });
            yield* linkAs(world, OWNER, shared, 'END', 'end-a', { resourceId: 'document-a' });
            expect(yield* refused(shared, 'document-a')).toBe(true);
            expect(yield* bytes(shared, 'document-b')).toEqual(Buffer.from(content));

            yield* linkAs(world, OWNER, mislinked, 'LINK', 'link-wrong', { resourceId: 'made-up-document' });
            expect(yield* refused(mislinked, 'document-a')).toBe(true);
            expect(yield* refused(mislinked, 'document-b')).toBe(true);
          }),
        ),
    );

    suite.effect(
      'only a person with the link capability changes a document link; ending one link or the binding stops the next download and leaves the other assets',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* ownerWorkloadRevocation() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [DOWNLOAD], principalId: DOWNLOAD_HOLDER, slot: 13 });
            yield* grantOnly(world, seeded, { keys: [LINK], mode: 'propose', principalId: PROPOSE_HOLDER, slot: 14 });
            yield* reconcile(scenario);
            const first = yield* readyWithBytes(world, 'revoke-first');
            const second = yield* readyWithBytes(world, 'revoke-second');
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: DOCUMENT_OWNER_WORKLOAD });

            // The owner workload cannot widen what it reads, and neither downloading nor proposing links an asset.
            const byWorkload = yield* refusalOf(linkAs(world, SYSTEM_MACHINE, first, 'LINK', 'by-workload'));
            expect(reasonsOfAction(byWorkload)).toContain('deny.workload_forbidden');
            for (const principalId of [DOWNLOAD_HOLDER, PROPOSE_HOLDER, PLAIN, AGENT]) {
              expect(yield* failedWith(linkAs(world, principalId, first, 'LINK', `by-${principalId}`))).toBeDefined();
            }
            expect(yield* activeLinkCount(world, first)).toBe(0);
            // A document of another tenant is not linked.
            expect(
              Schema.is(MediaAssetNotFound)(
                yield* failedWith(linkAs(world, OWNER, first, 'LINK', 'foreign-document', { tenantId: uid(998) })),
              ),
            ).toBe(true);
            expect(yield* activeLinkCount(world, first)).toBe(0);

            yield* linkAs(world, OWNER, first, 'LINK', 'link-first');
            yield* linkAs(world, OWNER, second, 'LINK', 'link-second');
            // A transfer authorized at its start finishes after the link ended; the next request is refused.
            const started = yield* downloadAs(world, SYSTEM_MACHINE, first);
            yield* linkAs(world, OWNER, first, 'END', 'end-first');
            expect(yield* bodyOf(started)).toEqual(Buffer.from(content));
            expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(downloadAs(world, SYSTEM_MACHINE, first)))).toBe(
              true,
            );
            expect(yield* bodyOf(yield* downloadAs(world, SYSTEM_MACHINE, second))).toEqual(Buffer.from(content));
            // The same holds for the workload binding.
            yield* scenario.revokeWorkload({ principalId: SYSTEM_MACHINE, workloadKey: DOCUMENT_OWNER_WORKLOAD });
            expect(
              Schema.is(ReadPermissionDenied)(yield* readRefusalOf(downloadAs(world, SYSTEM_MACHINE, second))),
            ).toBe(true);
            // Neither ending the last link nor naming a different document turns a Core grant into owner access.
            expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, first)))).toBe(
              true,
            );
            expect(
              Schema.is(ReadHandlerNotFound)(
                yield* failedWith(downloadAs(world, DOWNLOAD_HOLDER, second, { document: 'other' })),
              ),
            ).toBe(true);
          }),
        ),
    );
    suite.effect('replaying END after losing the entire link history keeps person reads closed after release', () =>
      withMediaWorld((world) =>
        Effect.gen(function* restoredEndedLink() {
          yield* seedMediaTenant(world);
          const { scenario } = world;
          yield* reconcile(scenario);
          const asset = yield* readyWithBytes(world, 'snapshot-before-link');
          expect(yield* bodyOf(yield* downloadAs(world, OWNER, asset))).toEqual(Buffer.from(content));
          yield* linkAs(world, OWNER, asset, 'LINK', 'after-snapshot');
          yield* linkAs(world, OWNER, asset, 'END', 'ended-after-snapshot');

          // Restore the link table to the snapshot taken while the asset was standalone.
          const held = makeMediaRestoreHold(parseRestoreHold(jsonText([{ tenantId: scenario.tenantId }])));
          const lost = yield* scenario.admin.unsafe<{ ended: boolean }>(
            `delete from core.media_links where tenant_id = $1 and media_asset_id = $2
               returning deleted_at is not null as ended`,
            [scenario.tenantId, asset.resourceId],
          );
          expect(lost).toEqual([{ ended: true }]);
          yield* linkAs(world, OWNER, asset, 'END', 'replay-after-restore', {}, held);

          // Both read helpers use the released hold.
          expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(readAs(world, OWNER, asset)))).toBe(true);
          expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(downloadAs(world, OWNER, asset)))).toBe(true);
        }),
      ),
    );
    suite.effect(
      'a new document link needs the download permission of the linking person on that asset; ending one does not',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* linkNeedsDownload() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [LINK], principalId: RENAME_HOLDER, slot: 1 });
            yield* grantOnly(world, seeded, { keys: [LINK, DOWNLOAD], principalId: DOWNLOAD_HOLDER, slot: 2 });
            yield* reconcile(scenario);
            const asset = yield* seedAsset(world);

            // An existing and a missing asset are refused alike, and nothing is recorded.
            for (const [ref, key] of [
              [asset, 'link-without-download'],
              [refOf(scenario.tenantId, uid(999)), 'link-missing-without-download'],
            ] as const) {
              expect(Schema.is(MediaForbidden)(yield* failedWith(linkAs(world, RENAME_HOLDER, ref, 'LINK', key)))).toBe(
                true,
              );
            }
            expect(yield* activeLinkCount(world, asset)).toBe(0);

            yield* linkAs(world, DOWNLOAD_HOLDER, asset, 'LINK', 'link-with-download');
            expect(yield* activeLinkCount(world, asset)).toBe(1);
            // Ending a link discloses nothing.
            yield* linkAs(world, RENAME_HOLDER, asset, 'END', 'end-without-download');
            expect(yield* activeLinkCount(world, asset)).toBe(0);
          }),
        ),
    );
    suite.effect(
      'a restore hold blocks LINK but operator recovery restores protection even when the first link postdates the backup',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* heldTenantLinks() {
            yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* reconcile(scenario);
            const asset = yield* readyWithBytes(world, 'held-links');
            const other = yield* readyWithBytes(world, 'held-links-other');
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: DOCUMENT_OWNER_WORKLOAD });
            yield* linkAs(world, OWNER, asset, 'LINK', 'before-hold');
            expect(yield* activeLinkCount(world, asset)).toBe(1);

            const held = makeMediaRestoreHold(parseRestoreHold(jsonText([{ tenantId: scenario.tenantId }])));
            // Outside reconciliation, END on a standalone asset is still a no-op.
            yield* linkAs(world, OWNER, other, 'END', 'no-such-link');
            expect(yield* bodyOf(yield* downloadAs(world, OWNER, other))).toEqual(Buffer.from(content));
            // Held: no new link, and nothing is recorded.
            expect(
              Schema.is(MediaUnavailable)(
                yield* failedWith(linkAs(world, OWNER, other, 'LINK', 'while-held', {}, held)),
              ),
            ).toBe(true);
            expect(yield* activeLinkCount(world, other)).toBe(0);
            // Held: the operator ends the link the restore brought back, and the workload then reads nothing.
            yield* linkAs(world, OWNER, asset, 'END', 'end-while-held', {}, held);
            expect(yield* activeLinkCount(world, asset)).toBe(0);
            expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(downloadAs(world, SYSTEM_MACHINE, asset)))).toBe(
              true,
            );

            // No row in the snapshot: reconstruct the missing restriction, never a live link. Read helpers
            // use the released hold, so the restriction must survive the end of reconciliation.
            yield* linkAs(world, OWNER, other, 'END', 'unmatched-held', {}, held);
            expect(yield* bodyOf(yield* downloadAs(world, OWNER, other))).toEqual(Buffer.from(content));
            expect(
              Schema.is(MediaForbidden)(
                yield* failedWith(linkAs(world, OWNER, other, 'RECOVER_RESTRICTION', 'not-approved', {}, held)),
              ),
            ).toBe(true);
            const recovery = makeMediaRestoreHold(
              parseRestoreHold(
                jsonText([
                  {
                    restrictions: [
                      {
                        mediaAssetId: other.resourceId,
                        principalId: OWNER,
                        resourceId: 'datasheet-1',
                        resourceType: 'commerce.catalog.document-assignment',
                      },
                    ],
                    tenantId: scenario.tenantId,
                  },
                ]),
              ),
            );
            yield* linkAs(world, OWNER, other, 'RECOVER_RESTRICTION', 'restore-missing', {}, recovery);
            yield* linkAs(world, OWNER, other, 'RECOVER_RESTRICTION', 'restore-missing-again', {}, recovery);
            const history = yield* scenario.admin.unsafe<{ ended: boolean }>(
              `select deleted_at = created_at as ended from core.media_links
               where tenant_id = $1 and media_asset_id = $2 and link_source = 'system'`,
              [scenario.tenantId, other.resourceId],
            );
            expect(history).toEqual([{ ended: true }]);
            expect(yield* activeLinkCount(world, other)).toBe(0);
            const before = yield* providerCalls(world);
            expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(readAs(world, OWNER, other)))).toBe(true);
            for (const principal of [OWNER, SYSTEM_MACHINE]) {
              expect(Schema.is(ReadHandlerNotFound)(yield* failedWith(downloadAs(world, principal, other)))).toBe(true);
            }
            expect(yield* providerCalls(world)).toBe(before);
            // Only a new authorized LINK after release can reopen the workload path.
            yield* linkAs(world, OWNER, other, 'LINK', 'reconciled-link');
            expect(yield* bodyOf(yield* downloadAs(world, SYSTEM_MACHINE, other))).toEqual(Buffer.from(content));
          }),
        ),
    );

    suite.effect(
      'a disposed asset answers every governed reader as erased or unverified, without the provider, and stays absent to whoever it was absent for',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* disposedReaders() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [DOWNLOAD], principalId: DOWNLOAD_HOLDER, slot: 1 });
            yield* grantOnly(world, seeded, { keys: [METADATA], principalId: METADATA_HOLDER, slot: 2 });
            yield* grantOnly(world, seeded, { keys: [CURRENT], principalId: CURRENT_HOLDER, slot: 3 });
            yield* grantOnly(world, seeded, { keys: DISPOSER, principalId: DISPOSE_HOLDER, slot: 4 });
            yield* reconcile(scenario);
            const linked = yield* readyWithBytes(world, 'disposed-linked');
            const standalone = yield* readyWithBytes(world, 'disposed-standalone');
            yield* disposeAs(world, DISPOSE_HOLDER, standalone, 'dispose-standalone');
            const inCompanyA = yield* seedAsset(world, { legalEntityId: COMPANY_A });
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: DOCUMENT_OWNER_WORKLOAD });
            yield* linkAs(world, OWNER, linked, 'LINK', 'link-before');
            yield* disposeAs(world, DISPOSE_HOLDER, linked, 'dispose-linked');
            yield* disposeAs(world, DISPOSE_HOLDER, inCompanyA, 'dispose-company');
            const callsBefore = yield* providerCalls(world);

            // Core-only readers cannot learn that a linked document was disposed of.
            expect(yield* absent(downloadAs(world, DOWNLOAD_HOLDER, linked))).toBe(true);
            expect(yield* absent(readAs(world, METADATA_HOLDER, linked))).toBe(true);
            expect(yield* erased(downloadAs(world, SYSTEM_MACHINE, linked))).toBe(true);
            expect(yield* absent(downloadAs(world, SYSTEM_MACHINE, linked, { document: 'another' }))).toBe(true);
            expect(yield* erased(downloadAs(world, OWNER, inCompanyA, { legalEntityId: COMPANY_A }))).toBe(true);
            for (const ref of [inCompanyA, refOf(uid(998), linked.resourceId), refOf(scenario.tenantId, uid(999))]) {
              expect(yield* absent(downloadAs(world, OWNER, ref, { legalEntityId: COMPANY_B }))).toBe(true);
            }

            expect(yield* erased(downloadAs(world, DOWNLOAD_HOLDER, standalone))).toBe(true);
            const metadata = yield* readAs(world, METADATA_HOLDER, standalone);
            expect(metadata).toMatchObject({
              contentDisposal: { copies: 'not_covered', status: 'requested' },
              contentVerified: false,
              displayFilename: 'erased',
              processingStatus: 'ready',
            });
            expect(metadata).not.toHaveProperty('byteSize');
            expect(metadata).not.toHaveProperty('contentSha256');
            expect(yield* absent(readAs(world, OWNER, inCompanyA, { legalEntityId: COMPANY_B }))).toBe(true);

            expect((yield* currentAs(world, CURRENT_HOLDER, [linked])).entries).toEqual([
              { kind: 'CURRENT_UNVERIFIED', resourceRef: linked },
            ]);
            expect((yield* currentAs(world, OWNER, [inCompanyA], { legalEntityId: COMPANY_B })).entries).toEqual([
              { kind: 'ABSENT', resourceRef: inCompanyA },
            ]);

            // No new link; the link that was there before can still be ended.
            const relink = linkAs(world, OWNER, linked, 'LINK', 'link-after', { resourceId: 'another' });
            expect(yield* erased(relink)).toBe(true);
            expect(yield* activeLinkCount(world, linked)).toBe(1);
            yield* linkAs(world, OWNER, linked, 'END', 'end-after');
            expect(yield* absent(downloadAs(world, SYSTEM_MACHINE, linked))).toBe(true);
            expect(yield* activeLinkCount(world, linked)).toBe(0);
            expect(yield* providerCalls(world)).toBe(callsBefore);
          }),
        ),
    );

    suite.effect(
      'disposal is its own critical permission: every other media grant, a member, an admin and an owner without a role are refused and nothing is written, while its holder disposes',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* disposalPermission() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const others = [UPLOAD, CONFIRM, METADATA, RENAME, DOWNLOAD, CURRENT, LINK];
            yield* grantOnly(world, seeded, { keys: others, principalId: RENAME_HOLDER, slot: 1 });
            yield* grantOnly(world, seeded, { keys: DISPOSER, principalId: DISPOSE_HOLDER, slot: 2 });
            yield* grantOnly(world, seeded, { keys: [DISPOSE], principalId: CONFIRM_HOLDER, slot: 3 });
            yield* memberWithoutRole(world, seeded, PLAIN, 'member');
            yield* memberWithoutRole(world, seeded, ADMIN_ONLY, 'member');
            yield* memberWithoutRole(world, seeded, ADMIN_ONLY, 'owner');
            yield* reconcile(scenario);
            const asset = yield* seedAsset(world);

            for (const principalId of [RENAME_HOLDER, PLAIN, ADMIN_ONLY]) {
              const refusal = yield* refusalOf(
                disposeAs(world, principalId, asset, `dispose-${principalId.slice(-2)}`),
              );
              expect(reasonsOfAction(refusal), principalId.slice(-2)).toContain('deny.insufficient_grant');
            }
            // Who may request but not record is told so by the gate before anything is withheld or cleared.
            const unrecordable = yield* failedWith(disposeAs(world, CONFIRM_HOLDER, asset, 'dispose-unrecordable'));
            expect(Schema.is(MediaForbidden)(unrecordable)).toBe(true);
            expect(yield* disposalCount(world)).toBe(0);
            expect((yield* rowOf(world, asset.resourceId))?.display_filename).toBe('Brochure.pdf');

            expect(yield* disposeAs(world, DISPOSE_HOLDER, asset, 'dispose-holder')).toMatchObject({
              status: 'requested',
            });
            expect((yield* rowOf(world, asset.resourceId))?.display_filename).toBe('erased');
            // The disposal grant reads and renames nothing.
            expect(yield* attemptOf(readAs(world, DISPOSE_HOLDER, asset))).toMatchObject({ gateRefused: true });
            expect(yield* attemptOf(renameAs(world, DISPOSE_HOLDER, asset, 'dispose-rename'))).toMatchObject({
              gateRefused: true,
            });
          }),
        ),
    );

    suite.effect(
      'a proposal-only holder, an agent and every machine are stopped before the disposal handler, a bound workload included',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* notRunnable() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            yield* grantOnly(world, seeded, { keys: [DISPOSE], mode: 'propose', principalId: PROPOSE_HOLDER, slot: 1 });
            yield* scenario.bindWorkload({ principalId: SYSTEM_MACHINE, workloadKey: INGEST });
            yield* reconcile(scenario);
            const asset = yield* seedAsset(world);

            const proposal = yield* refusalOf(disposeAs(world, PROPOSE_HOLDER, asset, 'propose-holder'));
            expect(Schema.is(ActionPermissionDenied)(proposal) ? proposal.code : undefined).toBe(
              'action_approval_required',
            );
            // This host parks no proposal for a Core Action, so asking for one fails closed too.
            expect(
              Exit.isFailure(
                yield* disposeAs(world, PROPOSE_HOLDER, asset, 'propose-intent', { intent: 'propose' }).pipe(
                  Effect.exit,
                ),
              ),
            ).toBe(true);
            // An agent holds no Assignment of its own, and no machine carrier admits disposal.
            for (const principalId of [AGENT, SYSTEM_MACHINE, INTEGRATION_MACHINE, IMPORT_MACHINE]) {
              const exit = yield* disposeAs(world, principalId, asset, `machine-${principalId.slice(-2)}`).pipe(
                Effect.exit,
              );
              expect(Exit.isFailure(exit), principalId.slice(-2)).toBe(true);
              const failure = failureOf(exit);
              expect(Schema.is(ActionPermissionDenied)(failure), principalId.slice(-2)).toBe(true);
            }
            expect(yield* disposalCount(world)).toBe(0);
            expect((yield* rowOf(world, asset.resourceId))?.display_filename).toBe('Brochure.pdf');
          }),
        ),
    );

    suite.effect(
      'a disposal grant reaches no other tenant, a company role none at all, and a selected company only its own and company-less assets',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* disposalScope() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const foreignTenantId = uid(90);
            yield* world.bootstrapForeign({
              legalEntityIds: [uid(91)],
              principalId: FOREIGN_OWNER,
              tenantId: foreignTenantId,
            });
            yield* grantOnly(world, seeded, {
              keys: [DISPOSE],
              legalEntityId: COMPANY_A,
              principalId: UPLOAD_HOLDER,
              slot: 1,
            });
            yield* grantOnly(world, seeded, { keys: DISPOSER, principalId: DISPOSE_HOLDER, slot: 2 });
            yield* reconcile(scenario);
            const inA = yield* seedAsset(world, { legalEntityId: COMPANY_A });
            const inB = yield* seedAsset(world, { legalEntityId: COMPANY_B });
            const foreign = yield* seedAsset(world, { tenantId: foreignTenantId });

            for (const legalEntityId of [COMPANY_A, undefined]) {
              const refusal = yield* refusalOf(
                disposeAs(world, UPLOAD_HOLDER, inA, `company-role-${legalEntityId ?? 'none'}`, {
                  ...withOptional({}, 'legalEntityId', legalEntityId),
                }),
              );
              expect(reasonsOfAction(refusal)).toContain('deny.insufficient_grant');
            }
            for (const [key, ref] of [
              ['other-company', inB],
              ['foreign-ref', foreign],
              ['foreign-id', refOf(scenario.tenantId, foreign.resourceId)],
              ['unknown-id', refOf(scenario.tenantId, uid(92))],
            ] as const) {
              const failure = yield* failedWith(
                disposeAs(world, DISPOSE_HOLDER, ref, key, { legalEntityId: COMPANY_A }),
              );
              expect(Schema.is(MediaAssetNotFound)(failure), key).toBe(true);
            }
            expect(yield* disposalCount(world)).toBe(0);

            yield* disposeAs(world, DISPOSE_HOLDER, inA, 'own-company', { legalEntityId: COMPANY_A });
            // With no company selected the tenant-wide grant reaches every company's asset.
            yield* disposeAs(world, DISPOSE_HOLDER, inB, 'tenant-wide');
            expect((yield* rowOf(world, inB.resourceId))?.display_filename).toBe('erased');
          }),
        ),
    );

    suite.effect(
      'a disposal grant revoked before the request runs stops it, and a committed reply is not replayed to the former holder',
      () =>
        withMediaWorld((world) =>
          Effect.gen(function* revokedBeforeRun() {
            const seeded = yield* seedMediaTenant(world);
            const { scenario } = world;
            const granted = yield* grantOnly(world, seeded, {
              keys: DISPOSER,
              principalId: DISPOSE_HOLDER,
              slot: 1,
            });
            yield* reconcile(scenario);
            const first = yield* seedAsset(world);
            const second = yield* seedAsset(world);
            yield* disposeAs(world, DISPOSE_HOLDER, first, 'while-granted');
            const written = yield* disposalCount(world);

            yield* scenario.admin.unsafe(
              `update core.access_assignments set status = 'revoked' where tenant_id = $1 and incarnation_id = $2`,
              [scenario.tenantId, granted.assignmentId],
            );
            yield* reconcile(scenario);

            const refusal = yield* refusalOf(disposeAs(world, DISPOSE_HOLDER, second, 'after-revocation'));
            expect(reasonsOfAction(refusal)).toContain('deny.insufficient_grant');
            expect(
              Exit.isFailure(yield* disposeAs(world, DISPOSE_HOLDER, first, 'while-granted').pipe(Effect.exit)),
            ).toBe(true);
            expect(yield* disposalCount(world)).toBe(written);
          }),
        ),
    );
  },
);
