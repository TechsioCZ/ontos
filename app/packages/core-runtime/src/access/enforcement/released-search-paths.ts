import { and, desc, eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Context, Effect, Option, Schema } from 'effect';

import type { AccessFieldGroup } from '../../authorization/access-declaration.ts';
import { accessCatalogEntries, accessCatalogSnapshots } from '../../db/schema.ts';
import type { CoreDbExecutor } from '../../db/types.ts';
import { reviewedEntryJson } from '../catalog/reviewed-entry.ts';
import { lineageParents } from '../changes/catalog-diff.ts';
import type { AccessDecisionUnavailable } from '../decision/errors.ts';
import { governedFromReleases, governByRelease, readUnavailable, releasedEntryOrder } from './released-field-paths.ts';
import type { ReleasedEntryRow, ReleasedFieldPathsService } from './released-field-paths.ts';
import { lacksAliasRecord, unknownReleasedFieldPaths } from './released-field-group-paths.ts';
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

/** One Search unit's release question: its list read and the field groups the deploy declares under it. */
export interface ReleasedSearchUnit {
  readonly groups: readonly AccessFieldGroup[];
  readonly unit: SearchListRead;
}

/** What the release history decides for one Search unit: exactly what `governed` and `otherReadGates` answer. */
export interface ReleasedSearchUnitGates {
  readonly governed: readonly AccessFieldGroup[];
  readonly otherReads: OtherReadGates;
}

/**
 * The answers of one read of the release history, for the units it was asked about. A unit answers what
 * its own `governed` and `otherReadGates` reads answer, refusals included: a publication whose paths
 * cannot be interpreted refuses its own unit (`unknownFieldMapping`), and a unit the read was not asked
 * about is unavailable, never open.
 */
export type ReleasedSearchGates = (
  unit: ReleasedSearchUnit,
) => Effect.Effect<ReleasedSearchUnitGates, AccessDecisionUnavailable>;

/** The seam OntOS Search asks: it also has to know what another list read of the same unit gated. */
export interface ReleasedSearchPathsService extends ReleasedFieldPathsService {
  /** `governed` and `otherReadGates` of a whole page of units, in two statements instead of two per unit. */
  readonly gatesOf: (
    units: readonly ReleasedSearchUnit[],
    transaction?: CoreDbExecutor,
  ) => Effect.Effect<ReleasedSearchGates, AccessDecisionUnavailable>;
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

/** The releases a unit's rows hold, newest first, each with the entries it holds of the resource. */
const releasesOf = (rows: readonly ReleasedEntryRow[]): readonly (readonly ReleasedFieldEntry[])[] => {
  const releases = new Map<string, ReleasedFieldEntry[]>();
  for (const { entry, snapshot } of rows) {
    const release = releases.get(snapshot) ?? [];
    releases.set(snapshot, entry === null ? release : [...release, entry]);
  }
  return [...releases.values()];
};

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
    .orderBy(
      desc(accessCatalogSnapshots.publishedAt),
      desc(accessCatalogSnapshots.catalogSnapshotId),
      releasedEntryOrder,
    )
    .pipe(Effect.mapError((cause) => readUnavailable(cause)));
  return otherReadGates(unit, releasesOf(rows));
});

/** A seed key is the JSON array of its prefixes, as the statement reads it back (`jsonb_array_elements_text`). */
const encodeSeedKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * The question a unit's other reads are asked under: the seed prefixes `otherReadGates` walks from, as
 * the page statement receives them. The statement walks from this very value, so a row naming it was
 * read for these prefixes and for nothing else.
 */
const releaseSeedKey = (unit: SearchListRead): Effect.Effect<string, AccessDecisionUnavailable> =>
  encodeSeedKey(runningPrefixes(unit)).pipe(Effect.mapError((cause) => readUnavailable(cause)));

/** A bound PostgreSQL text array of the given values. */
const textArray = (values: readonly string[]): SQL =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

/**
 * `governByRelease`'s statement for every asked parent key at once. Each parent key is its own question:
 * its lineage walk backwards through `renamedFrom` starts from it alone, and every row returns the key it
 * answers (`asked_key`) and the parent names the walk admits in that release (`scope`), so the reader
 * can prove that each entry belongs to the question it is returned for.
 */
