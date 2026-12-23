import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import { searchStructuredKeys } from '../../../db/schema.ts';
import type { CoreSearchStructuredMetricMembers } from '../contracts.ts';
import type { CompiledStructuredQuery, ResolvedCountRequest, ResolvedFilter } from '../model.ts';
import {
  STRUCTURED_KEY_KIND_TERM,
  STRUCTURED_NO_KEY_ID,
  structuredIntegerArray,
  structuredNumberSummaryKey,
  structuredNumericArray,
  structuredScopePredicate,
  structuredSqlAll,
  structuredSqlInteger,
  structuredSqlList,
  structuredSqlName,
  structuredTextArray,
} from './candidates.ts';
import type { StructuredSqlPlan, StructuredSqlScope } from './candidates.ts';
import {
  structuredBoundsSql,
  structuredFilterBit,
  structuredMemberPredicate,
  structuredMetricColumn,
  structuredMetricFilters,
  structuredMetricFiltersHold,
  structuredEntryNumberIncidencesSql,
  structuredEntryTermIncidencesSql,
  structuredNumberIncidencesSql,
  structuredPathValues,
  structuredTermIncidencesSql,
} from './paths.ts';
import type { StructuredNumberKey } from './paths.ts';

/*
 * Prospective counts over the complete visible population, one pass over `paths` for all requested
 * term facets together. The cursor never narrows them: they read `paths`, `agg` and `result`, which
 * the keyset seek does not touch.
 *
 * One rule defines every count: replace the count's own filter by a hypothetical one and evaluate
 * the real membership rule again, metrics included.
 *
 * Terms: the count of value v is the number of entries that carry v on a live path passing every
 * filter but the count's own and are members under that hypothetical selection (the real
 * selection joined by those paths, each matching-scope metric recomputed), plus, under an own
 * filter, the members of the real result that do not carry v there.
 *
 * A member path carries the product values of its entry and its own values; the virtual path of an
 * entry carries the common values of its uniform summaries. The entry part is carried on every
 * path, so it is joined once per entry to the folds of its lifted paths (`lf`), never copied onto
 * each member path; the own values are read per path. Values are read
 * as qualifying incidences: the inline array of a level, or the value segments of the counted
 * facets only, joined to the requested keys and grouped by distinct entry; no logical array of a
 * level is reassembled.
 *
 * Relations: `req` (the dictionary keys of the counted facets), `lf` (entry eligibility masks
 * or per-own-bit metric folds of lifted paths), `tv` (per key and entry, the metric folds of the
 * carrying paths), `tc` (per key, the two entry counts), `rv<g>` (per entry, the extremes of every
 * key and the folds of the lifted paths of unbucketed range counts that share an own filter bit),
 * and `size` (how many rows `result` has, read by the total and by every lifted terms count instead
 * of counting `result` once per reader).
 */

const TERMS = 'terms';
const RANGE = 'range';
const ALL_MEMBERS: CoreSearchStructuredMetricMembers = 'all';
const AGG = 'a';
const NULL_JSONB = sql`null::jsonb`;
const SELECTED_COLUMNS = sql`p.entry_id, min(n.lo) as lo, max(n.hi) as hi`;
const BUCKET_COLUMNS = sql`b.bucket, p.entry_id`;
const NUMBER_VALUE = sql`z.v`;
const SELECTED_MINIMUM = sql`min(e.lo)`;
const SELECTED_MAXIMUM = sql`max(e.hi)`;
const PATH_DOC = sql`join doc d on d.entry_id = p.entry_id`;
const ENTRY_COLUMN = sql`p.entry_id`;
const LIFTED_COLUMNS = sql`p.entry_id, b.own_bit`;
const CARRIED_COLUMNS = sql`x.key_id, x.own_bit, x.entry_id`;

type MetricFilter = Extract<ResolvedFilter, { readonly kind: 'metric-range' }>;
type TermsCount = Extract<ResolvedCountRequest, { readonly kind: 'terms' }>;
type RangeCount = Extract<ResolvedCountRequest, { readonly kind: 'range' }>;
type MetricCount = Extract<ResolvedCountRequest, { readonly kind: 'metric-range' }>;

/** Name of the result column of a count request. */
export type StructuredCountColumn = `c${number}`;

