#!/usr/bin/env node
/**
 * Release step: provision every active Tenant's OntOS Search staff units for the release being deployed.
 *
 * The migrator runs it after every migration of a full run (`run-zerops-migrator.mjs`). The composition is the
 * release's own: the staff search composition this artifact ships (`topology/staff-search-composition.json`, generated
 * from the owners' manifests and checked in CI), never the live published value, which may still be the previous
 * release. It reconciles as the shared runtime login (`DATABASE_URL`),
 * then builds the Assortment units it left unbuilt as the Assortment worker login (`ASSORTMENT_WORKER_DATABASE_URL`):
 * Assortment has no worker process of its own to build them. It prints one line per Tenant and exits 1 when a Tenant
 * could not be reconciled or built, which fails the deploy. Running it again changes nothing: unchanged units keep
 * their epochs and entries, and a built unit is never built again.
 *
 *   pnpm db:release-staff-search
 */
import { makeDatabaseConfigLive } from '@app/core-runtime';
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import {
  Config,
  ConfigProvider,
  Console,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
} from 'effect';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../database/identity-enrollment.ts';
import { CoreDatabaseLive } from '../packages/core-runtime/src/db/client.ts';
import { DatabaseConfigLive } from '../packages/core-runtime/src/db/config.ts';
import type { DatabaseConfig } from '../packages/core-runtime/src/db/config.ts';
import {
  ASSORTMENT_WORKER_IDENTITY,
  DatabaseIdentityEnrollmentContext,
} from '../packages/core-runtime/src/db/database-identities.ts';
import { CoreDatabasePool, DATABASE_POOLS } from '../packages/core-runtime/src/db/pool-configuration.ts';
import {
  buildReleaseStaffSearch,
  reconcileReleaseStaffSearch,
  ReleaseStaffSearchError,
  releaseStaffSearchFailures,
  releaseStaffSearchLines,
} from '../packages/core-runtime/src/install/release-staff-search.ts';
import type { ReleaseStaffSearchTenant } from '../packages/core-runtime/src/install/release-staff-search.ts';
import {
  STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH,
  StaffSearchCompositionArtifactSchema,
  staffSearchCompositionOf,
} from '../packages/core-runtime/src/install/staff-search-composition-artifact.ts';
import {
  assortmentStaffFirstBuildWritersLive,
  firstBuildAssortmentStaffSearch,
} from '../verticals/assortment/src/services/assortment-staff-index.service.ts';
import type { TenantStaffSearchComposition } from '../packages/core-runtime/src/modules/tenant-module-state-service.ts';

import { OperationContextUnavailable } from '../packages/core-runtime/src/operations/operation-context-unavailable.ts';
import { Command, Flag } from 'effect/cli';
import { StaffTransactionGuard } from '../packages/core-runtime/src/search/foundation/staff-first-build.ts';
import type { GuardStaffTransaction } from '../packages/core-runtime/src/search/foundation/staff-first-build.ts';
import { activeTransactionConnection } from 'effect/sql/SqlClient';
import { withMigrationWriter } from './application-migration-writer-fence.mts';

const refused = () =>
  new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'Staff search migration writer refused',
  });

export const staffReleaseGuard = (release: boolean, attempt?: string) =>
  Effect.gen(function* selectGuard() {
    if (!release && attempt === undefined) {
      return yield* StaffTransactionGuard;
    }
    if (attempt === undefined || !/^[0-9a-f]{32}$/u.test(attempt)) {
      return yield* refused();
    }
    const guard: GuardStaffTransaction = (executor, work) =>
      Effect.gen(function* fencedTransaction() {
        const pin = yield* Effect.serviceOption(executor.$client.transactionService);
        if (Option.isNone(pin)) {
          return yield* refused();
        }
        return yield* withMigrationWriter(
          yield* activeTransactionConnection(pin.value).pipe(Effect.mapError(refused)),
          attempt,
          'transaction',
          Effect.result(work),
          Effect.void,
        ).pipe(Effect.mapError(refused), Effect.flatMap(Effect.fromResult));
      });
    return guard;
  });

