import { fileURLToPath } from 'node:url';

import type { ActiveApplicationCompositionSnapshot, OntosModuleDeploymentContract } from '@app/core-runtime';
import {
  approvedCatalogPins,
  buildAccessCatalogRelease,
  readApprovedAccessCatalog,
} from '@app/core-runtime/access/catalog';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer } from 'effect';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../database/identity-enrollment.ts';
import { DatabaseIdentityEnrollmentContext } from '../../../packages/core-runtime/src/db/database-identities.ts';

import { AccessChangesStoreLive } from '../../../packages/core-runtime/src/access/changes/persistence/drizzle-store.ts';
import { AccessChangesStore } from '../../../packages/core-runtime/src/access/changes/persistence/store.ts';

const workspaceRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** Schema-only workload fixtures can admit owner calls before any human Role bootstrap.
 * Publish the initial field catalog from the same approved deployments without granting access.
 */
export const ensureApprovedTestCatalog = Effect.fn('OwnerFixture.ensureApprovedTestCatalog')(
  function* ensureApprovedTestCatalog(
    admin: Effect.Success<typeof PgClient.PgClient>,
    contracts: readonly OntosModuleDeploymentContract[],
    snapshot: ActiveApplicationCompositionSnapshot,
  ) {
    const { revision, shell } = snapshot.composition;
    const modules = yield* readApprovedAccessCatalog(
      workspaceRoot,
      approvedCatalogPins(contracts, shell.accessCatalogSha256),
    );
    const release = yield* Effect.fromResult(
      buildAccessCatalogRelease({
        modules,
        publishedAt: yield* DateTime.nowAsDate,
      }),
    );
    const database = Layer.merge(
      Layer.effect(CoreDatabase, testCoreDatabase.pipe(Effect.map((executor) => ({ executor })))).pipe(
        Layer.provide(Layer.succeed(PgClient.PgClient, admin)),
      ),
      Layer.succeed(DatabaseIdentityEnrollmentContext, APP_DATABASE_IDENTITY_ENROLLMENT),
    );
    const publisher = AccessChangesStoreLive.pipe(Layer.provide(database));
    const store = Context.get(yield* Layer.build(publisher), AccessChangesStore);
    yield* store.publishCatalog({ approvedCompositionRevision: revision, snapshot: release });
    const history = yield* store.loadReleaseHistory(undefined, revision);
    if (history.at(-1)?.id !== release.id) {
      return yield* Effect.die('The owner fixture could not verify its initial access catalog');
    }
    return yield* Effect.void;
  },
);
