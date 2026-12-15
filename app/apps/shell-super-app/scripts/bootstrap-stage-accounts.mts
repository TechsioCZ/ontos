// @effect-diagnostics nodeBuiltinImport:off processEnv:off -- Existing compatibility boundary; expires: 2026-12-31.
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { TenantAccessBootstrapLive } from '@app/core-runtime/access/bootstrap';
import { AccessChangesStoreLive } from '@app/core-runtime/access/changes/persistence/drizzle-store';
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { approvedCatalogPins, readApprovedAccessCatalog } from '@app/core-runtime/access/catalog';
import { makeAccessCatalogSnapshotWriterLive } from '@app/core-runtime/access/intent/catalog-snapshot-writer';
import { AccessMembershipStoreLive } from '@app/core-runtime/access/intent/memberships';
import { AccessProjectionCompiler } from '@app/core-runtime/access/intent/projection-compiler';
import { AccessProjectionWriterLive } from '@app/core-runtime/access/intent/projection-writer';
import { TenantIntentLoaderLive } from '@app/core-runtime/access/intent/tenant-intent-loader';
import { AccessWriteJournalStoreLive } from '@app/core-runtime/access/lifecycle/persistence/journal-store';
import { CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { readStageAccountsFileContents } from '@app/core-runtime/install/stage-accounts-file';
import { loadStageContextBootstrapConfiguration } from '@app/core-runtime/install/stage-context-bootstrap';
import type { InstallationRuntime } from '@app/core-runtime/install/stage-context-bootstrap';
import { ActiveApplicationCompositionConfigLive, DatabaseConfig, parseDatabaseConfig } from '@app/core-runtime';
import { ActiveApplicationCompositionSourceLive } from '@app/core-runtime/modules/active-application-composition-source';
import type { DatabaseConnectionError } from '@app/core-runtime';
import { Console, Effect, Exit, Layer, Path } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { AuthConfig } from '../api/auth/config.ts';
import { AuthDatabaseLive } from '../api/auth/db/client.ts';
import { StageAccountsBootstrapError } from '../api/auth/stage-accounts-bootstrap-contract.ts';
import type { StageAccountsFileReader } from '../api/auth/stage-accounts-bootstrap-contract.ts';
import {
  bootstrapStageAccountsFromEnvironment,
  loadStageAccountsConfiguration,
} from '../api/auth/stage-accounts-bootstrap-runtime-infrastructure.ts';
import { ShellInstalledModuleCatalogLive, installedModuleCatalog } from '../api/modules/installed-module-catalog.ts';

/** Reads the operator accounts file named by `ONTOS_STAGE_ACCOUNTS_FILE`; its values are never logged. */
const readAccountsFile: StageAccountsFileReader = (path) =>
  readStageAccountsFileContents(path).pipe(Effect.provide(NodeServices.layer));

/**
 * The installation runtime of this command: one privileged pool, one engine transport and the six access
 * writers, composed here because this script is a process root. The development root
 * (`scripts/initialize-local-development.mts`) composes the same layer, and
 * `install/installation-runtime.ts` names the requirement both of them satisfy.
 */
const stageInstallationRuntime = Effect.fn('StageAccounts.installationRuntime')(function* buildStageInstallationRuntime(
  revision: string,
) {
  const stage = yield* loadStageContextBootstrapConfiguration();
  const databaseConfiguration = yield* parseDatabaseConfig({ DATABASE_URL: stage.databaseAdminUrl }).pipe(
    Effect.mapError(
      (error) =>
        new StageAccountsBootstrapError({
          code: 'stage_accounts_configuration_invalid',
          reason: error.reason,
        }),
    ),
  );
  // The privileged pool is opened once, at the startup root: a database that cannot be opened is a defect
  // of the process, not a decision of the bootstrap.
  const database = CoreDatabaseLive.pipe(
    Layer.provide(Layer.succeed(DatabaseConfig, databaseConfiguration)),
    Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
  );
  // The engine transport belongs to this run: it is opened with the layer and closed when the run ends.
  const engine = Layer.effect(
    AccessProjectionCompiler,
    Effect.acquireRelease(
      Effect.sync(() => makeAccessProjectionTransport(stage.spiceDb)),
      (transport) => Effect.sync(() => transport.close()),
    ).pipe(Effect.map((transport) => makeAccessProjectionCompiler(transport))),
  );
  const memberships = AccessMembershipStoreLive;
  const platform = Layer.mergeAll(database, engine);
  const stores = Layer.mergeAll(
    TenantIntentLoaderLive,
    AccessWriteJournalStoreLive,
    AccessChangesStoreLive,
    memberships,
  ).pipe(Layer.provide(platform));
  const catalog = makeAccessCatalogSnapshotWriterLive(revision).pipe(Layer.provide(stores));
  const writer = AccessProjectionWriterLive.pipe(Layer.provide(Layer.mergeAll(stores, platform)));
  const bootstrap = TenantAccessBootstrapLive.pipe(Layer.provide(Layer.mergeAll(stores, platform, catalog, writer)));
  return Layer.mergeAll(bootstrap, writer, catalog, stores, platform) satisfies Layer.Layer<
    InstallationRuntime,
    DatabaseConnectionError,
    SecureRandom.SecureRandom
  >;
});

/**
 * The deployment contracts of the running composition, read from the active Application Composition the
 * Shell serves: each stage tenant's OntOS Search corpus is reconciled with exactly them.
 */
const stageCompositionContracts = installedModuleCatalog.pipe(
  Effect.provide(
    ShellInstalledModuleCatalogLive.pipe(
      Layer.provide(ActiveApplicationCompositionConfigLive),
      Layer.provide(ActiveApplicationCompositionSourceLive),
      Layer.provide(FetchHttpClient.layer),
    ),
  ),
  Effect.mapError(
    () =>
      new StageAccountsBootstrapError({
        code: 'stage_accounts_configuration_invalid',
        reason: 'The active Application Composition could not be loaded',
      }),
  ),
);

const program = Effect.gen(function* bootstrapStageAccountsProgram() {
  const { composition, contracts } = yield* stageCompositionContracts;
  const path = yield* Path.Path;
  const modules = yield* readApprovedAccessCatalog(
    path.resolve(import.meta.dirname, '../../../'),
    approvedCatalogPins(contracts, composition.shell.accessCatalogSha256),
  ).pipe(
    Effect.mapError(
      ({ reason }) =>
        new StageAccountsBootstrapError({
          code: 'stage_accounts_configuration_invalid',
          reason,
        }),
    ),
  );
  const configuration = yield* loadStageAccountsConfiguration(readAccountsFile);
  // A pool that cannot be opened is this command's failure, reported with the reason it recorded.
  const runtime = yield* stageInstallationRuntime(composition.revision).pipe(
    Effect.mapError(
      (error) =>
        new StageAccountsBootstrapError({
          code: 'stage_accounts_persistence_failed',
          reason: error.reason,
        }),
    ),
  );
  const result = yield* bootstrapStageAccountsFromEnvironment(readAccountsFile, {
    composition: { contracts },
    modules,
  }).pipe(
    Effect.provide(runtime),
    Effect.provide(
      AuthDatabaseLive.pipe(
        Layer.provide(
          Layer.succeed(AuthConfig, {
            baseUrl: configuration.authBaseUrl,
            connectionString: configuration.databaseAdminUrl,
            secret: configuration.authSecret,
            secureCookies: true,
            supportUserIds: [],
            trustedOrigins: [configuration.authBaseUrl],
          }),
        ),
      ),
    ),
    Effect.catchTag(
      'AuthDatabaseConnectionError',
      () =>
        new StageAccountsBootstrapError({
          code: 'stage_accounts_persistence_failed',
          reason: 'The stage authentication database could not be opened',
        }),
    ),
  );
  yield* Effect.forEach(
    result.accounts,
    (account) =>
      Console.log(
        `Stage accounts bootstrap complete (${account.authUser} auth user): tenant=${account.tenantId} legalEntity=${account.legalEntityId} principal=${account.principalId} owner=${account.owner} roles=${account.roles.join(',')} email=${account.email}`,
      ),
    { discard: true },
  );
  yield* Effect.forEach(
    result.retiredAccounts,
    (account) => Console.log(`Retired stage account ${account.email}: ${account.status}`),
    { discard: true },
  );
}).pipe(
  Effect.tapError((failure) => Console.error(`Stage accounts bootstrap failed: ${failure.reason}`)),
  Effect.tapDefect(() => Console.error('Stage accounts bootstrap failed unexpectedly')),
);

const exit = await Effect.runPromiseExit(
  program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)), Effect.scoped),
);
process.exitCode = Exit.isFailure(exit) ? 1 : 0;