const ownReleaseRows = (parentKeys: readonly string[]): SQL => sql`
  with recursive releases as (
    select catalog_snapshot_id, row_number() over (order by published_at, catalog_snapshot_id) as position
    from ${accessCatalogSnapshots}
  ), asked(asked_key) as (
    select distinct seed.asked_key from unnest(${textArray(parentKeys)}) as seed(asked_key)
  ), parents(asked_key, parent_key, before_position) as (
    select asked.asked_key, asked.asked_key, null::bigint from asked
    union
    select parents.asked_key, former.key, publication.position
    from parents
    join ${accessCatalogEntries} as declaration on declaration.capability_key = parents.parent_key
    join releases as publication using (catalog_snapshot_id)
    cross join lateral jsonb_array_elements_text(declaration.entry_json->'lineage'->'renamedFrom') as former(key)
    where parents.before_position is null or publication.position < parents.before_position
  ), lineages as (
    select asked.asked_key, releases.catalog_snapshot_id, releases.position,
      array(
        select distinct parents.parent_key from parents
        where parents.asked_key = asked.asked_key
          and (parents.before_position is null or releases.position < parents.before_position)
      ) as parent_keys
    from asked cross join releases
  )
  select lineages.asked_key as asked_key,
    lineages.catalog_snapshot_id as release_id,
    lineages.position::integer as release_position,
    to_jsonb(lineages.parent_keys) as scope,
    ${reviewedEntryJson} as entry
  from lineages
  left join ${accessCatalogEntries}
    on ${accessCatalogEntries.catalogSnapshotId} = lineages.catalog_snapshot_id
    and ${accessCatalogEntries.entryJson}->>'parentKey' = any(lineages.parent_keys)`;

/**
 * `readOtherReadGates`' statement for every asked seed key at once (`releaseSeedKey`). Each key is its own
 * question: its prefix walk starts from the prefixes the key itself holds, and every row returns the key
 * it answers and the prefixes the walk reached (`scope`).
 */
const otherReleaseRows = (seedKeys: readonly string[]): SQL => sql`
  with recursive releases as (
    select catalog_snapshot_id, row_number() over (order by published_at, catalog_snapshot_id) as position
    from ${accessCatalogSnapshots}
  ), asked(asked_key) as (
    select distinct seed.asked_key from unnest(${textArray(seedKeys)}) as seed(asked_key)
  ), prefixes(asked_key, prefix) as (
    select asked.asked_key, seed.prefix
    from asked cross join lateral jsonb_array_elements_text(asked.asked_key::jsonb) as seed(prefix)
    union
    select prefixes.asked_key, regexp_replace(former.key, '[^.]*$', '')
    from prefixes
    join ${accessCatalogEntries} as declaration
      on starts_with(declaration.capability_key, prefixes.prefix) and declaration.entry_json->>'kind' = 'read'
    cross join lateral jsonb_array_elements_text(
      coalesce(declaration.entry_json->'lineage'->'renamedFrom', '[]'::jsonb)
        || coalesce(declaration.entry_json->'lineage'->'splitFrom', '[]'::jsonb)
    ) as former(key)
  ), walks as (
    select asked.asked_key,
      array(select prefixes.prefix from prefixes where prefixes.asked_key = asked.asked_key) as walked_prefixes
    from asked
  )
  select walks.asked_key as asked_key,
    releases.catalog_snapshot_id as release_id,
    releases.position::integer as release_position,
    to_jsonb(walks.walked_prefixes) as scope,
    ${reviewedEntryJson} as entry
  from walks
  cross join releases
  left join ${accessCatalogEntries}
    on ${accessCatalogEntries.catalogSnapshotId} = releases.catalog_snapshot_id
    and exists (
      select 1 from unnest(walks.walked_prefixes) as walked(prefix)
      where starts_with(${accessCatalogEntries.capabilityKey}, walked.prefix)
        or starts_with(${accessCatalogEntries.entryJson}->>'parentKey', walked.prefix)
    )`;

/**
 * One row of a page's release statement as the driver hands it over: the question it answers, a release,
 * and one reviewed entry of it or none. Only the entry is trusted as stored, as `governByRelease` trusts it.
 */
export interface ReleaseStatementRow {
  /** The question the row answers, exactly as it was asked: a parent key, or a seed key. */
  readonly asked_key: unknown;
  readonly entry: ReleasedFieldEntry | null;
  readonly release_id: unknown;
  /** The release's place in publication order, oldest first. */
  readonly release_position: unknown;
  /** What the question's walk admits entries under in this release: parent keys, or key prefixes. */
  readonly scope: unknown;
}

