import { Clock, Context, DateTime, Effect, Layer, Option, Result } from 'effect';

import type { AccessCatalogModule } from '../../authorization/access-declaration.ts';
import { releaseRefusal } from '../catalog/errors.ts';
import type { AccessCatalogReleaseError } from '../catalog/errors.ts';
import { withOptional } from '../decision/optional.ts';
import { buildAccessCatalogRelease, catalogReleaseDigest, verifiedRelease } from '../catalog/release.ts';
import type { AccessChangesStoreError } from '../changes/persistence/errors/index.ts';
import { AccessChangesStore } from '../changes/persistence/store.ts';
import type { CatalogSnapshot } from '../model.ts';

/*
 * The initial release of the configurable catalog (O1, O67-Q7). A release is global — one per declaration
 * set, shared by every tenant — so this writer is the one place a release is published, and it publishes
 * exactly once: while nothing is released yet it publishes every declaration in the approved
 * Composition. After that, every later release is the deployment's own catalog, published by the operator's release
 * publication (`../changes/release-publication.ts`): "Plný přístup" follows it and every other role adopts it through
 * Novinky and an explicit adoption (guarantee 2), and no release ever rebuilds the snapshot a role is
 * already pinned to.
 *
 * Nothing here decides access: publishing a capability makes it configurable, and grants nobody anything.
 */

export interface EnsureInitialReleaseRequest {
  /** All declarations of the approved Composition, including retained owners. */
  readonly modules: readonly AccessCatalogModule[];
}

export interface AccessCatalogSnapshotWriterService {
  /** The release a role revision must pin: the current one, published from intent when none exists. */
  readonly ensureInitialRelease: (
    request: EnsureInitialReleaseRequest,
  ) => Effect.Effect<CatalogSnapshot, AccessCatalogReleaseError>;
}

const storeRefusal = (error: AccessChangesStoreError): AccessCatalogReleaseError =>
  releaseRefusal('access_catalog_release_store_refused', `${error.code}: ${error.reason}`);

const now = Effect.fn('AccessCatalogSnapshotWriter.now')(function* nowEffect() {
  const millis = yield* Clock.currentTimeMillis;
  return DateTime.toDateUtc(DateTime.makeUnsafe(millis));
});

export class AccessCatalogSnapshotWriter extends Context.Service<
  AccessCatalogSnapshotWriter,
  AccessCatalogSnapshotWriterService
>()('@app/core-runtime/access/intent/catalog-snapshot-writer/AccessCatalogSnapshotWriter') {}

/**
 * The catalog writer of the process, over L52's Novinky store. A published release is never replaced here:
 * the first release is the catalog every role revision of every tenant pins, so a second bootstrap
 * publishes nothing and pins what exists.
 */
export const makeAccessCatalogSnapshotWriterLive = (
  approvedCompositionRevision?: string,
): Layer.Layer<AccessCatalogSnapshotWriter, never, AccessChangesStore> =>
  Layer.effect(
    AccessCatalogSnapshotWriter,
    Effect.gen(function* accessCatalogSnapshotWriterLayer() {
      const store = yield* AccessChangesStore;
      // A head is pinned only when its rows still are what its identity names, the publisher's own check.
      // A restore that lost an entry would otherwise compile a new tenant's access from what is left.
      const loadCurrent = store.loadReleaseHistory(undefined, approvedCompositionRevision).pipe(
        Effect.mapError(storeRefusal),
        Effect.flatMap((history) => {
          const head = history.at(-1);
          return head === undefined || verifiedRelease(head, history.at(-2))
            ? Effect.succeed(Option.fromUndefinedOr(head))
            : Effect.fail(
                releaseRefusal(
                  'access_catalog_release_snapshot_refused',
                  `stored catalog release ${head.id} does not match its persisted digest ${head.digest} and predecessor`,
                ),
              );
        }),
      );
      const ensureInitialRelease: AccessCatalogSnapshotWriterService['ensureInitialRelease'] = Effect.fn(
        'AccessCatalogSnapshotWriter.ensureInitialRelease',
      )(function* ensureInitialReleaseEffect(request: EnsureInitialReleaseRequest) {
        const published = yield* loadCurrent;
        if (Option.isSome(published)) {
          return published.value;
        }
        const release = buildAccessCatalogRelease({
          modules: request.modules,
          publishedAt: yield* now(),
        });
        if (Result.isFailure(release)) {
          return yield* release.failure;
        }
        // The release identity is its digest, so a concurrent bootstrap that published this same content
        // resolves to the row it created instead of overwriting it (D3).
        yield* store
          .publishCatalog(
            withOptional({ snapshot: release.success }, 'approvedCompositionRevision', approvedCompositionRevision),
          )
          .pipe(Effect.mapError(storeRefusal));
        const current = yield* loadCurrent;
        if (
          Option.isNone(current) ||
          current.value.id !== release.success.id ||
          current.value.digest !== release.success.digest ||
          catalogReleaseDigest(current.value.entries) !== release.success.digest
        ) {
          return yield* releaseRefusal(
            'access_catalog_release_store_refused',
            'initial release readback does not match the candidate',
          );
        }
        return current.value;
      });
      return Object.freeze({ ensureInitialRelease });
    }),
  );

export const AccessCatalogSnapshotWriterLive = makeAccessCatalogSnapshotWriterLive();
