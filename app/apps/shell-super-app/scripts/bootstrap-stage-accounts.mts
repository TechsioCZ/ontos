// @effect-diagnostics nodeBuiltinImport:off processEnv:off -- Existing compatibility boundary; expires: 2026-12-31.
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { TenantAccessBootstrapLive } from '@app/core-runtime/access/bootstrap';
import {
  AccessChangesStoreLive,
  makeAccessChangesDrizzleStore,
} from '@app/core-runtime/access/changes/persistence/drizzle-store';
import { AccessChangesStore } from '@app/core-runtime/access/changes/role-revision';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { approvedCatalogPins, readApprovedAccessCatalog } from '@app/core-runtime/access/catalog';
import { makeAccessCatalogSnapshotWriterLive } from '@app/core-runtime/access/intent/catalog-snapshot-writer';
import { AccessMembershipStoreLive } from '@app/core-runtime/access/intent/memberships';
import { AccessPeopleStoreLive } from '@app/core-runtime/access/intent/people-store';
import { AccessProjectionCompiler } from '@app/core-runtime/access/intent/projection-compiler';
import { AccessProjectionWriterLive } from '@app/core-runtime/access/intent/projection-writer';
import { AccessTeamStoreLive } from '@app/core-runtime/access/intent/teams';
import { TenantIntentLoaderLive } from '@app/core-runtime/access/intent/tenant-intent-loader';
import { AccessWriteJournalStoreLive } from '@app/core-runtime/access/lifecycle/persistence/journal-store';
import type { SpiceDbConfigValue } from '@app/core-runtime/access/spicedb-config';
import { CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS, makeCoreDatabase } from '@app/core-runtime/db/client';
import type { CoreDatabase } from '@app/core-runtime/db/client';
import { readStageAccountsFileContents } from '@app/core-runtime/install/stage-accounts-file';
import { loadStageContextBootstrapConfiguration } from '@app/core-runtime/install/stage-context-bootstrap';
import type { InstallationRuntime } from '@app/core-runtime/install/stage-context-bootstrap';
import {
  AccessWorkloadSchema,
  ActiveApplicationCompositionConfigLive,
  DatabaseConfig,
  makeDatabaseIdentityEnrollmentLive,
} from '@app/core-runtime';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import type {
  AccessCatalogModule,
  DatabaseConnectionError,
  DatabaseConnectionPair,
  DatabaseIdentityEnrollmentContext,
} from '@app/core-runtime';
import { ConfigProvider, Console, Effect, Exit, FileSystem, Layer, Path, Redacted, Schema, Stdio } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { AuthDatabaseForExpectedRoleLive } from '../api/auth/db/client.ts';
import type { AuthDatabaseConnectionError } from '../api/auth/db/connection-error.ts';
import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../api/database-identity-enrollment.ts';
import {
  StageAccountsBootstrapError,
  stageAccountsDatabases,
  stageAccountsDryRunLines,
  stageAccountsExecutionOf,
  stageAccountsFailureLine,
  stageAttachmentLine,
  stageDepartureLine,
} from '../api/auth/stage-accounts-bootstrap-contract.ts';
import type {
  StageAccountsBootstrapConfig,
  StageAccountsExecution,
  StageAccountsFileReader,
} from '../api/auth/stage-accounts-bootstrap-contract.ts';
import {
  bootstrapStageAccounts,
  loadStageAccountsConfiguration,
  rehearseStageAccounts,
} from '../api/auth/stage-accounts-bootstrap-runtime-infrastructure.ts';
import { ShellInstalledModuleCatalogLive, installedModuleCatalog } from '../api/modules/installed-module-catalog.ts';
import type { ShellInstalledCatalog } from '../api/modules/installed-module-catalog.ts';

/*
 * The pinned catalog artifact (O69) also names the workload keys the composition's carriers declare
 * (`accessWorkload`). Core knows no deployment's workload keys, so this process root reads them as data;
 * a stale artifact is caught by the `authorization:catalog:artifact:check` drift check, not here.
 */
const AUTHORIZATION_CATALOG_ARTIFACT_PATH = 'topology/authorization-catalog.json';

