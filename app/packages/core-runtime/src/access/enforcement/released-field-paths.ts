import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { Context, Effect } from 'effect';

import { AccessKeySchema } from '../../authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../authorization/access-declaration.ts';
import type { CoreDatabase } from '../../db/client.ts';
import { accessCatalogEntries, accessCatalogSnapshots } from '../../db/schema.ts';
import type { CoreDbExecutor } from '../../db/types.ts';
import type { CatalogSnapshotEntry } from '../model.ts';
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
 * without it is published, and publishing is the reviewed step that records the Novinky item. A group the
 * code deleted altogether is found by the parent declaration the release names for it, and its paths stay dark.
 * A key the release does not know (a new group) is governed by the code alone, which is already the fail-closed
 * case: nobody holds it.
 */

/** What this seam reads of one entry of the newest release. */
export type ReleasedFieldEntry = Pick<
  CatalogSnapshotEntry,
  'fieldClass' | 'fields' | 'key' | 'kind' | 'modes' | 'parentKey' | 'placement' | 'risk'
>;

/** The key suffix of a group that holds paths the deploy and the release disagree on; no one is granted it. */
export const PENDING_FIELD_GROUP_SUFFIX = '.pending-release';

/** A group the release still names under this parent and the deploy no longer declares: its paths stay dark. */
const deletedGroup = (entry: ReleasedFieldEntry): readonly AccessFieldGroup[] => {
  const { fieldClass, fields, kind, modes, placement, risk } = entry;
  if (fields === undefined || (kind !== 'field_read' && kind !== 'field_write')) {
    return [];
  }
  return [
    Object.freeze({
      fieldClass: fieldClass ?? 'unclassified',
      fields,
      key: AccessKeySchema.make(`${entry.key}${PENDING_FIELD_GROUP_SUFFIX}`),
      kind,
      modes,
      placement,
      risk,
      selectors: [],
    }),
  ];
};

/** One declared group beside what the release names for its key. */
const governedGroup = (group: AccessFieldGroup, named: readonly string[]): readonly AccessFieldGroup[] => {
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
};

/**
 * The groups to govern: each declared group with the paths the published release also governs, and each
 * group of this parent the release names and the code deleted. A group the release knows keeps back, for
 * every caller, a path the code added and the release does not name: the pending paths move to a group
 * nobody holds, so a new field is dark until a release lists it and the tenant has been told.
 */
export const governedFieldGroups = (
  parentKey: string,
  groups: readonly AccessFieldGroup[],
  released: readonly ReleasedFieldEntry[],
): readonly AccessFieldGroup[] => {
  const byKey = new Map<string, ReleasedFieldEntry>(released.map((entry) => [entry.key, entry]));
  const declaredKeys = new Set<string>(groups.map(({ key }) => key));
  return [
    ...groups.flatMap((group) => {
      const named = byKey.get(group.key)?.fields;
      return named === undefined ? [group] : governedGroup(group, named);
    }),
    ...released.flatMap((entry) =>
      entry.parentKey === parentKey && !declaredKeys.has(entry.key) ? deletedGroup(entry) : [],
    ),
  ];
};

/** The seam a runtime asks: its declaration and declared groups in, the groups it must govern out. */
export interface ReleasedFieldPathsService {
  readonly governed: (
    parentKey: string,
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

/** The groups to govern under this declaration, read through this executor; a release is global, so no scope is installed. */
export const governByRelease = Effect.fn('ReleasedFieldPaths.governed')(function* governByReleaseEffect(
  executor: CoreDbExecutor,
  parentKey: string,
  groups: readonly AccessFieldGroup[],
) {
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
      .select({ entryJson: accessCatalogEntries.entryJson })
      .from(accessCatalogEntries)
      .where(
        // The release is one snapshot: the entries of an older one never join the answer.
        and(
          eq(accessCatalogEntries.catalogSnapshotId, newest.catalogSnapshotId),
          or(
            inArray(accessCatalogEntries.capabilityKey, keys),
            sql`${accessCatalogEntries.entryJson}->>'parentKey' = ${parentKey}`,
          ),
        ),
      );
  }).pipe(Effect.mapError((cause) => readUnavailable(cause)));
  return governedFieldGroups(
    parentKey,
    groups,
    rows.map(({ entryJson }) => entryJson),
  );
});

/** The same read over a Core database, as the seam a test may replace. */
export const makeReleasedFieldPaths = (
  database: Pick<(typeof CoreDatabase)['Service'], 'executor'>,
): ReleasedFieldPathsService => ({
  governed: (parentKey, groups, transaction) => governByRelease(transaction ?? database.executor, parentKey, groups),
});
