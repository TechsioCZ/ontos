import { and, desc, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Context, Effect } from 'effect';

import type { AccessFieldGroup } from '../../authorization/access-declaration.ts';
import { accessCatalogEntries, accessCatalogSnapshots } from '../../db/schema.ts';
import type { CoreDbExecutor } from '../../db/types.ts';
import { reviewedEntryJson } from '../catalog/reviewed-entry.ts';
import { lineageParents } from '../changes/catalog-diff.ts';
import type { AccessDecisionUnavailable } from '../decision/errors.ts';
import { governedFromReleases, governByRelease, lacksAliasRecord, readUnavailable } from './released-field-paths.ts';
import type { ReleasedEntryRow, ReleasedFieldEntry, ReleasedFieldPathsService } from './released-field-paths.ts';

/**
 * What releases say about the OTHER reads of a Search unit's resource (#2251 C1). No release records
 * which list read a unit is listed under, so any of them may have been it: a gate the unit had under
 * one must survive a move to a sibling read, a read renamed within the resource, and a resource rename
 * that a read's lineage declares. A resource renamed without lineage cannot be linked to its past.
 */
export interface OtherReadGates {
  /** One of them may have gated any mapped field: under an unrecorded alias, or under unrecorded paths. */
  readonly everyField: boolean;
  /** Result paths their field read groups govern. */
  readonly paths: readonly string[];
}

/** A Search unit and the list read the running build lists it under. */
export interface SearchListRead {
  /** The lineage that list read declares: no release may know its new key yet. */
  readonly lineage?: { readonly renamedFrom?: readonly string[]; readonly splitFrom?: string } | undefined;
  readonly moduleId: string;
  /** The declaration key of the list read, which its field groups name as their parent. */
  readonly parentKey: string;
  readonly resourceType: string;
}

// The manifest keeps a unit's list read key under `<module>.<resource>.`, in every build.
const resourceKeyPrefix = ({ moduleId, resourceType }: SearchListRead): string =>
  `${moduleId}.${resourceType.slice(resourceType.lastIndexOf('.') + 1)}.`;

const prefixOf = (key: string): string => key.slice(0, key.lastIndexOf('.') + 1);

/** The prefixes known before any release is read: the running name and the ones it declares it had. */
const runningPrefixes = (unit: SearchListRead): readonly string[] => [
  ...new Set([resourceKeyPrefix(unit), ...lineageParents(unit).map(prefixOf)]),
];

const declares = (release: readonly ReleasedFieldEntry[] = [], key?: string): boolean =>
  release.some((entry) => entry.key === key);

/** The resource under its name today and under every former name a read's lineage declares. */
const resourcePrefixes = (
  unit: SearchListRead,
  releases: readonly (readonly ReleasedFieldEntry[])[],
): readonly string[] => {
  const reads = releases.flat().filter(({ kind }) => kind === 'read');
  const prefixes = new Set(runningPrefixes(unit));
  // A Set also visits what the loop adds, so a chain of renames is followed to its end.
  for (const prefix of prefixes) {
    for (const read of reads) {
      if (read.key.startsWith(prefix)) {
        for (const former of lineageParents(read)) {
          prefixes.add(prefixOf(former));
        }
      }
    }
  }
  return [...prefixes];
};

/**
 * The field groups of the resource's other reads, each with its release. The releases before a declared
 * rename held this very read under its former key, and `governByRelease` already governs those as its own.
 */
const otherReadEntries = (unit: SearchListRead, releases: readonly (readonly ReleasedFieldEntry[])[]) => {
  const prefixes = resourcePrefixes(unit, releases);
  const sameRead = new Set([unit.parentKey]);
  return releases.flatMap((release) => {
    const others = release.filter(
      ({ kind, parentKey }) =>
        kind === 'field_read' &&
        parentKey !== undefined &&
        !sameRead.has(parentKey) &&
        prefixes.some((prefix) => parentKey.startsWith(prefix)),
    );
    // A rename declared here reaches only the strictly older releases.
    const former = release.flatMap(({ key, lineage }) => (sameRead.has(key) ? (lineage?.renamedFrom ?? []) : []));
    for (const key of former) {
      sameRead.add(key);
    }
    return others.map((entry) => ({ entry, release }));
  });
};

/**
 * The gates of the resource's other reads over every release, newest first. A group without field paths
 * may have gated anything. An alias a release did not record counts where this list read may not have
 * been the unit's read: the newest release retired the other read, or lacks this one and so did that release.
 * A read both sit beside, such as a detail read, gates what its recorded paths name and nothing more.
 */