const DeclaredWorkloadKeysSchema = Schema.Struct({
  declaredWorkloadKeys: Schema.Array(AccessWorkloadSchema.fields.workloads.value).check(Schema.isUnique()),
});

/** The workload keys an operator accounts file may bind: exactly the ones the reviewed composition declares. */
export const stageDeclaredWorkloadKeys = Effect.gen(function* loadDeclaredWorkloadKeys() {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const artifactPath = path.resolve(import.meta.dirname, '../../../', AUTHORIZATION_CATALOG_ARTIFACT_PATH);
  const source = yield* fileSystem.readFileString(artifactPath).pipe(
    Effect.mapError(
      () =>
        new StageAccountsBootstrapError({
          code: 'stage_accounts_configuration_invalid',
          reason: `The access catalog artifact ${AUTHORIZATION_CATALOG_ARTIFACT_PATH} could not be read`,
        }),
    ),
  );
  // The artifact is data until it is decoded: one without the declared workload keys fails the run instead of
  // admitting a workload nobody declared.
  const artifact = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(DeclaredWorkloadKeysSchema))(source).pipe(
    Effect.mapError(
      () =>
        new StageAccountsBootstrapError({
          code: 'stage_accounts_configuration_invalid',
          reason: 'The access catalog artifact does not name the declared workload keys',
        }),
    ),
  );
  return new Set(artifact.declaredWorkloadKeys);
});

/**
 * The declarations a stage tenant's release is compiled from (#2249): exactly what the approved deployments pin,
 * the Shell's own pin and one per installed module, read from the artifact or its retained copy. Actions, governed
 * reads, shell pages and field groups all come with them; a stage owner denied every read is not a bootstrap but a
 * broken tenant.
 */
const stageApprovedModules = Effect.fn('StageAccountsBootstrap.approvedModules')(function* approvedModulesEffect(
  catalog: ShellInstalledCatalog,
) {
  const path = yield* Path.Path;
  return yield* readApprovedAccessCatalog(
    path.resolve(import.meta.dirname, '../../../'),
    approvedCatalogPins(catalog.contracts, catalog.composition.shell.accessCatalogSha256),
  ).pipe(
    Effect.mapError(
      ({ reason }) =>
        new StageAccountsBootstrapError({
          code: 'stage_accounts_configuration_invalid',
          reason,
        }),
    ),
  );
});

/**
 * The release store of one stage run, over the administrative login: the runtime role only reads access catalog
 * releases (runtime-role-grants), so only this login publishes the first one. It is built from the store constructor,
 * never from `AccessChangesStoreLive`, which layer memoization would share with the runtime stores of the same graph.
 */
const stageReleasePublisher = (admin: DatabaseConnectionPair['admin']) =>
  Layer.effect(
    AccessChangesStore,
    makeCoreDatabase(admin, DATABASE_POOLS.operator).pipe(
      Effect.map(({ executor }) =>
        makeAccessChangesDrizzleStore({ enrollment: SHELL_DATABASE_IDENTITY_ENROLLMENT, executor }),
      ),
    ),
  );

/** One native installation graph, including the enrollment required by scoped identity bootstrap writes. */
export const makeStageInstallationRuntime = (
  database: Layer.Layer<CoreDatabase, DatabaseConnectionError>,
  engine: Layer.Layer<AccessProjectionCompiler>,
  /** The only store that publishes an access catalog release: the administrative login's (runtime-role-grants). */
  releasePublisher: Layer.Layer<AccessChangesStore, DatabaseConnectionError>,
  approvedCompositionRevision?: string,
) => {
  const memberships = AccessMembershipStoreLive;
  // The shell's own enrollment names the session-setting role this run connects as; the access stores and
  // the projection writer install every tenant scope from it, never from an assumed identity.
  const enrollment = makeDatabaseIdentityEnrollmentLive(SHELL_DATABASE_IDENTITY_ENROLLMENT);
  const platform = Layer.mergeAll(database, engine, enrollment);
  const stores = Layer.mergeAll(
    TenantIntentLoaderLive,
    AccessWriteJournalStoreLive,
    AccessChangesStoreLive,
    memberships,
    AccessPeopleStoreLive,
    AccessTeamStoreLive,
  ).pipe(Layer.provide(platform));
  const catalog = makeAccessCatalogSnapshotWriterLive(approvedCompositionRevision).pipe(
    Layer.provide(releasePublisher),
  );
  const writer = AccessProjectionWriterLive.pipe(Layer.provide(Layer.mergeAll(stores, platform)));
  const bootstrap = TenantAccessBootstrapLive.pipe(Layer.provide(Layer.mergeAll(stores, platform, catalog, writer)));
  return Layer.mergeAll(bootstrap, writer, catalog, stores, platform) satisfies Layer.Layer<
    InstallationRuntime | DatabaseIdentityEnrollmentContext,
    DatabaseConnectionError,
    SecureRandom.SecureRandom
  >;
};