/** Result column of the count request at `index` of `compiled.counts`. */
export const structuredCountColumn = (index: number): StructuredCountColumn => `c${Math.trunc(index)}`;

/** `[value, count]` pairs of a terms count, in result order. */
export type StructuredTermsCountRow = readonly (readonly [value: string, count: number])[];
/**
 * A range or metric-range count. `min` and `max` are canonical decimal texts, null when no value
 * exists. `buckets` holds one count per bucket of the request, in boundary order (one more than
 * the boundaries); null when the request has no boundaries.
 */
export interface StructuredRangeCountRow {
  readonly buckets: readonly number[] | null;
  readonly max: string | null;
  readonly min: string | null;
}

/** The value of a count column: the terms row of a terms count, the range row otherwise. */
export type StructuredCountRow = StructuredRangeCountRow | StructuredTermsCountRow;

const ownBit = (filterIndex: number | null): number => (filterIndex === null ? 0 : structuredFilterBit(filterIndex));

/** A live path that passes every filter but the count's own. */
const liftedPath = (filterIndex: number | null): SQL =>
  filterIndex === null
    ? sql`p.live and p.fails = 0`
    : sql`p.live and (p.fails & ~${structuredSqlInteger(ownBit(filterIndex))}) = 0`;

/** The metric filters whose product metric a hypothetical selection recomputes. */
const matchingFilters = (compiled: CompiledStructuredQuery): readonly MetricFilter[] =>
  structuredMetricFilters(compiled).flatMap(({ filter }) => (filter.members === ALL_MEMBERS ? [] : [filter]));

/** The metric filters over all members hold: their metric does not depend on the selection. */
const fixedMetricsHold = (compiled: CompiledStructuredQuery): SQL =>
  structuredMetricFiltersHold(compiled, AGG, (filter) => filter.members === ALL_MEMBERS);

const foldColumn = (alias: string, prefix: string, index: number): SQL => sql.raw(`${alias}.${prefix}${index}`);

const metricOfPath = (metricIndex: number): SQL => sql.raw(`p.metrics[${Math.trunc(metricIndex) + 1}]`);

/** Per matching-scope metric filter n: `k<n>` every folded path is known, `m<n>` their minimum. */
const foldColumns = (compiled: CompiledStructuredQuery): readonly SQL[] =>
  matchingFilters(compiled).flatMap(({ metricIndex }, index) => {
    const element = metricOfPath(metricIndex);
    return [
      sql`bool_and(${element} is not null) as ${structuredSqlName('k', index)}`,
      sql`min(${element}) as ${structuredSqlName('m', index)}`,
    ];
  });

/** The folds of one path alone, with the names of `foldColumns`. */
const pathFoldColumns = (compiled: CompiledStructuredQuery): readonly SQL[] =>
  matchingFilters(compiled).flatMap(({ metricIndex }, index) => {
    const element = metricOfPath(metricIndex);
    return [
      sql`(${element} is not null) as ${structuredSqlName('k', index)}`,
      sql`${element} as ${structuredSqlName('m', index)}`,
    ];
  });

/** The folds of `alias` (with the names of `foldColumns`), carried over unchanged. */
const carriedFoldColumns = (compiled: CompiledStructuredQuery, alias: string): readonly SQL[] =>
  matchingFilters(compiled).flatMap((_, index) => [foldColumn(alias, 'k', index), foldColumn(alias, 'm', index)]);

/** The folds of several rows of one key and entry combined. */
const combinedFoldColumns = (compiled: CompiledStructuredQuery): readonly SQL[] =>
  matchingFilters(compiled).flatMap((_, index) => [
    sql`bool_and(${foldColumn('x', 'k', index)}) as ${structuredSqlName('k', index)}`,
    sql`min(${foldColumn('x', 'm', index)}) as ${structuredSqlName('m', index)}`,
  ]);

/** Every matching-scope metric filter holds on the folded paths of `alias` alone. */
const foldsHold = (compiled: CompiledStructuredQuery, alias: string): SQL =>
  structuredSqlAll(
    matchingFilters(compiled).map(
      (filter, index) =>
        sql`${foldColumn(alias, 'k', index)} and ${structuredBoundsSql(foldColumn(alias, 'm', index), filter)}`,
    ),
  );

