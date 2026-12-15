import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { Context, Effect } from 'effect';

import { AccessKeySchema } from '../../authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../authorization/access-declaration.ts';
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
 * Govern the intersection of deployed and published paths with the actor's reviewed
 * pin. A path absent from both today's descriptor and the current release must remain
 * dark if a historical release protected it and no current group has taken it over.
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
      const named = byKey.get(group.key);
      return governedGroup(group, named?.parentKey === parentKey ? (named.fields ?? []) : []);
    }),
    ...released.flatMap((entry) =>
      entry.parentKey === parentKey && !declaredKeys.has(entry.key) ? deletedGroup(entry) : [],
    ),
  ];
};

// Read redaction and write refusal operate on paths. A newly added path in a held
// group must not withhold the other paths its holder already reviewed.
export const individualFieldPaths = (groups: readonly AccessFieldGroup[]): readonly AccessFieldGroup[] =>
  groups.flatMap((group) => group.fields.map((path) => ({ ...group, fields: [path] })));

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
  executor: Pick<CoreDbExecutor, 'select'>,
  parentKey: string,
  groups: readonly AccessFieldGroup[],
) {
  const keys = groups.map(({ key }) => key);
  // The left join keeps the newest release visible even if it removed every group of
  // this parent. A single statement gives current and historical paths one read point.
  const rows = yield* executor
    .select({ entry: accessCatalogEntries.entryJson, snapshot: accessCatalogSnapshots.catalogSnapshotId })
    .from(accessCatalogSnapshots)
    .leftJoin(
      accessCatalogEntries,
      and(
        eq(accessCatalogEntries.catalogSnapshotId, accessCatalogSnapshots.catalogSnapshotId),
        or(
          inArray(accessCatalogEntries.capabilityKey, keys),
          sql`${accessCatalogEntries.entryJson}->>'parentKey' = ${parentKey}`,
        ),
      ),
    )
    .orderBy(desc(accessCatalogSnapshots.publishedAt), desc(accessCatalogSnapshots.catalogSnapshotId))
    .pipe(Effect.mapError((cause) => readUnavailable(cause)));
  const newest = rows[0]?.snapshot;
  if (newest === undefined) {
    return yield* readUnavailable();
  }
  const current = rows.flatMap(({ entry, snapshot }) => (snapshot === newest && entry !== null ? [entry] : []));
  const governed = governedFieldGroups(parentKey, groups, current);
  const covered = new Set(governed.flatMap(({ fields }) => fields));
  const historical: AccessFieldGroup[] = [];
  // The paths on R2 cannot prove which paths the same key governed on R1.
  if (rows.some(({ entry }) => entry?.parentKey === parentKey && entry.fields === undefined)) {
    return yield* readUnavailable();
  }
  for (const { entry } of rows) {
    if (entry?.parentKey !== parentKey) {
      continue;
    }
    const retired = entry.fields?.filter((path) => !covered.has(path)) ?? [];
    const [first, ...others] = retired;
    if (first !== undefined) {
      historical.push(...deletedGroup({ ...entry, fields: [first, ...others] }));
      for (const path of retired) {
        covered.add(path);
      }
    }
  }
  return [...governed, ...historical];
});

/** The same read over a Core database, as the seam a test may replace. */
export const makeReleasedFieldPaths = (database: {
  readonly executor: Pick<CoreDbExecutor, 'select'>;
}): ReleasedFieldPathsService => ({
  governed: (parentKey, groups, transaction) => governByRelease(transaction ?? database.executor, parentKey, groups),
});
