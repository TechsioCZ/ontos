import { and, desc, eq, sql } from 'drizzle-orm';
import { Context, Effect } from 'effect';

import { accessCatalogEntries, accessCatalogSnapshots } from '../../db/schema.ts';
import type { CoreDbExecutor } from '../../db/types.ts';
import { reviewedEntryJson } from '../catalog/reviewed-entry.ts';
import { lineageParents } from '../changes/catalog-diff.ts';
import type { AccessDecisionUnavailable } from '../decision/errors.ts';
import { governByRelease, readUnavailable } from './released-field-paths.ts';
import type { ReleasedFieldPathsService } from './released-field-paths.ts';
import { lacksAliasRecord } from './released-field-group-paths.ts';
import type { ReleasedFieldEntry } from './released-field-group-paths.ts';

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
  readonly otherReadGates: (
    unit: SearchListRead,
    transaction?: CoreDbExecutor,
  ) => Effect.Effect<OtherReadGates, AccessDecisionUnavailable>;
}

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

/** The field path reads and the other-read gates over one Core database, as the seam a test may replace. */
export const makeReleasedSearchPaths = (database: {
  readonly executor: Pick<CoreDbExecutor, 'select'>;
}): ReleasedSearchPathsService =>
  ReleasedSearchPaths.of({
    governed: (parentKey, groups, transaction) => governByRelease(transaction ?? database.executor, parentKey, groups),
    otherReadGates: (unit, transaction) => readOtherReadGates(transaction ?? database.executor, unit),
  });