/** Runs one release statement of a page: the database, or a script in a test. */
export type ReleaseStatement = (
  statement: SQL,
) => Effect.Effect<readonly ReleaseStatementRow[], AccessDecisionUnavailable>;

/** One release statement over a Core executor, on the governed read's own connection. */
const releaseStatementOf =
  (executor: Pick<CoreDbExecutor, 'select'>): ReleaseStatement =>
  (statement) =>
    executor
      .select({
        asked_key: sql<unknown>`asked_key`,
        entry: sql<ReleasedFieldEntry | null>`entry`,
        release_id: sql<unknown>`release_id`,
        release_position: sql<unknown>`release_position`,
        scope: sql<unknown>`scope`,
      })
      .from(sql`(${statement}) as release_rows`)
      .pipe(Effect.mapError((cause) => readUnavailable(cause)));

/** Where a statement row belongs: its question, its release and the scope its question's walk admits. */
const ReleaseRowPlacementSchema = Schema.Struct({
  asked_key: Schema.String,
  release_id: Schema.String,
  release_position: Schema.Int,
  scope: Schema.Array(Schema.String),
});
const placementOf = Schema.decodeUnknownOption(ReleaseRowPlacementSchema);

/** One statement row with its placement read. */
interface QuestionRow {
  readonly entry: ReleasedFieldEntry | null;
  readonly key: string;
  readonly position: number;
  readonly release: string;
  readonly scope: ReadonlySet<string>;
}

const questionRowOf = (row: ReleaseStatementRow): QuestionRow | undefined =>
  placementOf(row).pipe(
    Option.map((placed) => ({
      entry: row.entry,
      key: placed.asked_key,
      position: placed.release_position,
      release: placed.release_id,
      scope: new Set(placed.scope),
    })),
    Option.getOrUndefined,
  );

/** Whether an entry may answer a question: it lies inside the scope the question's walk admits. */
type Admits = (row: QuestionRow) => boolean;

/**
 * The lineage walk starts at the asked parent, and an entry answers it only under a parent name the walk
 * reached for that release: the historical groups of a parent are its own and its former names' only.
 */
const withinLineage: Admits = ({ entry, key, scope }) =>
  scope.has(key) && (entry === null || (entry.parentKey !== undefined && scope.has(entry.parentKey)));

/** The prefix walk starts at the asked seeds, and an entry answers it only under a prefix the walk reached. */
const withinResource =
  (seeds: ReadonlyMap<string, readonly string[]>): Admits =>
  ({ entry, key, scope }) => {
    const seeded = seeds.get(key);
    return (
      seeded !== undefined &&
      seeded.every((seed) => scope.has(seed)) &&
      (entry === null ||
        [...scope].some((prefix) => entry.key.startsWith(prefix) || (entry.parentKey?.startsWith(prefix) ?? false)))
    );
  };

const compareText = (left: string, right: string): number => Number(left > right) - Number(left < right);

/** `governByRelease`'s order: newest release first, a release's entries by key in code point order. */
const newestFirst = (left: QuestionRow, right: QuestionRow): number =>
  right.position - left.position || compareText(left.entry?.key ?? '', right.entry?.key ?? '');

/** One question's rows as they arrive, with what each release of it returned: entry keys, or null when empty. */
interface Question {
  readonly held: Map<string, ReadonlySet<string> | null>;
  readonly rows: QuestionRow[];
}

/**
 * Each asked question's rows in `newestFirst` order, or none where the rows cannot be matched one to one
 * with the questions: a row of a question nobody asked, a malformed row, an entry outside the scope its
 * question's walk admits, a release at two positions, an entry or an empty release returned twice, or a
 * question missing a release another holds. A row is attributed by the question it names, never by its
 * order or position among the rows.
 */