const termsCounts = (
  compiled: CompiledStructuredQuery,
): readonly { readonly index: number; readonly request: TermsCount }[] =>
  compiled.counts.flatMap((request, index) => (request.kind === TERMS ? [{ index, request }] : []));

const valueOfKey = (request: TermsCount, valueKey: string): string => valueKey.slice(request.facet.length + 1);

/** Columns: `key_id, ci, own_bit, value_key`; `ci` is the index of the count request. */
const requestedKeysSql = (plan: StructuredSqlPlan): SQL => {
  const requests = termsCounts(plan.compiled).map(({ index, request }) => {
    const listed =
      request.valueKeys === undefined
        ? sql`null::text[]`
        : structuredTextArray(request.valueKeys.map((valueKey) => valueOfKey(request, valueKey)));
    return sql`(${request.facet}::text, ${structuredSqlInteger(index)}, ${structuredSqlInteger(ownBit(request.filterIndex))}, ${listed})`;
  });
  return sql`select k.key_id, f.ci, f.own_bit, k.value_key from (values ${structuredSqlList(requests)}) f(facet_key, ci, own_bit, listed) join ${searchStructuredKeys} k on ${structuredScopePredicate(plan.scope, 'k')} and k.kind = ${structuredSqlInteger(STRUCTURED_KEY_KIND_TERM)} and k.facet_key = f.facet_key and (f.listed is null or k.value_key = any(f.listed))`;
};

/**
 * Without metric filters only existence matters. A passing live path qualifies every own bit
 * (including zero); a single failure qualifies only its own bit. Discard all other paths before
 * OR-ing failures so a multi-failure path cannot contribute any of its bits independently.
 */
const liftedFoldsSql = (compiled: CompiledStructuredQuery, bits: readonly number[], entryMask: boolean): SQL => {
  if (entryMask) {
    const nonzero = structuredIntegerArray(bits.filter((bit) => bit !== 0));
    return sql`select p.entry_id, bool_or(p.fails = 0) as matched, bit_or(p.fails) as lifted from paths p where p.live and (p.fails = 0 or p.fails = any(${nonzero})) group by p.entry_id`;
  }
  return sql`select ${structuredSqlList([LIFTED_COLUMNS, ...foldColumns(compiled)])} from paths p cross join unnest(${structuredIntegerArray(bits)}) b(own_bit) where p.live and (p.fails & ~b.own_bit) = 0 group by p.entry_id, b.own_bit`;
};

/** Columns: `key_id, own_bit, entry_id, k<n>, m<n>`. */
const carriedValuesSql = ({ compiled, scope }: StructuredSqlPlan, entryMask: boolean): SQL => {
  const facets = [...new Set(termsCounts(compiled).map(({ request }) => request.facet))];
  const productIncidences = structuredEntryTermIncidencesSql(scope, 'd', facets);
  const ownIncidences = structuredTermIncidencesSql(scope, structuredPathValues('p'), facets);
  // Expand each lifted entry or live path before joining the request dictionary. Otherwise a
  // nested loop with the dictionary outermost can repeat a physical segment probe for each key.
  const productColumns = entryMask
    ? sql`v.key_id, l.matched, l.lifted, l.entry_id`
    : structuredSqlList([sql`v.key_id, l.own_bit, l.entry_id`, ...carriedFoldColumns(compiled, 'l')]);
  const ownColumns = structuredSqlList([sql`v.key_id, p.entry_id, p.fails`, ...pathFoldColumns(compiled)]);
  const matchedOwnColumns = structuredSqlList([
    sql`v.key_id, r.own_bit, v.entry_id`,
    ...carriedFoldColumns(compiled, 'v'),
  ]);
  const productValues = sql`select ${productColumns} from lf l join doc d on d.entry_id = l.entry_id cross join lateral (${productIncidences}) v`;
  const ownValues = sql`select ${ownColumns} from paths p cross join lateral (${ownIncidences}) v where p.live`;
  const product = entryMask
    ? sql`select v.key_id, r.own_bit, v.entry_id from product_values v join req r on r.key_id = v.key_id where v.matched or (v.lifted & r.own_bit) <> 0`
    : sql`select v.* from product_values v join req r on r.key_id = v.key_id and r.own_bit = v.own_bit`;
  const own = sql`select ${matchedOwnColumns} from own_values v join req r on r.key_id = v.key_id where (v.fails & ~r.own_bit) = 0`;
  return sql`with product_values as materialized (${productValues}), own_values as materialized (${ownValues}) select ${structuredSqlList([CARRIED_COLUMNS, ...combinedFoldColumns(compiled)])} from (${product} union all ${own}) x group by x.key_id, x.own_bit, x.entry_id`;
};

