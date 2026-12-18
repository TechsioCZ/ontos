/** Runtime identity only: follow the release confirmed by the live promotion, never publish. */
import {
  makeAccessProjectionCompiler,
  makeAccessProjectionTransport,
} from '@app/core-runtime/access/compiler/spice-db-compiler';
import { NodeCrypto } from '@effect/platform-node';
import { Console, Effect, Layer } from 'effect';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../database/identity-enrollment.ts';
import type { AccessReleaseReport } from '../packages/core-runtime/src/access/changes/release-publication.ts';
import type { CatalogSnapshotId } from '../packages/core-runtime/src/access/ids.ts';
import { AccessChangesStoreLive } from '../packages/core-runtime/src/access/changes/persistence/drizzle-store.ts';
import { AccessMembershipStoreLive } from '../packages/core-runtime/src/access/intent/memberships.ts';
import { AccessProjectionCompiler } from '../packages/core-runtime/src/access/intent/projection-compiler.ts';
import { AccessProjectionWriterLive } from '../packages/core-runtime/src/access/intent/projection-writer.ts';
import { TenantIntentLoaderLive } from '../packages/core-runtime/src/access/intent/tenant-intent-loader.ts';
import { AccessWriteJournalStoreLive } from '../packages/core-runtime/src/access/lifecycle/persistence/journal-store.ts';
import { CoreDatabaseLive } from '../packages/core-runtime/src/db/client.ts';
import { DatabaseConfigLive } from '../packages/core-runtime/src/db/config.ts';
import { DatabaseIdentityEnrollmentContext } from '../packages/core-runtime/src/db/database-identities.ts';
import { CoreDatabasePool, DATABASE_POOLS } from '../packages/core-runtime/src/db/pool-configuration.ts';
import {
  followReleaseFullAccess,
  ReleaseFullAccessError,
  releaseFullAccessLines,
} from '../packages/core-runtime/src/install/release-full-access.ts';
import { releaseTenants } from '../packages/core-runtime/src/install/release-staff-search.ts';
import { loadSpiceDbConfig } from '../packages/core-runtime/src/permissions/config.ts';

/**
 * The access writers of this process root over the shared runtime login with the application's identity enrollment,
 * and the SpiceDB transport of this run, opened with the layer and closed when the run ends.
 */
const releaseAccessRuntime = Effect.gen(function* releaseAccessRuntime() {
  const spiceDb = yield* loadSpiceDbConfig();
  const database = Layer.merge(
    CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
      Layer.provide(DatabaseConfigLive),
    ),
    Layer.succeed(DatabaseIdentityEnrollmentContext, APP_DATABASE_IDENTITY_ENROLLMENT),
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

export const followPublishedRelease = (id: CatalogSnapshotId, acceptedFrozen: AccessReleaseReport['frozen']) =>
  Layer.effectDiscard(
    Effect.gen(function* releaseFullAccess() {
      const tenantIds = yield* releaseTenants();
      const skipped = new Set(acceptedFrozen.map(({ tenantId }) => tenantId));
      const { release, report } = yield* followReleaseFullAccess(
        id,
        tenantIds.filter((tenantId) => !skipped.has(tenantId)),
      );
      for (const tenantId of tenantIds) {
        if (skipped.has(tenantId)) {
          yield* Console.log(
            `[release-full-access] tenant ${tenantId}: SKIPPED (accepted frozen; roles and projection unchanged)`,
          );
        }
      }
      yield* Effect.forEach(releaseFullAccessLines(release, report), (line) => Console.log(line), { discard: true });
      const failures = report.flatMap(({ failure, tenantId }) => (failure === undefined ? [] : [tenantId]));
      if (failures.length > 0) {
        return yield* new ReleaseFullAccessError({
          reason: `full access of ${String(failures.length)} Tenant(s) could not follow the release: ${failures.join(', ')}`,
        });
      }
      return yield* Console.log(
        `[release-full-access] ${String(report.length)} Tenant(s) follow release ${release.id}`,
      );
    }),
  ).pipe(Layer.provide(Layer.unwrap(releaseAccessRuntime)), Layer.provide(NodeCrypto.layerSecureRandom));