/** What one stage accounts run connects to: both PostgreSQL identities, checked as one pair, and the stage engine. */
export interface StageAccountsConnections {
  /** `runtime` is `DATABASE_URL`, `admin` is `DATABASE_ADMIN_URL`: two distinct logins of one database. */
  readonly databases: DatabaseConnectionPair;
  readonly spiceDb: Redacted.Redacted<SpiceDbConfigValue>;
}

/**
 * Every pool this finite command opens is its own, whatever the container sets. The stage container sets
 * `ONTOS_DATABASE_POOL_SHARED=true` for its long-running app host, which alone installs the registry shared pools draw
 * from and turns sharing off for every finite child it starts (`finiteProcessEnvironment` in
 * `scripts/zerops/app-host.mts`, not importable from the Shell). An operator runs this command beside that host, so it
 * applies the same rule itself: without it, building a client fails with "Shared database pools require a scoped
 * process host registry" before any statement. Every other pool setting is still read from the environment.
 */
const FinitePoolsLive = ConfigProvider.layerAdd(ConfigProvider.fromEnvRecord({ ONTOS_DATABASE_POOL_SHARED: 'false' }), {
  asPrimary: true,
});

/**
 * The Better Auth store of a stage accounts run: a private pool of the administrative connection, whose session is
 * confirmed on its first statement to be the login `DATABASE_ADMIN_URL` names.
 */
export const makeStageAccountsAuthDatabase = (databases: DatabaseConnectionPair) =>
  AuthDatabaseForExpectedRoleLive(databases.admin).pipe(Layer.provide(FinitePoolsLive));

/**
 * The running composition, read from the active Application Composition the Shell serves: its deployment contracts
 * (each stage tenant's OntOS Search corpus is reconciled with exactly them), their approved catalog pins and the
 * revision the published release belongs to.
 */
const stageInstalledCatalog = ShellInstalledModuleCatalogLive.pipe(
  Layer.provide(ActiveApplicationCompositionConfigLive),
  Layer.provide(ActiveApplicationCompositionSourceLive),
  Layer.provide(FetchHttpClient.layer),
  Layer.build,
  Effect.flatMap((context) => Effect.provideContext(installedModuleCatalog, context)),
  Effect.scoped,
  Effect.mapError(
    () =>
      new StageAccountsBootstrapError({
        code: 'stage_accounts_configuration_invalid',
        reason: 'The active Application Composition could not be loaded',
      }),
  ),
);

/**
 * The whole graph of one stage accounts run, composed here because this script is a process root, and the only
 * composition the operator command and its integration test build: Core from `connections.databases.runtime`
 * (`DATABASE_URL`) and Better Auth from `connections.databases.admin` (`DATABASE_ADMIN_URL`), each on a private pool
 * (`FinitePoolsLive`). Core, its access writers, the projection writer and the revocation events the run records in its
 * own transaction share the runtime pool. Only the first access catalog release of an empty installation is published
 * over the administrative login (`stageReleasePublisher`), because the runtime role only reads releases. The engine
 * transport is opened with the graph and closed when the run ends.
 * Each client confirms on its first statement only that its session is the login of its own URL, so it cannot notice
 * two URLs swapped between the clients. What keeps them apart is this one function, which no caller can wire
 * differently; the integration test, which asserts through it that Better Auth's `session_user` is the administrative
 * login and Core's the runtime login; and Core's role check whenever it installs a scope (`scoped-transaction.ts`), which
 * fails closed for any role but the session-setting one its enrollment names, before Core reads or writes a tenant row.
 */
