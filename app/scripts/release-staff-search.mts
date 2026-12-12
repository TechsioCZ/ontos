#!/usr/bin/env node
/**
 * Release step: provision every active Tenant's OntOS Search staff units for the release being deployed.
 *
 * The migrator runs it after every migration (`run-zerops-migrator.mjs`). The composition is the release's own: each
 * module the release intent names is read from this artifact, and its staff search registrations are derived exactly
 * as the module contract the pipeline publishes derives them (`deriveOntosModuleStaffSearch`), never from the live
 * published value, which may still be the previous release. It needs only `DATABASE_URL` (the shared runtime login).
 * It prints one line per Tenant and exits 1 when a Tenant could not be reconciled, which fails the deploy. Running it
 * again changes nothing: unchanged units keep their epochs and entries.
 *
 *   node scripts/release-staff-search.mts
 */
import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, FileSystem, Layer, Path, Schema } from 'effect';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../database/identity-enrollment.ts';
import { CoreDatabaseLive } from '../packages/core-runtime/src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../packages/core-runtime/src/db/database-identities.ts';
import { DatabaseConfigLive } from '../packages/core-runtime/src/db/config.ts';
import { CoreDatabasePool, DATABASE_POOLS } from '../packages/core-runtime/src/db/pool-configuration.ts';
import {
  reconcileReleaseStaffSearch,
  ReleaseStaffSearchError,
  releaseStaffSearchFailures,
  releaseStaffSearchLines,
} from '../packages/core-runtime/src/install/release-staff-search.ts';
import { deriveOntosModuleStaffSearch } from './generate-ontos-module-contract.mts';

import { OntosDeploymentAppIdSchema } from '../packages/core-runtime/src/modules/manifest.ts';

const ReleaseIntentSchema = Schema.Struct({
  modules: Schema.Array(Schema.Struct({ appId: OntosDeploymentAppIdSchema })),
});

/** The modules of the release being deployed, each with the staff search registrations its contract publishes. */
export const releaseStaffSearchComposition = Effect.fn('ReleaseStaffSearch.composition')(function* composition(
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const intent = yield* fileSystem
    .readFileString(path.join(workspaceRoot, 'topology', 'application-release-intent.json'))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIntentSchema))));
  const contracts = yield* Effect.forEach(
    intent.modules,
    ({ appId }) => deriveOntosModuleStaffSearch({ vertical: appId, workspaceRoot }),
    { concurrency: 1 },
  );
  return { contracts };
});

const program = Effect.gen(function* releaseStaffSearch() {
  const path = yield* Path.Path;
  const workspaceRoot = path.resolve(import.meta.dirname, '..');
  const composition = yield* releaseStaffSearchComposition(workspaceRoot);
  const report = yield* reconcileReleaseStaffSearch(composition);
  yield* Effect.forEach(releaseStaffSearchLines(report), (line) => Console.log(line), { discard: true });
  const failures = releaseStaffSearchFailures(report);
  if (failures.length > 0) {
    return yield* new ReleaseStaffSearchError({
      reason: `staff search units of ${String(failures.length)} Tenant(s) could not be provisioned: ${failures.join(', ')}`,
    });
  }
  return yield* Console.log(`[release-staff-search] ${String(report.length)} Tenant(s) reconciled`);
});

const runtime = Layer.merge(
  CoreDatabaseLive.pipe(
    Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
    Layer.provide(DatabaseConfigLive),
  ),
  Layer.succeed(DatabaseIdentityEnrollmentContext, APP_DATABASE_IDENTITY_ENROLLMENT),
);

if (import.meta.main) {
  NodeRuntime.runMain(program.pipe(Effect.provide(runtime), Effect.provide(NodeServices.layer)));
}
