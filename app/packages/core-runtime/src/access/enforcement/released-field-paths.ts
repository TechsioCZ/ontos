import { and, desc, eq, sql } from 'drizzle-orm';
import { Context, Effect } from 'effect';

import { AccessKeySchema } from '../../authorization/access-declaration.ts';
import type { AccessFieldGroup } from '../../authorization/access-declaration.ts';
import { accessCatalogEntries, accessCatalogSnapshots } from '../../db/schema.ts';
import type { CoreDbExecutor } from '../../db/types.ts';
import { reviewedEntryJson } from '../catalog/reviewed-entry.ts';
import type { CatalogSnapshotEntry } from '../model.ts';
import { accessDecisionUnavailable, AccessDecisionUnavailable } from '../decision/errors.ts';
import { decisionReason } from '../decision/contract.ts';
import type { AccessDecision } from '../decision/contract.ts';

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
  | 'fieldClass'
  | 'fields'
  | 'key'
  | 'kind'
  | 'lineage'
  | 'modes'
  | 'parentKey'
  | 'placement'
  | 'risk'
  | 'searchAliasesRecorded'
>;

// Internal metadata survives the per-path and per-class object spreads. No owner key
// is reserved, extended, or interpreted as evidence that a path is pending.
const pendingRelease = Symbol('pendingRelease');
export const isPendingFieldGroup = (group: AccessFieldGroup): boolean => pendingRelease in group;

// A release published before alias bindings were recorded names paths only (#2251 C1): a staff Search
// field could have been gated by this group in a registration alone, so its absence proves nothing.
const unrecordedSearchAliases = Symbol('unrecordedSearchAliases');
export const hasUnrecordedSearchAliases = (group: AccessFieldGroup): boolean => unrecordedSearchAliases in group;

export const lacksAliasRecord = (entry: ReleasedFieldEntry): boolean =>
  entry.kind === 'field_read' && entry.searchAliasesRecorded !== true;

const markUnrecorded = (
  groups: readonly AccessFieldGroup[],
  unrecorded: ReadonlySet<string>,
): readonly AccessFieldGroup[] =>
  groups.map((group) =>
    unrecorded.has(group.key) ? Object.freeze({ ...group, [unrecordedSearchAliases]: true }) : group,
  );

export const pendingFieldDecision: AccessDecision = {
  evidence: [],
  outcome: 'DENIED',
  reasons: [decisionReason('deny.insufficient_grant')],
  selectors: [],
};

/** This parent's legacy publication cannot be interpreted. Other parents remain usable. */
export const unknownReleasedFieldPaths = (): AccessDecisionUnavailable =>
  new AccessDecisionUnavailable({
    reason: 'Historical field paths are unknown for this parent',
    unknownFieldMapping: true,
  });

/** A group the release still names under this parent and the deploy no longer declares: its paths stay dark. */
const deletedGroup = (
  entry: ReleasedFieldEntry,
  fields: readonly string[] | undefined = entry.fields,
): readonly AccessFieldGroup[] => {
  const { fieldClass, kind, modes, placement, risk } = entry;
  if (fields === undefined || (kind !== 'field_read' && kind !== 'field_write')) {
    return [];
  }
  return [
    Object.freeze({
      fieldClass: fieldClass ?? 'unclassified',
      fields,
      key: AccessKeySchema.make(entry.key),
      kind,
      modes,
      [pendingRelease]: true,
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
          [pendingRelease]: true,
        }),
      ];
};

/**
 * The groups to govern: each declared group with the paths the published release also governs, and each
 * group of this parent the release names and the code deleted. A group the release knows keeps back, for
 * every caller, a path the code added and the release does not name. Pending paths are denied
 * independently of any grant the caller might have on the same key.
 */
