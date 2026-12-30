import type { ReleasedFieldEntry } from './released-field-group-paths.ts';
import { and, desc, eq, sql } from 'drizzle-orm';
import { Context, Effect, Equal, Layer, Ref } from 'effect';

import type { AccessFieldGroup } from '../../authorization/access-declaration.ts';
import { CoreDatabase } from '../../db/client.ts';
import { accessCatalogEntries, accessCatalogFieldPaths, accessCatalogSnapshots } from '../../db/schema.ts';
import type { CoreDbExecutor } from '../../db/types.ts';
import { reviewedEntryJson } from '../catalog/reviewed-entry.ts';
import type { AccessDecisionUnavailable } from '../decision/errors.ts';
import { accessDecisionUnavailable } from '../decision/errors.ts';
import {
  deletedGroup,
  governedFieldGroups,
  lacksAliasRecord,
  markUnrecorded,
  unknownReleasedFieldPaths,
} from './released-field-group-paths.ts';

/** The seam a runtime asks: its declaration and declared groups in, the groups it must govern out. */
export interface ReleasedFieldPathsService {
  readonly governed: (
    parentKey: string,
    groups: readonly AccessFieldGroup[],
    transaction?: CoreDbExecutor,
  ) => Effect.Effect<readonly AccessFieldGroup[], AccessDecisionUnavailable>;
}

/** The contract tag of the seam; a runtime is handed the implementation as an option by the Layer that builds it. */
export class ReleasedFieldPaths extends Context.Service<ReleasedFieldPaths, ReleasedFieldPathsService>()(
  '@app/core-runtime/access/enforcement/released-field-paths/ReleasedFieldPaths',
) {}

export const readUnavailable = (cause?: unknown): AccessDecisionUnavailable =>
  accessDecisionUnavailable('The published field groups could not be read', cause);

// Follow parent renames backwards even after a later publication drops its lineage.
// Each step moves to strictly older snapshots, so a newly reused predecessor key
// cannot impose its future fields on the successor. This only preserves restrictions:
// an earlier parent never supplies a live grant for a successor's field group.
const parentLineage = (parentKey: string) => sql`
  with recursive releases as (
    select catalog_snapshot_id, row_number() over (order by published_at, catalog_snapshot_id) as position
    from ${accessCatalogSnapshots}
  ), parents(parent_key, before_position) as (
    select ${parentKey}::text, null::bigint
    union
    select jsonb_array_elements_text(declaration.entry_json->'lineage'->'renamedFrom'), publication.position
    from parents
    join ${accessCatalogEntries} as declaration on declaration.capability_key = parents.parent_key
      and declaration.entry_json->'lineage'->'renamedFrom' is not null
    join releases as publication using (catalog_snapshot_id)
    where parents.before_position is null or publication.position < parents.before_position
  )`;