/** The staff search composition this artifact ships (`topology/staff-search-composition.json`). */
const releaseStaffSearchComposition = Effect.fn('ReleaseStaffSearch.composition')(function* composition(
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const artifact = yield* fileSystem
    .readFileString(path.join(workspaceRoot, STAFF_SEARCH_COMPOSITION_ARTIFACT_PATH))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(StaffSearchCompositionArtifactSchema))));
  return staffSearchCompositionOf(artifact);
});

/** A Core database on `config`'s login with the migrator's operator pool, and the application's identity enrollment. */
const operatorDatabase = <Failure,>(config: Layer.Layer<DatabaseConfig, Failure>) =>
  Layer.merge(
    CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
      Layer.provide(config),
    ),
    Layer.succeed(DatabaseIdentityEnrollmentContext, APP_DATABASE_IDENTITY_ENROLLMENT),
  );

/** Assortment's first build on the Assortment worker login, with the staff writers bound to Assortment. */
const assortmentWorker = Layer.merge(
  operatorDatabase(makeDatabaseConfigLive(ASSORTMENT_WORKER_IDENTITY)),
  assortmentStaffFirstBuildWritersLive,
);

/**
 * Each phase holds its own login only while it runs, so the step never holds more than one operator pool: the
 * reconciliation on the shared runtime login, then the Assortment first builds on the Assortment worker login.
 */
const reconcileOnSharedRuntime = (composition: TenantStaffSearchComposition) =>
  Layer.build(operatorDatabase(DatabaseConfigLive)).pipe(
    Effect.flatMap((runtime) => reconcileReleaseStaffSearch(composition).pipe(Effect.provideContext(runtime))),
    Effect.scoped,
  );

/** Builds the Assortment units the reconciliation left unbuilt, on the Assortment worker login. */
const buildOnAssortmentWorker = (report: readonly ReleaseStaffSearchTenant[]) =>
  Layer.build(assortmentWorker).pipe(
    Effect.flatMap((worker) =>
      buildReleaseStaffSearch(report, [
        {
          build: (tenantId) => firstBuildAssortmentStaffSearch(tenantId).pipe(Effect.provideContext(worker)),
          moduleKey: 'commerce.assortment',
        },
      ]),
    ),
    Effect.scoped,
  );

const program = Effect.gen(function* releaseStaffSearch() {
  const path = yield* Path.Path;
  const workspaceRoot = path.resolve(import.meta.dirname, '..');
  const composition = yield* releaseStaffSearchComposition(workspaceRoot);
  const reconciled = yield* reconcileOnSharedRuntime(composition);
  const report = reconciled.some(({ unbuilt }) => unbuilt.includes('commerce.assortment'))
    ? yield* buildOnAssortmentWorker(reconciled)
    : reconciled;
  yield* Effect.forEach(releaseStaffSearchLines(report), (line) => Console.log(line), { discard: true });
  const failures = releaseStaffSearchFailures(report);
  if (failures.length > 0) {
    return yield* new ReleaseStaffSearchError({
      reason: `staff search units of ${String(failures.length)} Tenant(s) could not be provisioned: ${failures.join(', ')}`,
    });
  }
  return yield* Console.log(`[release-staff-search] ${String(report.length)} Tenant(s) reconciled`);
});

const command = Command.make(
  'release-staff-search',
  { release: Flag.Boolean('release').pipe(Flag.withDefault(false)) },
  ({ release }) =>
    Effect.gen(function* runStaffRelease() {
      const token = yield* Config.option(Config.Redacted('ONTOS_MIGRATION_ATTEMPT')).parse(
        ConfigProvider.fromEnv({ preserveEmptyStrings: true }),
      );
      const guard = yield* staffReleaseGuard(release, Option.isSome(token) ? Redacted.value(token.value) : undefined);
      return yield* program.pipe(Effect.provideContext(Context.make(StaffTransactionGuard, guard)));
    }),
);

if (import.meta.main) {
  NodeRuntime.runMain(Command.run(command, { version: '1.0.0' }).pipe(Effect.provide(NodeServices.layer)));
}