/**
 * The entry is a member once the value joins the selection of its facet. Under an own filter the
 * hypothetical selection is the real one joined by the carrying paths; otherwise the carrying
 * paths alone.
 */
const hypotheticalMember = (compiled: CompiledStructuredQuery): SQL => {
  const joined = matchingFilters(compiled).map((filter, index) => {
    const real = structuredMetricColumn(AGG, filter.metricIndex);
    const known = foldColumn(AGG, 'k', index);
    const minimum = foldColumn(AGG, 'm', index);
    const joinedMinimum = sql`least(${minimum}, ${real})`;
    return sql`(case when a.own_bit <> 0 and a.matched_count > 0 then ${real} is not null and ${known} and ${structuredBoundsSql(joinedMinimum, filter)} else ${known} and ${structuredBoundsSql(minimum, filter)} end)`;
  });
  return structuredSqlAll([fixedMetricsHold(compiled), ...joined]);
};

/**
 * Append the single real aggregate for each entry to its distinct carrying rows. Only that
 * row supplies matched_count and metric values, so partition maxima broadcast them unchanged
 * (including unknown metrics). Remove the seed after the window, never joining each incidence
 * back to a potentially underestimated materialized agg.
 */
const termsWithMembershipSql = (compiled: CompiledStructuredQuery): SQL => {
  const metrics = [...new Set(structuredMetricFilters(compiled).map(({ filter }) => filter.metricIndex))];
  const real = [sql`matched_count`, ...metrics.map((index) => structuredSqlName('u', index))];
  const carried = [sql`key_id`, sql`own_bit`, ...carriedFoldColumns(compiled, 'tv')];
  const values = structuredSqlList([sql`entry_id`, ...carried, ...real.map((column) => sql`null as ${column}`)]);
  const seeds = structuredSqlList([sql`entry_id`, ...carried.map(() => sql`null`), ...real]);
  const columns = structuredSqlList([...carried, ...real.map((column) => sql`max(${column}) over w as ${column}`)]);
  return sql`select ${columns} from (select ${values} from tv union all select ${seeds} from agg) tv window w as (partition by entry_id)`;
};

/** Columns: `key_id, hyp, carried`. */
const termsTotalsSql = (compiled: CompiledStructuredQuery): SQL => {
  if (
    structuredMetricFilters(compiled).length === 0 &&
    termsCounts(compiled).every(({ request }) => request.filterIndex === null)
  ) {
    return sql`select key_id, count(*) as hyp, 0::bigint as carried from tv group by key_id`;
  }
  return sql`select a.key_id, count(*) filter (where ${hypotheticalMember(compiled)}) as hyp, count(*) filter (where a.own_bit <> 0 and ${structuredMemberPredicate(compiled, AGG, null)}) as carried from (${termsWithMembershipSql(compiled)}) a where a.key_id is not null group by a.key_id`;
};

/**
 * The relations the terms counts share, as `name, body` pairs in dependency order; empty when the
 * request counts no term facet.
 */
export const structuredTermsCountRelations = (
  plan: StructuredSqlPlan,
): readonly { readonly body: SQL; readonly name: string }[] => {
  const counts = termsCounts(plan.compiled);
  if (counts.length === 0) {
    return [];
  }
  const bits = [...new Set(counts.map(({ request }) => ownBit(request.filterIndex)))];
  const entryMask = bits.length > 1 && structuredMetricFilters(plan.compiled).length === 0;
  return [
    { body: requestedKeysSql(plan), name: 'req' },
    { body: liftedFoldsSql(plan.compiled, bits, entryMask), name: 'lf' },
    { body: carriedValuesSql(plan, entryMask), name: 'tv' },
    { body: termsTotalsSql(plan.compiled), name: 'tc' },
  ];
};