export const makeStageAccountsRuntime = (
  connections: StageAccountsConnections,
  approvedCompositionRevision?: string,
) => {
  const database = CoreDatabaseLive.pipe(
    Layer.provide(Layer.succeed(DatabaseConfig, connections.databases.runtime)),
    Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
  );
  const engine = Layer.effect(
    AccessProjectionCompiler,
    Effect.acquireRelease(
      Effect.sync(() => makeAccessProjectionTransport(Redacted.value(connections.spiceDb))),
      (transport) => Effect.sync(() => transport.close()),
    ).pipe(Effect.map((transport) => makeAccessProjectionCompiler(transport))),
  );
  return Layer.mergeAll(
    makeStageInstallationRuntime(
      database,
      engine,
      stageReleasePublisher(connections.databases.admin),
      approvedCompositionRevision,
    ),
    makeStageAccountsAuthDatabase(connections.databases),
  ).pipe(Layer.provide(FinitePoolsLive));
};

const invalid = (error: { readonly reason: string }) =>
  new StageAccountsBootstrapError({ code: 'stage_accounts_configuration_invalid', reason: error.reason });

/**
 * This command's connections, from the container's own environment: `DATABASE_URL` and `DATABASE_ADMIN_URL` must be
 * two distinct logins (the runtime login is never `postgres`) of the same server, port and database, refused before
 * either pool opens, and the engine is stage-private SpiceDB.
 */
const stageAccountsConnections = Effect.fn('StageAccountsBootstrap.connections')(function* stageAccountsConnectionsOf(
  databaseAdminUrl: string,
) {
  const stage = yield* loadStageContextBootstrapConfiguration().pipe(Effect.mapError(invalid));
  const databases = yield* stageAccountsDatabases({
    DATABASE_ADMIN_URL: databaseAdminUrl,
    DATABASE_URL: Redacted.value(stage.databaseUrl),
  });
  return { databases, spiceDb: stage.spiceDb } satisfies StageAccountsConnections;
});

/** A pool that cannot be opened is this command's failure, reported with the reason it recorded. */
const reportUnopenedPools = function reportUnopenedPools<Value, Requirements>(
  run: Effect.Effect<
    Value,
    AuthDatabaseConnectionError | DatabaseConnectionError | StageAccountsBootstrapError,
    Requirements
  >,
) {
  return run.pipe(
    Effect.catchTags({
      AuthDatabaseConnectionError: () =>
        new StageAccountsBootstrapError({
          code: 'stage_accounts_persistence_failed',
          reason: 'The stage authentication database could not be opened',
        }),
      DatabaseConnectionError: ({ reason }) =>
        new StageAccountsBootstrapError({ code: 'stage_accounts_persistence_failed', reason }),
    }),
  );
};

/** What one run releases: the running composition and the approved declarations its pins select. */
interface StageRelease {
  readonly catalog: ShellInstalledCatalog;
  readonly modules: readonly AccessCatalogModule[];
}

/** The dry run (the default): it rolls its move transaction back, writes nothing and prints what the real run would do. */
const dryRunOf = Effect.fn('StageAccountsBootstrap.dryRun')(function* dryRunEffect(
  configuration: StageAccountsBootstrapConfig,
  release: StageRelease,
  connections: StageAccountsConnections,
) {
  const rehearsal = yield* makeStageAccountsRuntime(connections, release.catalog.composition.revision).pipe(
    Layer.build,
    Effect.flatMap((context) =>
      Effect.provideContext(
        rehearseStageAccounts(configuration, {
          composition: { contracts: release.catalog.contracts },
          modules: release.modules,
        }),
        context,
      ),
    ),
    Effect.scoped,
    reportUnopenedPools,
  );
  yield* Effect.forEach(stageAccountsDryRunLines(rehearsal), (line) => Console.log(line), { discard: true });
});