const rowsByQuestion = (
  rows: readonly ReleaseStatementRow[],
  asked: ReadonlySet<string>,
  admits: Admits,
): ReadonlyMap<string, readonly ReleasedEntryRow[]> | undefined => {
  const positionOf = new Map<string, number>();
  const releaseAt = new Map<number, string>();
  const questions = new Map<string, Question>([...asked].map((key) => [key, { held: new Map(), rows: [] }]));
  for (const statementRow of rows) {
    const row = questionRowOf(statementRow);
    const question = row === undefined ? undefined : questions.get(row.key);
    if (
      row === undefined ||
      question === undefined ||
      !admits(row) ||
      (positionOf.get(row.release) ?? row.position) !== row.position ||
      (releaseAt.get(row.position) ?? row.release) !== row.release
    ) {
      return undefined;
    }
    const keys = question.held.get(row.release);
    const { entry } = row;
    if (entry === null ? keys !== undefined : keys === null || keys?.has(entry.key) === true) {
      return undefined;
    }
    positionOf.set(row.release, row.position);
    releaseAt.set(row.position, row.release);
    question.held.set(row.release, entry === null ? null : new Set([...(keys ?? []), entry.key]));
    question.rows.push(row);
  }
  // Every question holds every release: a release that names nothing of it still returns its one empty row.
  const complete = [...questions.values()].every(({ held }) => held.size === positionOf.size);
  return complete
    ? new Map(
        [...questions].map(([key, question]) => [
          key,
          question.rows.toSorted(newestFirst).map(({ entry, release }) => ({ entry, snapshot: release })),
        ]),
      )
    : undefined;
};

const unmatchedRows = () => readUnavailable('The release rows do not match the questions they answer');

/**
 * `governed` and `otherReadGates` for a page of units in two statements instead of two per unit. Each
 * statement is asked one question per distinct key, the parent key `governed` reads and the seed prefixes
 * `otherReadGates` walks from, and every row names its question: a unit is answered from its own
 * questions' rows by the same pure functions, and rows that cannot be matched one to one refuse the whole
 * read. The other reads are asked only for parents whose history can be interpreted, since `governed`
 * refused such a unit before its other reads were read.
 */
export const releasedGatesOf = Effect.fn('ReleasedSearchPaths.gatesOf')(function* releasedGatesOf(
  statement: ReleaseStatement,
  units: readonly ReleasedSearchUnit[],
) {
  const parentKeys = new Set(units.map(({ unit }) => unit.parentKey));
  const own =
    parentKeys.size === 0
      ? new Map<string, readonly ReleasedEntryRow[]>()
      : rowsByQuestion(yield* statement(ownReleaseRows([...parentKeys])), parentKeys, withinLineage);
  if (own === undefined) {
    return yield* unmatchedRows();
  }
  const governedOf = ({ groups, unit }: ReleasedSearchUnit) => {
    const rows = own.get(unit.parentKey);
    return rows === undefined ? undefined : governedFromReleases(unit.parentKey, groups, rows);
  };
  const seeds = new Map(
    yield* Effect.forEach(
      units.filter((asked) => governedOf(asked)?.kind === 'governed'),
      ({ unit }) => releaseSeedKey(unit).pipe(Effect.map((seedKey) => [seedKey, runningPrefixes(unit)] as const)),
      { concurrency: 1 },
    ),
  );
  const other =
    seeds.size === 0
      ? new Map<string, readonly ReleasedEntryRow[]>()
      : rowsByQuestion(
          yield* statement(otherReleaseRows([...seeds.keys()])),
          new Set(seeds.keys()),
          withinResource(seeds),
        );
  if (other === undefined) {
    return yield* unmatchedRows();
  }
  const gatesOf: ReleasedSearchGates = (asked) => {
    const governed = governedOf(asked);
    if (governed === undefined) {
      return Effect.fail(unmatchedRows());
    }
    if (governed.kind === 'unknown') {
      return Effect.fail(unknownReleasedFieldPaths());
    }
    return releaseSeedKey(asked.unit).pipe(
      Effect.flatMap((seedKey) => {
        const others = other.get(seedKey);
        return others === undefined
          ? Effect.fail(unmatchedRows())
          : Effect.succeed({ governed: governed.groups, otherReads: otherReadGates(asked.unit, releasesOf(others)) });
      }),
    );
  };
  return gatesOf;
});

/** The field path reads and the other-read gates over one Core database, as the seam a test may replace. */
export const makeReleasedSearchPaths = (database: {
  readonly executor: Pick<CoreDbExecutor, 'select'>;
}): ReleasedSearchPathsService =>
  ReleasedSearchPaths.of({
    gatesOf: (units, transaction) => releasedGatesOf(releaseStatementOf(transaction ?? database.executor), units),
    governed: (parentKey, groups, transaction) => governByRelease(transaction ?? database.executor, parentKey, groups),
    otherReadGates: (unit, transaction) => readOtherReadGates(transaction ?? database.executor, unit),
  });