const termsCountValue = (request: TermsCount): SQL =>
  request.filterIndex === null
    ? sql`coalesce(tc.hyp, 0)`
    : sql`coalesce(tc.hyp, 0) + (select n from size) - coalesce(tc.carried, 0)`;

/** The name of the relation holding how many rows `result` has, counted once per statement. */
export const STRUCTURED_RESULT_SIZE = 'size';

/**
 * The size of the `result` relation as one relation, `n`: the total and every terms count whose own
 * filter is lifted read it. Counting `result` per reader scanned the materialized population once
 * per count column; one relation is one scan, however many readers it has.
 */
export const structuredResultSizeSql = (): SQL => sql`select count(*)::integer as n from result`;

/** Whether the statement reads the size of `result`: a requested total or a lifted terms count. */
export const structuredReadsResultSize = (compiled: CompiledStructuredQuery, total: boolean): boolean =>
  total || termsCounts(compiled).some(({ request }) => request.filterIndex !== null);

/**
 * Listed values keep the request order and may count zero (a value the scope never allocated
 * counts what the real result keeps); unlisted values are the ones present on a lifted path, with
 * a positive count, by count descending then value ascending. `limit` caps both.
 */
const termsCountSql = (request: TermsCount, index: number): SQL => {
  const count = termsCountValue(request);
  const ci = structuredSqlInteger(index);
  if (request.valueKeys !== undefined) {
    const listed = structuredTextArray(request.valueKeys.map((valueKey) => valueOfKey(request, valueKey)));
    return sql`(select coalesce(jsonb_agg(jsonb_build_array(l.value_key, ${count}) order by l.ord), '[]'::jsonb) from unnest(${listed}) with ordinality l(value_key, ord) left join req r on r.ci = ${ci} and r.value_key = l.value_key left join tc on tc.key_id = r.key_id where l.ord <= ${request.limit}::integer)`;
  }
  return sql`(select coalesce(jsonb_agg(jsonb_build_array(x.value_key, x.n) order by x.n desc, x.value_key collate "C"), '[]'::jsonb) from (select r.value_key, ${count} as n from req r join tc on tc.key_id = r.key_id where r.ci = ${ci} and ${count} > 0 order by n desc, r.value_key collate "C" limit ${request.limit}::integer) x)`;
};

const decimalText = (value: SQL): SQL => sql`trim_scale(${value})::text`;

/** Bucket i covers [b(i-1), b(i)); the first is unbounded below and the last unbounded above. */
const bucketIndex = (value: SQL, boundaries: readonly string[]): SQL =>
  boundaries.length === 0 ? sql`0` : sql`width_bucket(${value}, ${structuredNumericArray(boundaries)})`;

/** One count per bucket, zero included, from a relation `bucket, n`. */
const bucketCounts = (counted: SQL, boundaries: readonly string[]): SQL =>
  sql`(select jsonb_agg(coalesce(c.n, 0) order by g.bucket) from generate_series(0, ${structuredSqlInteger(boundaries.length)}) g(bucket) left join (${counted}) c on c.bucket = g.bucket)`;

const countObject = (min: SQL, max: SQL, buckets?: SQL): SQL =>
  sql`jsonb_build_object('buckets', ${buckets ?? NULL_JSONB}, 'max', ${decimalText(max)}, 'min', ${decimalText(min)})`;

/** The values of one (facet, unit) a path `p` of entry `d` carries: its entry part and its own. Column `v`. */
const pathNumbersSql = (scope: StructuredSqlScope, key: StructuredNumberKey): SQL =>
  sql`${structuredEntryNumberIncidencesSql(scope, 'd', key)} union all ${structuredNumberIncidencesSql(scope, structuredPathValues('p'), key)}`;

const numberKeyOf = (plan: StructuredSqlPlan, request: RangeCount): StructuredNumberKey => ({
  facet: request.facet,
  keyId: plan.numberKeyIds.get(request.facetUnit) ?? STRUCTURED_NO_KEY_ID,
  summaryKey: structuredNumberSummaryKey(request.facet, request.unit),
});