/** The real run (`--commit`): it reconciles the file and prints what it did, every write of a replay included. */
const realRunOf = Effect.fn('StageAccountsBootstrap.realRun')(function* realRunEffect(
  configuration: StageAccountsBootstrapConfig,
  release: StageRelease,
  connections: StageAccountsConnections,
) {
  const result = yield* makeStageAccountsRuntime(connections, release.catalog.composition.revision).pipe(
    Layer.build,
    Effect.flatMap((context) =>
      Effect.provideContext(
        bootstrapStageAccounts(configuration, {
          composition: { contracts: release.catalog.contracts },
          modules: release.modules,
        }),
        context,
      ),
    ),
    Effect.scoped,
    reportUnopenedPools,
  );
  yield* Effect.forEach(
    result.accounts,
    (account) =>
      Console.log(
        `Stage accounts bootstrap complete (${account.authUser} auth user): tenant=${account.tenantId} legalEntity=${account.legalEntityId} principal=${account.principalId} owner=${account.owner} roles=${account.roles.join(',')} email=${account.email}`,
      ),
    { discard: true },
  );
  yield* Effect.forEach(result.attachments, (attachment) => Console.log(stageAttachmentLine(attachment, 'commit')), {
    discard: true,
  });
  yield* Effect.forEach(result.departures, (departure) => Console.log(stageDepartureLine(departure, 'commit')), {
    discard: true,
  });
  yield* Effect.forEach(
    result.endedConnectedApps,
    (app) =>
      Console.log(
        `Ended connected app "${app.clientName}" (${app.clientId}) of ${app.email}: tenant=${app.tenantId} grant=${app.grantId} was=${app.status} lastUsed=${app.lastUsedAt?.toISOString() ?? 'never'}`,
      ),
    { discard: true },
  );
  yield* Effect.forEach(
    result.retiredAccounts,
    (account) => Console.log(`Retired stage account ${account.email}: ${account.status}`),
    { discard: true },
  );
});

/** One run of the operator command: the real run for `commit`, else the dry run. */
const program = Effect.fn('StageAccountsBootstrap.program')(function* stageAccountsProgram(
  execution: StageAccountsExecution,
) {
  const catalog = yield* stageInstalledCatalog;
  const modules = yield* stageApprovedModules(catalog);
  const declaredWorkloadKeys = yield* stageDeclaredWorkloadKeys;
  const fileSystem = yield* FileSystem.FileSystem;
  const readAccountsFile: StageAccountsFileReader = (path) =>
    readStageAccountsFileContents(path).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
  const configuration = yield* loadStageAccountsConfiguration(readAccountsFile, declaredWorkloadKeys);
  const connections = yield* stageAccountsConnections(configuration.databaseAdminUrl);
  return yield* (execution === 'commit' ? realRunOf : dryRunOf)(configuration, { catalog, modules }, connections);
});

/**
 * The operator command line, read exactly (`stageAccountsExecutionOf`): no argument, or `--dry-run`, is the dry run, and
 * only the one argument `--commit` is the real run. Any other command line is refused with the two valid ones before
 * the command reads its file or opens a connection, so no spelling of a flag starts the real run by itself.
 */
export const makeStageAccountsCommand = function makeStageAccountsCommand<Failure, Requirements>(
  run: (execution: StageAccountsExecution) => Effect.Effect<void, Failure, Requirements>,
) {
  return Effect.gen(function* stageAccountsCommand() {
    const execution = yield* stageAccountsExecutionOf(yield* (yield* Stdio.Stdio).args);
    return yield* run(execution);
  });
};

export const main = makeStageAccountsCommand(program).pipe(
  Effect.tapError((failure) => Console.error(stageAccountsFailureLine(failure))),
  Effect.tapDefect(() => Console.error('Stage accounts bootstrap failed unexpectedly')),
);

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    Layer.effectDiscard(main).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
      Layer.build,
      Effect.scoped,
    ),
  );
  process.exitCode = Exit.isFailure(exit) ? 1 : 0;
}
