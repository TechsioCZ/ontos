import { and, desc, eq, inArray } from 'drizzle-orm';
import { Context, Effect } from 'effect';

import { AccessKeySchema } from '../../authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../authorization/access-declaration.ts';
import type { CoreDatabase } from '../../db/client.ts';
import { accessCatalogEntries, accessCatalogSnapshots } from '../../db/schema.ts';
import type { CoreDbExecutor } from '../../db/types.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';
import type { AccessDecisionUnavailable } from '../decision/errors.ts';

/*
 * What field redaction governs follows the PUBLISHED release, never the deploy alone (T1-2).
 *
 * A field group grants nothing by itself: a caller holding its capability reads the paths, a caller
 * without it has them projected out. So the paths a group names decide who sees a field, and the code
 * descriptor changes them on deploy. A path REMOVED from a group, or MOVED to another one, would then
 * widen access for people who never reviewed it, before the release that tells the tenant exists.
 *
 * The governed set of a group is therefore the union of what the deployed code declares and what the
 * newest published release names for the same key. A path the code adds stays dark for every caller until a
 * release names it (it moves to a group nobody holds). A path the code drops stays governed until a release
 * without it is published, and publishing is the reviewed step that records the Novinky item. A key the release does not know
 * (a new group) is governed by the code alone, which is already the fail-closed case: nobody holds it.
 */

/** The newest release's governed paths per field group key. */
export type ReleasedFieldPathsByKey = ReadonlyMap<string, readonly string[]>;

/** The key suffix of the group that holds the paths a deploy added and no release names yet; no one is granted it. */
export const PENDING_FIELD_GROUP_SUFFIX = '.pending-release';

/**
 * The groups to govern: each group with the paths the published release also governs. A group the release
 * knows keeps back, for every caller, a path the code added and the release does not name: the pending paths move
 * to a group nobody holds, so a new field is dark until a release lists it and the tenant has been told.
 */
export const governedFieldGroups = (
  groups: readonly AccessFieldGroup[],
  released: ReleasedFieldPathsByKey,
): readonly AccessFieldGroup[] =>
  groups.flatMap((group) => {
    const named = released.get(group.key);
    if (named === undefined) {
      return [group];
    }
    const declared = new Set(group.fields);
    const releasedPaths = new Set(named);
    const extra = named.filter((path) => !declared.has(path));
    const pending = group.fields.filter((path) => !releasedPaths.has(path));
    if (extra.length === 0 && pending.length === 0) {
      return [group];
    }
    const governed = Object.freeze({
      ...group,
      fields: Object.freeze([...group.fields.filter((path) => releasedPaths.has(path)), ...extra]),
    });
    return pending.length === 0
      ? [governed]
      : [
          ...(governed.fields.length === 0 ? [] : [governed]),
          Object.freeze({
            ...group,
            fields: Object.freeze(pending),
            key: AccessKeySchema.make(`${group.key}${PENDING_FIELD_GROUP_SUFFIX}`),
          }),
        ];
  });

/** The seam a runtime asks: its declared groups in, the groups it must govern out. */
export interface ReleasedFieldPathsService {
  readonly governed: (
    groups: readonly AccessFieldGroup[],
    transaction?: CoreDbExecutor,
  ) => Effect.Effect<readonly AccessFieldGroup[], AccessDecisionUnavailable>;
}

/** The contract tag of the seam; the runtimes are handed the implementation as an option, never resolved from it. */
export class ReleasedFieldPaths extends Context.Service<ReleasedFieldPaths, ReleasedFieldPathsService>()(
  '@app/core-runtime/access/enforcement/released-field-paths/ReleasedFieldPaths',
) {}

const readUnavailable = (cause?: unknown): AccessDecisionUnavailable =>
  accessDecisionUnavailable('The published field groups could not be read', cause);

/** The groups to govern for these declared ones, read through this executor; a release is global, so no scope is installed. */
export const governByRelease = Effect.fn('ReleasedFieldPaths.governed')(function* governByReleaseEffect(
  executor: CoreDbExecutor,
  groups: readonly AccessFieldGroup[],
) {
  if (groups.length === 0) {
    return groups;
  }
  const keys = groups.map(({ key }) => key);
  const rows = yield* Effect.gen(function* readRelease() {
    const [newest] = yield* executor
      .select({ catalogSnapshotId: accessCatalogSnapshots.catalogSnapshotId })
      .from(accessCatalogSnapshots)
      .orderBy(desc(accessCatalogSnapshots.publishedAt), desc(accessCatalogSnapshots.catalogSnapshotId))
      .limit(1);
    if (newest === undefined) {
      return [];
    }
    return yield* executor
      .select({ capabilityKey: accessCatalogEntries.capabilityKey, entryJson: accessCatalogEntries.entryJson })
      .from(accessCatalogEntries)
      .where(
        // The release is one snapshot: the entries of an older one never join the answer.
        and(
          eq(accessCatalogEntries.catalogSnapshotId, newest.catalogSnapshotId),
          inArray(accessCatalogEntries.capabilityKey, keys),
        ),
      );
  }).pipe(Effect.mapError((cause) => readUnavailable(cause)));
  const released = new Map<string, readonly string[]>();
  for (const { capabilityKey, entryJson } of rows) {
    if (entryJson.fields !== undefined) {
      released.set(capabilityKey, entryJson.fields);
    }
  }
  return governedFieldGroups(groups, released);
});

/** The same read over a Core database, as the seam a test may replace. */
export const makeReleasedFieldPaths = (
  database: Pick<(typeof CoreDatabase)['Service'], 'executor'>,
): ReleasedFieldPathsService => ({
  governed: (groups, transaction) => governByRelease(transaction ?? database.executor, groups),
});