// Every governed read asks this of the whole release history, which grows with every deployment. The names alone come
// first, as an array the index on the parent key answers: PostgreSQL cannot estimate the walk, so given only the
// pairs it reads and parses every entry of every release. The pairs then keep each name to the releases it governs.
const historicalParent = (parentKey: string) => sql`
  ${accessCatalogEntries.entryJson}->>'parentKey' = any(array(
    ${parentLineage(parentKey)} select parents.parent_key from parents
  ))
  and (${accessCatalogEntries.catalogSnapshotId}, ${accessCatalogEntries.entryJson}->>'parentKey') in (
    ${parentLineage(parentKey)}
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

/** What the release history decides for this declaration, read through this executor; a release is global, so no scope is installed. */
const readGovernedReleases = Effect.fn('ReleasedFieldPaths.readHistory')(function* readGovernedReleasesEffect(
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
        // In the join, not in WHERE: a release that names nothing of this parent is still kept.
        historicalParent(parentKey),
      ),
    )
    .orderBy(
      desc(accessCatalogSnapshots.publishedAt),
      desc(accessCatalogSnapshots.catalogSnapshotId),
      releasedEntryOrder,
    )
    .pipe(Effect.mapError((cause) => readUnavailable(cause)));
  return governedFromReleases(parentKey, groups, rows);
});

const governedGroupsOf = (
  releases: GovernedReleases,
): Effect.Effect<readonly AccessFieldGroup[], AccessDecisionUnavailable> =>
  releases.kind === 'unknown' ? Effect.fail(unknownReleasedFieldPaths()) : Effect.succeed(releases.groups);

/** The groups to govern under this declaration, walked through this executor on every call. */
export const governByRelease = (
  executor: Pick<CoreDbExecutor, 'select'>,
  parentKey: string,
  groups: readonly AccessFieldGroup[],
) => readGovernedReleases(executor, parentKey, groups).pipe(Effect.flatMap(governedGroupsOf));

/**
 * Which release history the database holds now: its newest release, how many there are and how many paths were recorded
 * beside old ones. Releases and recorded paths are append-only, against UPDATE, DELETE and TRUNCATE, and a release
 * commits with its entries, so an equal answer is the same history. No row means nothing was published yet.
 */
const readReleaseHistory = (executor: Pick<CoreDbExecutor, 'select'>) =>
  executor
    .select({
      newest: accessCatalogSnapshots.catalogSnapshotId,
      recordedPaths: sql<number>`(select count(*)::int from ${accessCatalogFieldPaths})`,
      releases: sql<number>`(select count(*)::int from ${accessCatalogSnapshots})`,
    })
    .from(accessCatalogSnapshots)
    .orderBy(desc(accessCatalogSnapshots.publishedAt), desc(accessCatalogSnapshots.catalogSnapshotId))
    .limit(1)
    .pipe(
      Effect.mapError((cause) => readUnavailable(cause)),
      Effect.map(([row]) => (row === undefined ? '' : `${row.newest}:${row.releases}:${row.recordedPaths}`)),
    );

/** What one release history decided per parent key, with the declared groups it decided it for: no tenant or caller. */
interface DecidedHistory {
  readonly decisions: ReadonlyMap<
    string,
    { readonly groups: readonly AccessFieldGroup[]; readonly releases: GovernedReleases }
  >;
  readonly history: string;
}

const NOTHING_DECIDED: DecidedHistory = { decisions: new Map(), history: '' };

/**
 * The same read over a Core database, as the seam a test may replace. Walking the release history is the most
 * expensive statement of a governed read and its answer changes only when the history does, so every read asks which
 * history the database holds and walks it once per declaration. The history is asked BEFORE it is walked: a release
 * published in between leaves its newer answer under a history that never comes back. A read inside a caller's
 * transaction answers from that transaction alone.
 */
export const makeReleasedFieldPaths = (database: {
  readonly executor: Pick<CoreDbExecutor, 'select'>;
}): ReleasedFieldPathsService => {
  const decided = Ref.makeUnsafe(NOTHING_DECIDED);
  const governedNow = Effect.fn('ReleasedFieldPaths.governed')(function* governedNowEffect(
    parentKey: string,
    groups: readonly AccessFieldGroup[],
  ) {
    const history = yield* readReleaseHistory(database.executor);
    const kept = yield* Ref.get(decided);
    const known = kept.history === history ? kept.decisions.get(parentKey) : undefined;
    if (known !== undefined && Equal.equals(known.groups, groups)) {
      return yield* governedGroupsOf(known.releases);
    }
    const releases = yield* readGovernedReleases(database.executor, parentKey, groups);
    yield* Ref.update(decided, (current) => ({
      decisions: new Map(current.history === history ? current.decisions : []).set(parentKey, { groups, releases }),
      history,
    }));
    return yield* governedGroupsOf(releases);
  });
  return ReleasedFieldPaths.of({
    governed: (parentKey, groups, transaction) =>
      transaction === undefined ? governedNow(parentKey, groups) : governByRelease(transaction, parentKey, groups),
  });
};

/** One per read runtime, which lives as long as its host: what it decided for a history serves every later read. */
export const ReleasedFieldPathsLive = Layer.effect(
  ReleasedFieldPaths,
  CoreDatabase.pipe(Effect.map(makeReleasedFieldPaths)),
);