export const governedFieldGroups = (
  parentKey: string,
  groups: readonly AccessFieldGroup[],
  released: readonly ReleasedFieldEntry[],
): readonly AccessFieldGroup[] => {
  const byKey = new Map<string, ReleasedFieldEntry>(released.map((entry) => [entry.key, entry]));
  const declaredKeys = new Set<string>(groups.map(({ key }) => key));
  return markUnrecorded(
    [
      ...groups.flatMap((group) => {
        const named = byKey.get(group.key);
        return governedGroup(group, named?.parentKey === parentKey ? (named.fields ?? []) : []);
      }),
      ...released.flatMap((entry) =>
        entry.parentKey === parentKey && !declaredKeys.has(entry.key) ? deletedGroup(entry) : [],
      ),
    ],
    new Set(released.flatMap((entry) => (entry.parentKey === parentKey && lacksAliasRecord(entry) ? [entry.key] : []))),
  );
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

export const readUnavailable = (cause?: unknown): AccessDecisionUnavailable =>
  accessDecisionUnavailable('The published field groups could not be read', cause);

// Follow parent renames backwards even after a later publication drops its lineage.
// Each step moves to strictly older snapshots, so a newly reused predecessor key
// cannot impose its future fields on the successor. This only preserves restrictions:
// an earlier parent never supplies a live grant for a successor's field group.
const historicalParent = (parentKey: string) => sql`
  (${accessCatalogEntries.catalogSnapshotId}, ${accessCatalogEntries.entryJson}->>'parentKey') in (
    with recursive releases as (
      select catalog_snapshot_id, row_number() over (order by published_at, catalog_snapshot_id) as position
      from ${accessCatalogSnapshots}
    ), parents(parent_key, before_position) as (
      select ${parentKey}::text, null::bigint
      union
      select jsonb_array_elements_text(declaration.entry_json->'lineage'->'renamedFrom'), publication.position
      from parents
      join ${accessCatalogEntries} as declaration on declaration.capability_key = parents.parent_key
      join releases as publication using (catalog_snapshot_id)
      where parents.before_position is null or publication.position < parents.before_position
    )
    select releases.catalog_snapshot_id, parents.parent_key
    from releases join parents on parents.before_position is null or releases.position < parents.before_position
  )`;

/**
 * A release's entries in key order, by code point. After newest release first it makes the read's order
 * total: the groups a parent governs come out the same whatever plan read them, and a page read that
 * sorts its rows itself (`releasedGatesOf`) can sort them exactly the same way.
 */
export const releasedEntryOrder = sql`${accessCatalogEntries.capabilityKey} collate "C"`;

/** One entry of a release as a governed read reads it, or none where the release holds nothing of the parent. */
export interface ReleasedEntryRow {
  readonly entry: ReleasedFieldEntry | null;
  readonly snapshot: string;
}

/** What one parent's release rows decide: its governed groups, or a publication whose paths cannot be interpreted. */
export type GovernedReleases =
  | { readonly groups: readonly AccessFieldGroup[]; readonly kind: 'governed' }
  | { readonly kind: 'unknown' };

/**
 * The groups to govern under this declaration for rows already read in `governByRelease`'s order
 * (newest release first): the one decision of the release read, kept pure so a page of units decides
 * from one read of the release history instead of one read each (`ReleasedSearchPathsService`).
 */
export const governedFromReleases = (
  parentKey: string,
  groups: readonly AccessFieldGroup[],
  rows: readonly ReleasedEntryRow[],
): GovernedReleases => {
  const newest = rows[0]?.snapshot;
  // Before the first publication no release has named a path, so none can have been protected: the
  // declaration alone decides, and each declared group still rides its own access decision.
  if (newest === undefined) {
    return { groups, kind: 'governed' };
  }
  const current = rows.flatMap(({ entry, snapshot }) => (snapshot === newest && entry !== null ? [entry] : []));
  const governed = governedFieldGroups(parentKey, groups, current);
  const covered = new Set(governed.flatMap(({ fields }) => fields));
  const historical: AccessFieldGroup[] = [];
  // The paths on R2 cannot prove which paths the same key governed on R1.
  if (rows.some(({ entry }) => entry !== null && entry.fields === undefined)) {
    return { kind: 'unknown' };
  }
  for (const { entry } of rows) {
    if (entry === null) {
      continue;
    }
    const retired = entry.fields?.filter((path) => !covered.has(path)) ?? [];
    if (retired.length > 0) {
      historical.push(...deletedGroup(entry, retired));
      for (const path of retired) {
        covered.add(path);
      }
    }
  }
  // One release without the record leaves a key's aliases unknown, however many later ones carry it.
  const unrecorded = new Map(
    rows.flatMap(({ entry }) => (entry !== null && lacksAliasRecord(entry) ? [[entry.key, entry] as const] : [])),
  );
  const all = [...governed, ...historical];
  const named = new Set<string>(all.map(({ key }) => key));
  // A key whose every path another group took over is still named, holding no path, so it redacts nothing.
  const aliasesOnly = [...unrecorded.values()].flatMap((entry) =>
    named.has(entry.key) ? [] : deletedGroup(entry, []),
  );
  return { groups: markUnrecorded([...all, ...aliasesOnly], new Set(unrecorded.keys())), kind: 'governed' };
};

/** The groups to govern under this declaration, read through this executor; a release is global, so no scope is installed. */
export const governByRelease = Effect.fn('ReleasedFieldPaths.governed')(function* governByReleaseEffect(
  executor: Pick<CoreDbExecutor, 'select'>,
  parentKey: string,
  groups: readonly AccessFieldGroup[],
) {
  // The left join keeps the newest release visible even if it removed every group of
  // this parent. A single statement gives current and historical paths one read point.
  const rows = yield* executor
    .select({ entry: reviewedEntryJson, snapshot: accessCatalogSnapshots.catalogSnapshotId })
    .from(accessCatalogSnapshots)
    .leftJoin(
      accessCatalogEntries,
      and(
        eq(accessCatalogEntries.catalogSnapshotId, accessCatalogSnapshots.catalogSnapshotId),
        historicalParent(parentKey),
      ),
    )
    .orderBy(
      desc(accessCatalogSnapshots.publishedAt),
      desc(accessCatalogSnapshots.catalogSnapshotId),
      releasedEntryOrder,
    )
    .pipe(Effect.mapError((cause) => readUnavailable(cause)));
  const governed = governedFromReleases(parentKey, groups, rows);
  return governed.kind === 'unknown' ? yield* unknownReleasedFieldPaths() : governed.groups;
});

/** The same read over a Core database, as the seam a test may replace. */
export const makeReleasedFieldPaths = (database: {
  readonly executor: Pick<CoreDbExecutor, 'select'>;
}): ReleasedFieldPathsService => ({
  governed: (parentKey, groups, transaction) => governByRelease(transaction ?? database.executor, parentKey, groups),
});