export const otherReadGates = (
  unit: SearchListRead,
  releases: readonly (readonly ReleasedFieldEntry[])[],
): OtherReadGates => {
  const others = otherReadEntries(unit, releases);
  const [newest] = releases;
  const readInNewest = declares(newest, unit.parentKey);
  return {
    everyField: others.some(
      ({ entry, release }) =>
        entry.fields === undefined ||
        (lacksAliasRecord(entry) &&
          (!declares(newest, entry.parentKey) || (!readInNewest && !declares(release, unit.parentKey)))),
    ),
    paths: [...new Set(others.flatMap(({ entry }) => entry.fields ?? []))],
  };
};

/** The seam OntOS Search asks: it also has to know what another list read of the same unit gated. */
export interface ReleasedSearchPathsService extends ReleasedFieldPathsService {
  /**
   * The gates of every requested unit from ONE read of the release history, in input order: the unit's
   * own governed field groups and the gates of the other reads of its resource. A publication whose
   * paths cannot be interpreted answers `unknown` for its own unit alone, as `governed` refuses it.
   */
  readonly gatesOf: (
    units: readonly ReleasedSearchUnit[],
    transaction?: CoreDbExecutor,
  ) => Effect.Effect<readonly ReleasedSearchUnitGates[], AccessDecisionUnavailable>;
  readonly otherReadGates: (
    unit: SearchListRead,
    transaction?: CoreDbExecutor,
  ) => Effect.Effect<OtherReadGates, AccessDecisionUnavailable>;
}

/** One unit's release question: its list read and the field groups the deploy declares under it. */
export interface ReleasedSearchUnit {
  readonly groups: readonly AccessFieldGroup[];
  readonly unit: SearchListRead;
}

/** What one read of the release history decides for one unit. */
export type ReleasedSearchUnitGates =
  | { readonly kind: 'unknown' }
  | { readonly gates: readonly AccessFieldGroup[]; readonly kind: 'gates'; readonly otherReads: OtherReadGates };

/** The contract of the Search seam; OntOS Search is handed the implementation as an option. */
class ReleasedSearchPaths extends Context.Service<ReleasedSearchPaths, ReleasedSearchPathsService>()(
  '@app/core-runtime/access/enforcement/released-search-paths/ReleasedSearchPaths',
) {}

// The SQL form of `resourcePrefixes`, deciding which entries of a release are read at all.
const ofResource = (seeds: readonly string[]) => sql`exists (
  with recursive prefixes(prefix) as (
    select seed from unnest(array[${sql.join(
      seeds.map((seed) => sql`${seed}`),
      sql`, `,
    )}]::text[]) as running(seed)
    union
    select regexp_replace(former.key, '[^.]*$', '')
    from prefixes
    join ${accessCatalogEntries} as declaration
      on starts_with(declaration.capability_key, prefixes.prefix) and declaration.entry_json->>'kind' = 'read'
    cross join lateral jsonb_array_elements_text(
      coalesce(declaration.entry_json->'lineage'->'renamedFrom', '[]'::jsonb)
        || coalesce(declaration.entry_json->'lineage'->'splitFrom', '[]'::jsonb)
    ) as former(key)
  )
  select 1 from prefixes
  where starts_with(${accessCatalogEntries.capabilityKey}, prefixes.prefix)
    or starts_with(${accessCatalogEntries.entryJson}->>'parentKey', prefixes.prefix)
)`;

/** `otherReadGates` over every release, read through this executor in one statement. */
const readOtherReadGates = Effect.fn('ReleasedFieldPaths.otherReadGates')(function* readOtherReadGatesEffect(
  executor: Pick<CoreDbExecutor, 'select'>,
  unit: SearchListRead,
) {
  // The left join keeps a release that holds nothing of the resource: it too lacks the list read.
  const rows = yield* executor
    .select({ entry: reviewedEntryJson, snapshot: accessCatalogSnapshots.catalogSnapshotId })
    .from(accessCatalogSnapshots)
    .leftJoin(
      accessCatalogEntries,
      and(
        eq(accessCatalogEntries.catalogSnapshotId, accessCatalogSnapshots.catalogSnapshotId),
        ofResource(runningPrefixes(unit)),
      ),
    )
    .orderBy(desc(accessCatalogSnapshots.publishedAt), desc(accessCatalogSnapshots.catalogSnapshotId))
    .pipe(Effect.mapError((cause) => readUnavailable(cause)));
  const releases = new Map<string, ReleasedFieldEntry[]>();
  for (const { entry, snapshot } of rows) {
    const release = releases.get(snapshot) ?? [];
    releases.set(snapshot, entry === null ? release : [...release, entry]);
  }
  return otherReadGates(unit, [...releases.values()]);
});

