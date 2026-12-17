import type { PgClient } from '@effect/sql-pg';
import { Array as EffectArray, Effect, FileSystem, Order, Schema } from 'effect';
import { makeActiveApplicationCompositionService, OntosDeploymentIdentitySchema } from '@app/core-runtime';

import type { RegisteredActionOwnerV2 } from '../../../packages/core-runtime/src/access/approvals/registered-action-source-v2.ts';
import type { CoreDatabaseExecutor } from '../../../packages/core-runtime/src/db/types.ts';
import type { ActiveApplicationCompositionSnapshot } from '../../../packages/core-runtime/src/modules/active-application-composition.ts';
import { publishTestApplicationCompositionAuthority } from '../../../packages/core-runtime/src/testing/owner-evidence.ts';
import { ultramodernDeliveryUnit } from '../../../verticals/catalog/shared/ultramodern-build.ts';
import { deriveActualCatalogCompositionSnapshot } from '../../../verticals/catalog/tests/support/actual-catalog-composition.fixture.ts';
import { catalogBackendRegistration } from '../../../verticals/catalog/vertical.runtime-declaration.ts';

/** The app root whose topology and Catalog SOURCE declarations the projection reads. */
const APP_ROOT = new URL('../../../', import.meta.url).pathname;

/**
 * The actual original Catalog owner release for a disposable database.
 *
 * `deriveActualCatalogCompositionSnapshot` is the one existing projection of the shipped
 * Catalog backend registration (its Actions, operation contracts and requirements) plus the observed Module
 * Federation bytes; it states its own SOURCE-only limitation and invents no deployed receipt. This
 * fixture publishes that snapshot as the database's active Application Composition — the row
 * `lockApplicationCompositionAuthority` fences every owner write against — and hands back the owner
 * release `makeActionApprovalLifecycleV2` admits registrations through.
 *
 * The publishing connection must be the administrative role: the runtime role holds SELECT only on
 * `core.application_composition_authority` (RLS).
 */
export const publishActualCatalogOwnerComposition = Effect.fn('IntegrationFixture.publishCatalogOwner')(
  function* publishActualCatalogOwnerComposition(executor: CoreDatabaseExecutor) {
    const snapshot: ActiveApplicationCompositionSnapshot = yield* deriveActualCatalogCompositionSnapshot(APP_ROOT);
    // The source projection already verifies this release against the SDK identity. Bind the runner
    // to that published owner; its uncompiled generated artifact still carries a workspace marker.
    const expectedDeployment = yield* Schema.decodeUnknownEffect(OntosDeploymentIdentitySchema)(
      snapshot.composition.modules.find(({ deployment }) => deployment.appId === ultramodernDeliveryUnit.appId)
        ?.deployment,
    );
    yield* publishTestApplicationCompositionAuthority(executor, snapshot);
    const owner: RegisteredActionOwnerV2 = {
      applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
      expectedDeployment,
      ownerRegistration: catalogBackendRegistration,
    };
    const owners: readonly RegisteredActionOwnerV2[] = [owner];
    return { owner, owners, snapshot };
  },
);

const catalogMigrationsDirectory = new URL('../../../verticals/catalog/drizzle/', import.meta.url);

/** The committed catalog schema, so the real `createBrand` handler has its own tables to write. */
export const applyCatalogMigrations = (admin: PgClient.PgClient) =>
  Effect.gen(function* applyCatalogMigrationsEffect() {
    const fileSystem = yield* FileSystem.FileSystem;
    const directories = EffectArray.sort(
      yield* fileSystem.readDirectory(catalogMigrationsDirectory.pathname),
      Order.String,
    );
    const statements: string[] = [];
    for (const directory of directories) {
      const path = `${catalogMigrationsDirectory.pathname}${directory}/migration.sql`;
      if (!(yield* fileSystem.exists(path))) {
        continue;
      }
      for (const statement of (yield* fileSystem.readFileString(path)).split('--> statement-breakpoint')) {
        if (statement.trim().length > 0) {
          statements.push(statement);
        }
      }
    }
    statements.push(
      'grant usage on schema catalog to ontos_runtime',
      'grant select, insert, update, delete on all tables in schema catalog to ontos_runtime',
      'grant usage, select on all sequences in schema catalog to ontos_runtime',
      'grant execute on all functions in schema catalog to ontos_runtime',
    );
    // The inventory and discovery fences lock tables until their backfills and triggers are in place.
    yield* admin
      .withTransaction(
        Effect.forEach(statements, (statement) => admin.unsafe(statement), { concurrency: 1, discard: true }),
      )
      .pipe(Effect.orDie);
  });
