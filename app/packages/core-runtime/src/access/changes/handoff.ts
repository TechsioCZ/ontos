import { Effect, Result } from 'effect';
import type { CatalogSnapshot } from '../model.ts';
import { diffCatalogSnapshots } from './catalog-diff.ts';
import { changeItemIdentityKey } from './items.ts';
import { storeUnavailable } from './persistence/errors/index.ts';
import type { AccessChangesState } from './persistence/store.ts';

/** Only releases after the first pin are owed, even when the publisher skipped an intermediate build. */
export const owedReleases = (revisions: AccessChangesState['revisions'], releases: readonly CatalogSnapshot[]) => {
  const order = new Map<string, number>(releases.map(({ id }, index) => [id, index]));
  const start = Math.min(
    releases.length,
    ...revisions.map(({ catalogSnapshotId }) => order.get(catalogSnapshotId) ?? -1),
  );
  if (start < 0) {
    return null;
  }
  return releases.slice(start + 1).flatMap((release, offset) => {
    const previous = releases[start + offset];
    return previous === undefined ? [] : [{ previous, release }];
  });
};

/**
 * Derive completeness from durable evidence. A crash immediately after global commit cannot
 * leave a misleading "complete" flag behind. Decided items count, regardless of current suggestions.
 */
export const requireCompleteHandoff = Effect.fn('AccessChanges.requireCompleteHandoff')(
  function* requireCompleteHandoffEffect(
    state: Pick<AccessChangesState, 'revisions' | 'items'>,
    tenantId: string,
    installed: ReadonlySet<string>,
    releases: readonly CatalogSnapshot[],
  ) {
    const steps = owedReleases(state.revisions, releases);
    if (steps === null) {
      return yield* storeUnavailable('A Role pins an unavailable catalog release');
    }
    const recorded = new Set(
      state.items.flatMap((item) =>
        item.tenantId === tenantId
          ? [`${item.catalogSnapshotId}:${changeItemIdentityKey(item.kind, item.capabilityKey)}`]
          : [],
      ),
    );
    const missing = steps.find(({ previous, release }) => {
      const diff = diffCatalogSnapshots(previous, release);
      return (
        Result.isFailure(diff) ||
        diff.success.some(
          (draft) =>
            installed.has(draft.entry.moduleKey) &&
            !recorded.has(`${release.id}:${changeItemIdentityKey(draft.kind, draft.capabilityKey)}`),
        )
      );
    });
    if (missing !== undefined) {
      return yield* storeUnavailable(
        `Access changes are incomplete for release ${missing.release.id}. Retry tenant publication.`,
      );
    }
    return releases;
  },
);