/** A bound PostgreSQL text (or integer) array of the given values, as the release reads take their seeds. */
const textArray = (values: readonly string[]): SQL =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
const integerArray = (values: readonly number[]): SQL =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::integer[]`;

/**
 * The release rows of every requested parent, in ONE statement: for each parent key the entries of
 * every release that names the key or a former name of it, and the release itself even where it holds
 * nothing of the key. It is `historicalParent` for the whole page instead of for one parent: the
 * lineage walk stays the same set walk, tagged with the position of the parent that asked.
 */
const ownReleaseRows = (parentKeys: readonly string[]): SQL => sql`
  with recursive releases as (
    select catalog_snapshot_id, row_number() over (order by published_at, catalog_snapshot_id) as position
    from ${accessCatalogSnapshots}
  ), parents(unit_index, parent_key, before_position) as (
    select seed.position::integer, seed.parent_key, null::bigint
    from unnest(${textArray(parentKeys)}) with ordinality as seed(parent_key, position)
    union
    select parents.unit_index, former.key, publication.position
    from parents
    join ${accessCatalogEntries} as declaration on declaration.capability_key = parents.parent_key
    join releases as publication using (catalog_snapshot_id)
    cross join lateral jsonb_array_elements_text(declaration.entry_json->'lineage'->'renamedFrom') as former(key)
    where parents.before_position is null or publication.position < parents.before_position
  ), pairs(unit_index, catalog_snapshot_id, parent_key) as (
    select parents.unit_index, releases.catalog_snapshot_id, parents.parent_key
    from releases join parents on parents.before_position is null or releases.position < parents.before_position
  )
  select seed.position::integer as unit_index,
    ${accessCatalogSnapshots.catalogSnapshotId} as snapshot,
    ${reviewedEntryJson} as entry
  from unnest(${textArray(parentKeys)}) with ordinality as seed(parent_key, position)
  cross join ${accessCatalogSnapshots}
  left join ${accessCatalogEntries}
    on ${accessCatalogEntries.catalogSnapshotId} = ${accessCatalogSnapshots.catalogSnapshotId}
    and exists (
      select 1 from pairs
      where pairs.unit_index = seed.position::integer
        and pairs.catalog_snapshot_id = ${accessCatalogEntries.catalogSnapshotId}
        and pairs.parent_key = ${accessCatalogEntries.entryJson}->>'parentKey'
    )
  order by seed.position, ${accessCatalogSnapshots.publishedAt} desc, ${accessCatalogSnapshots.catalogSnapshotId} desc`;

/** One unit's seed prefixes, tagged with the unit that asked them. */
interface ReleaseSeed {
  readonly prefix: string;
  readonly unitIndex: number;
}

/**
 * The release rows of the other reads of every requested unit's resource, in ONE statement: the
 * prefix walk of `ofResource` over the whole page, tagged with the unit that asked it, so no unit's
 * walk can reach another's.
 */
const otherReleaseRows = (seeds: readonly ReleaseSeed[], unitIndexes: readonly number[]): SQL => sql`
  with recursive seeds(unit_index, prefix) as (
    select seed.unit_index, seed.prefix
    from unnest(${integerArray(seeds.map(({ unitIndex }) => unitIndex))}, ${textArray(seeds.map(({ prefix }) => prefix))})
      as seed(unit_index, prefix)
  ), prefixes(unit_index, prefix) as (
    select seeds.unit_index, seeds.prefix from seeds
    union
    select prefixes.unit_index, regexp_replace(former.key, '[^.]*$', '')
    from prefixes
    join ${accessCatalogEntries} as declaration
      on starts_with(declaration.capability_key, prefixes.prefix) and declaration.entry_json->>'kind' = 'read'
    cross join lateral jsonb_array_elements_text(
      coalesce(declaration.entry_json->'lineage'->'renamedFrom', '[]'::jsonb)
        || coalesce(declaration.entry_json->'lineage'->'splitFrom', '[]'::jsonb)
    ) as former(key)
  ), units(unit_index) as (
    select unnest(${integerArray(unitIndexes)}) as unit_index
  )
  select units.unit_index as unit_index,
    ${accessCatalogSnapshots.catalogSnapshotId} as snapshot,
    ${reviewedEntryJson} as entry
  from units
  cross join ${accessCatalogSnapshots}
  left join ${accessCatalogEntries}
    on ${accessCatalogEntries.catalogSnapshotId} = ${accessCatalogSnapshots.catalogSnapshotId}
    and exists (
      select 1 from prefixes
      where prefixes.unit_index = units.unit_index
        and (starts_with(${accessCatalogEntries.capabilityKey}, prefixes.prefix)
          or starts_with(${accessCatalogEntries.entryJson}->>'parentKey', prefixes.prefix))
    )
  order by units.unit_index, ${accessCatalogSnapshots.publishedAt} desc, ${accessCatalogSnapshots.catalogSnapshotId} desc`;

/** One release read row: the asking unit, the release and its reviewed entry (none where it holds nothing). */
interface ReleaseRow {
  readonly entry: ReleasedFieldEntry | null;
  readonly snapshot: string;
  readonly unit_index: number;
}

/** The rows of each unit, in the order the statement returned them: newest release first. */
const rowsOfUnits = (rows: readonly ReleaseRow[], count: number): readonly (readonly ReleaseRow[])[] => {
  const byUnit = new Map<number, ReleaseRow[]>();
  for (const row of rows) {
    const kept = byUnit.get(row.unit_index) ?? [];
    byUnit.set(row.unit_index, [...kept, row]);
  }
  return Array.from({ length: count }, (_unit, index) => byUnit.get(index) ?? []);
};

/** The releases a unit's rows hold, newest first, each with the entries it holds of the resource. */
const releasesOf = (rows: readonly ReleasedEntryRow[]): readonly (readonly ReleasedFieldEntry[])[] => {
  const releases = new Map<string, ReleasedFieldEntry[]>();
  for (const { entry, snapshot } of rows) {
    const release = releases.get(snapshot) ?? [];
    releases.set(snapshot, entry === null ? release : [...release, entry]);
  }
  return [...releases.values()];
};

/** The distinct seed prefixes of every unit, each tagged with its unit's position. */
const seedsOf = (units: readonly ReleasedSearchUnit[]): readonly ReleaseSeed[] => {
  const seeds = new Map<string, ReleaseSeed>();
  for (const [unitIndex, { unit }] of units.entries()) {
    for (const prefix of runningPrefixes(unit)) {
      seeds.set(`${unitIndex}\u0000${prefix}`, { prefix, unitIndex });
    }
  }
  return [...seeds.values()];
};

/**
 * `governed` and `otherReadGates` for a page of units over two statements instead of two per unit;
 * each unit's answer is decided by the same pure functions, over its own rows only.
 */
const readReleasedGates = Effect.fn('ReleasedSearchPaths.gatesOf')(function* readReleasedGatesEffect(
  executor: Pick<CoreDbExecutor, 'select'>,
  units: readonly ReleasedSearchUnit[],
) {
  if (units.length === 0) {
    return [];
  }
  // One statement each, read through the piece of the driver a governed read is handed.
  const releaseRows = (statement: SQL) =>
    executor
      .select({
        entry: sql<ReleasedFieldEntry | null>`entry`,
        snapshot: sql<string>`snapshot`,
        unit_index: sql<number>`unit_index`,
      })
      .from(sql`(${statement}) as release_rows`)
      .pipe(
        Effect.mapError((cause) => readUnavailable(cause)),
        Effect.map((rows): readonly ReleaseRow[] => rows),
      );
  // Both statements share the admission's one connection: they run in order, never concurrently.
  const own = yield* releaseRows(ownReleaseRows(units.map(({ unit }) => unit.parentKey)));
  // oxlint-disable-next-line effect-native/no-sequential-independent-yields -- one transaction, one connection.
  const other = yield* releaseRows(
    otherReleaseRows(
      seedsOf(units),
      units.map((_unit, index) => index),
    ),
  );
  const ownRows = rowsOfUnits(own, units.length);
  const otherRows = rowsOfUnits(other, units.length);
  return units.map(({ groups, unit }, index): ReleasedSearchUnitGates => {
    const governed = governedFromReleases(unit.parentKey, groups, ownRows[index] ?? []);
    return governed.kind === 'unknown'
      ? { kind: 'unknown' }
      : { gates: governed.groups, kind: 'gates', otherReads: otherReadGates(unit, releasesOf(otherRows[index] ?? [])) };
  });
});

/** The field path reads and the other-read gates over one Core database, as the seam a test may replace. */
export const makeReleasedSearchPaths = (database: {
  readonly executor: Pick<CoreDbExecutor, 'select'>;
}): ReleasedSearchPathsService =>
  ReleasedSearchPaths.of({
    gatesOf: (units, transaction) => readReleasedGates(transaction ?? database.executor, units),
    governed: (parentKey, groups, transaction) => governByRelease(transaction ?? database.executor, parentKey, groups),
    otherReadGates: (unit, transaction) => readOtherReadGates(transaction ?? database.executor, unit),
  });