/** An entry of a range count's lifted paths stays a member: its fixed metrics and its folds hold. */
const rangeHolds = (compiled: CompiledStructuredQuery): SQL =>
  structuredSqlAll([fixedMetricsHold(compiled), foldsHold(compiled, 'e')]);

/** The extremes of one key on one path, columns `lo, hi`: one row per path, null without a value. */
const pathExtremesSql = (scope: StructuredSqlScope, key: StructuredNumberKey): SQL =>
  sql`select min(z.v) as lo, max(z.v) as hi from (${pathNumbersSql(scope, key)}) z`;

/** Unbucketed range counts with the same own filter bit, and the distinct keys they read. */
interface RangeGroup {
  readonly counts: readonly { readonly index: number; readonly request: RangeCount }[];
  readonly filterIndex: number | null;
  /** One request per distinct facet unit, in request order; key column k reads `keys[k]`. */
  readonly keys: readonly RangeCount[];
}

/**
 * Range counts without buckets that share their own filter bit with another such count, one group
 * per bit in request order. The counts of a group lift the same filter, so they select the same
 * paths and the same folds; only the key they read differs. A count alone on its bit, and every
 * bucketed count, keeps its own pass.
 */
const rangeGroups = (compiled: CompiledStructuredQuery): readonly RangeGroup[] => {
  const byBit = new Map<number, { index: number; request: RangeCount }[]>();
  for (const [index, request] of compiled.counts.entries()) {
    if (request.kind === RANGE && request.buckets === undefined) {
      const bit = ownBit(request.filterIndex);
      byBit.set(bit, [...(byBit.get(bit) ?? []), { index, request }]);
    }
  }
  return [...byBit.values()].flatMap((counts) => {
    const [first] = counts;
    if (first === undefined || counts.length < 2) {
      return [];
    }
    const keys = new Map<string, RangeCount>();
    for (const { request } of counts) {
      if (!keys.has(request.facetUnit)) {
        keys.set(request.facetUnit, request);
      }
    }
    return [{ counts, filterIndex: first.request.filterIndex, keys: [...keys.values()] }];
  });
};

/** Name of the relation of the range group at `index` of `rangeGroups`. */
const rangeGroupName = (index: number): string => `rv${Math.trunc(index)}`;

/**
 * The lifted paths of one group, once: per entry the minimum `lo<k>` and maximum `hi<k>` of every
 * key k of the group and the folds. It is the per-count pass of `rangeCountSql` with one lateral per
 * distinct key instead of one pass per count; every path still yields one row, so the folds are
 * the same.
 */
const rangeGroupSql = (plan: StructuredSqlPlan, group: RangeGroup): SQL => {
  const extremes = group.keys.flatMap((_, column) => [
    sql`min(${structuredSqlName('n', column)}.lo) as ${structuredSqlName('lo', column)}`,
    sql`max(${structuredSqlName('n', column)}.hi) as ${structuredSqlName('hi', column)}`,
  ]);
  const laterals = sql.join(
    group.keys.map(
      (request, column) =>
        sql`left join lateral (${pathExtremesSql(plan.scope, numberKeyOf(plan, request))}) ${structuredSqlName('n', column)} on true`,
    ),
    sql` `,
  );
  const columns = structuredSqlList([ENTRY_COLUMN, ...extremes, ...foldColumns(plan.compiled)]);
  return sql`select ${columns} from paths p ${PATH_DOC} ${laterals} where ${liftedPath(group.filterIndex)} group by p.entry_id`;
};

/**
 * The relations the grouped range counts read, `rv<g>` per group in `rangeGroups` order; empty
 * when no two unbucketed range counts share an own filter bit.
 */
export const structuredRangeCountRelations = (
  plan: StructuredSqlPlan,
): readonly { readonly body: SQL; readonly name: string }[] =>
  rangeGroups(plan.compiled).map((group, index) => ({ body: rangeGroupSql(plan, group), name: rangeGroupName(index) }));

/** The relation and key column of every grouped range count, by count index. */
const groupedRangeCounts = (
  compiled: CompiledStructuredQuery,
): ReadonlyMap<number, { readonly column: number; readonly group: number }> =>
  new Map(
    rangeGroups(compiled).flatMap(({ counts, keys }, group) =>
      counts.map(({ index, request }) => [
        index,
        { column: keys.findIndex((key) => key.facetUnit === request.facetUnit), group },
      ]),
    ),
  );

