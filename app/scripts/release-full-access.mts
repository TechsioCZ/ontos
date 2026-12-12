#!/usr/bin/env node
/**
 * Release step: "Plný přístup" follows the access catalog of the release being deployed.
 *
 * The migrator runs it after every migration (`run-zerops-migrator.mjs`), after the staff search release step. The
 * catalog is the one this artifact ships (`topology/authorization-catalog.json`), never the live published value: it
 * becomes the newest release when it is new, then every active Tenant's unchanged full-access roles gain its new
 * capabilities as an audited revision of the Tenant's release actor and the Tenant's access projection is reconciled
 * (`packages/core-runtime/src/install/release-full-access.ts`). Every other role keeps guarantee 2. It connects as the
 * shared runtime login (`DATABASE_URL`) and to SpiceDB (`SPICEDB_*`). It prints one line per Tenant and exits 1 when
 * the catalog could not be published or a Tenant could not be followed, which fails the deploy. Running it again
 * changes nothing: a role that holds the release's cells gets no revision.
 *
 *   pnpm db:release-full-access
 */
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { NodeCrypto, NodeRuntime, NodeServices } from '@effect/platform-node';
import { Console, Effect, FileSystem, Layer, Path, Schema } from 'effect';

import { AccessCatalogModulesSchema } from '../packages/core-runtime/src/access/catalog/module-schema.ts';
import { AccessChangesStoreLive } from '../packages/core-runtime/src/access/changes/persistence/drizzle-store.ts';
import { AccessMembershipStoreLive } from '../packages/core-runtime/src/access/intent/memberships.ts';
import { AccessProjectionCompiler } from '../packages/core-runtime/src/access/intent/projection-compiler.ts';
import { AccessProjectionWriterLive } from '../packages/core-runtime/src/access/intent/projection-writer.ts';
import { TenantIntentLoaderLive } from '../packages/core-runtime/src/access/intent/tenant-intent-loader.ts';
import { CatalogRetirementSchema } from '../packages/core-runtime/src/access/model.ts';
import { AccessWriteJournalStoreLive } from '../packages/core-runtime/src/access/lifecycle/persistence/journal-store.ts';
import { CoreDatabaseLive } from '../packages/core-runtime/src/db/client.ts';
import { DatabaseConfigLive } from '../packages/core-runtime/src/db/config.ts';
import { CoreDatabasePool, DATABASE_POOLS } from '../packages/core-runtime/src/db/pool-configuration.ts';
import {
  followReleaseFullAccess,
  publishDeployedRelease,
  ReleaseFullAccessError,
  releaseFullAccessLines,
} from '../packages/core-runtime/src/install/release-full-access.ts';
import { releaseTenants } from '../packages/core-runtime/src/install/release-staff-search.ts';
import { loadSpiceDbConfig } from '../packages/core-runtime/src/permissions/config.ts';

/** The access catalog this artifact ships: the declarations of every module of the release being deployed. */
const deployedAccessModules = Effect.gen(function* deployedAccessModules() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = yield* fileSystem.readFileString(
    path.resolve(import.meta.dirname, '..', 'topology', 'authorization-catalog.json'),
  );
  const artifact = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ modules: AccessCatalogModulesSchema })),
  )(source);
  return artifact.modules;
});

/**
 * The capabilities this artifact retires (`topology/access-catalog-retirements.json`): removed on purpose, reviewed in
 * code, and published with the release, so the release succeeds the one that still declared them.
 */
const deployedRetirements = Effect.gen(function* deployedRetirements() {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const source = yield* fileSystem.readFileString(
    path.resolve(import.meta.dirname, '..', 'topology', 'access-catalog-retirements.json'),
  );
  const declared = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({ retired: Schema.Array(CatalogRetirementSchema), schemaVersion: Schema.Literal(1) }),
    ),
  )(source);
  return declared.retired;
});

/**
 * The access writers of this process root over the shared runtime login, and the SpiceDB transport of this run,
 * opened with the layer and closed when the run ends.
 */
const releaseAccessRuntime = Effect.gen(function* releaseAccessRuntime() {
  const spiceDb = yield* loadSpiceDbConfig();
  const database = CoreDatabaseLive.pipe(
    Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
    Layer.provide(DatabaseConfigLive),
  );
  const engine = Layer.effect(
    AccessProjectionCompiler,
    Effect.acquireRelease(
      Effect.sync(() => makeAccessProjectionTransport(spiceDb)),
      (transport) => Effect.sync(() => transport.close()),
    ).pipe(Effect.map((transport) => makeAccessProjectionCompiler(transport))),
  );
  const platform = Layer.mergeAll(database, engine);
  const stores = Layer.mergeAll(
    TenantIntentLoaderLive,
    AccessWriteJournalStoreLive,
    AccessChangesStoreLive,
    AccessMembershipStoreLive,
  ).pipe(Layer.provide(platform));
  const writer = AccessProjectionWriterLive.pipe(Layer.provide(Layer.mergeAll(stores, platform)));
  return Layer.mergeAll(writer, stores, platform);
});

const program = Effect.gen(function* releaseFullAccess() {
  const modules = yield* deployedAccessModules;
  const release = yield* publishDeployedRelease(modules, yield* deployedRetirements);
  const tenantIds = yield* releaseTenants();
  const report = yield* followReleaseFullAccess(release, tenantIds);
  yield* Effect.forEach(releaseFullAccessLines(release, report), (line) => Console.log(line), { discard: true });
  const failures = report.flatMap(({ failure, tenantId }) => (failure === undefined ? [] : [tenantId]));
  if (failures.length > 0) {
    return yield* new ReleaseFullAccessError({
      reason: `full access of ${String(failures.length)} Tenant(s) could not follow the release: ${failures.join(', ')}`,
    });
  }
  return yield* Console.log(`[release-full-access] ${String(report.length)} Tenant(s) follow release ${release.id}`);
});

if (import.meta.main) {
  NodeRuntime.runMain(
    program.pipe(
      Effect.provide(Layer.unwrap(releaseAccessRuntime)),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  );
}