/** The extremes of a grouped range count: its key's columns of its group's relation. */
const groupedRangeCountSql = (compiled: CompiledStructuredQuery, group: number, column: number): SQL => {
  const minimum = sql`min(e.${structuredSqlName('lo', column)})`;
  const maximum = sql`max(e.${structuredSqlName('hi', column)})`;
  return sql`(select ${countObject(minimum, maximum)} from ${sql.raw(rangeGroupName(group))} e join agg a on a.entry_id = e.entry_id where ${rangeHolds(compiled)})`;
};

/**
 * Extremes: the own range filter is lifted and the values of the (facet, unit) are read from the
 * selected paths of every entry that stays a member. Buckets replace the own range filter by the
 * bucket, so the metrics are recomputed over the paths with a value in the bucket.
 */
const rangeCountSql = (plan: StructuredSqlPlan, request: RangeCount): SQL => {
  const { compiled } = plan;
  const key = numberKeyOf(plan, request);
  const lifted = liftedPath(request.filterIndex);
  const holds = rangeHolds(compiled);
  const folds = foldColumns(compiled);
  const selected = sql`select ${structuredSqlList([SELECTED_COLUMNS, ...folds])} from paths p ${PATH_DOC} left join lateral (select min(z.v) as lo, max(z.v) as hi from (${pathNumbersSql(plan.scope, key)}) z) n on true where ${lifted} group by p.entry_id`;
  const { buckets } = request;
  const counted =
    buckets === undefined
      ? undefined
      : sql`select e.bucket, count(*) as n from (select ${structuredSqlList([BUCKET_COLUMNS, ...folds])} from paths p ${PATH_DOC} cross join lateral (select distinct ${bucketIndex(NUMBER_VALUE, buckets)} as bucket from (${pathNumbersSql(plan.scope, key)}) z) b where ${lifted} group by b.bucket, p.entry_id) e join agg a on a.entry_id = e.entry_id where ${holds} group by e.bucket`;
  const bucketed = counted === undefined || buckets === undefined ? undefined : bucketCounts(counted, buckets);
  return sql`(select ${countObject(SELECTED_MINIMUM, SELECTED_MAXIMUM, bucketed)} from (${selected}) e join agg a on a.entry_id = e.entry_id where ${holds})`;
};

/** The product metric of every entry that is a member once the metric's own filter is lifted. */
const metricCountSql = (plan: StructuredSqlPlan, request: MetricCount): SQL => {
  const metric = structuredMetricColumn(AGG, request.metricIndex);
  const members = sql`${structuredMemberPredicate(plan.compiled, AGG, request.filterIndex)} and ${metric} is not null`;
  const { buckets } = request;
  const counted =
    buckets === undefined
      ? undefined
      : sql`select ${bucketIndex(metric, buckets)} as bucket, count(*) as n from agg a where ${members} group by 1`;
  const bucketed = counted === undefined || buckets === undefined ? undefined : bucketCounts(counted, buckets);
  const minimum = sql`min(${metric})`;
  const maximum = sql`max(${metric})`;
  return sql`(select ${countObject(minimum, maximum, bucketed)} from agg a where ${members})`;
};

/**
 * One scalar jsonb expression per count request, in request order: `StructuredTermsCountRow` for
 * a terms count, `StructuredRangeCountRow` otherwise. They read `doc`, `paths`, `agg`, `result`
 * and the relations of `structuredTermsCountRelations` and `structuredRangeCountRelations`.
 */
export const structuredCountExpressions = (plan: StructuredSqlPlan): readonly SQL[] => {
  const grouped = groupedRangeCounts(plan.compiled);
  return plan.compiled.counts.map((request, index) => {
    if (request.kind === TERMS) {
      return termsCountSql(request, index);
    }
    if (request.kind !== RANGE) {
      return metricCountSql(plan, request);
    }
    const shared = grouped.get(index);
    return shared === undefined
      ? rangeCountSql(plan, request)
      : groupedRangeCountSql(plan.compiled, shared.group, shared.column);
  });
};
