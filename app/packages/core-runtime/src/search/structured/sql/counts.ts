import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import { searchStructuredKeys } from '../../../db/schema.ts';
import type { CoreSearchStructuredMetricMembers } from '../contracts.ts';
import type { CompiledStructuredQuery, ResolvedCountRequest, ResolvedFilter } from '../model.ts';
import {
  STRUCTURED_KEY_KIND_TERM,
  STRUCTURED_NO_KEY_ID,
  structuredNumericArray,
  structuredScopePredicate,
  structuredSqlAll,
  structuredSqlInteger,
  structuredSqlList,
  structuredSqlName,
  structuredTextArray,
} from './candidates.ts';
import type { StructuredSqlPlan } from './candidates.ts';
import {
  structuredBoundsSql,
  structuredFilterBit,
  structuredMemberPredicate,
  structuredMetricColumn,
  structuredMetricFilters,
  structuredMetricFiltersHold,
} from './paths.ts';

/*
 * Prospective counts, one pass over `paths` for all requested term facets together.
 *
 * One rule defines every count: replace the count's own filter by a hypothetical one and evaluate
 * the real membership rule again, metrics included.
 *
 * Terms: the count of value v is the number of entries that carry v on a live path passing every
 * filter but the count's own and are members under that hypothetical selection (the real
 * selection joined by those paths, each matching-scope metric recomputed), plus, under an own
 * filter, the members of the real result that do not carry v there.
 *
 * Relations: `req` (the dictionary keys of the counted facets), `tv` (per key and entry, the
 * metric folds of the carrying paths), `tc` (per key, the two entry counts).
 */

const TERMS = 'terms';
const RANGE = 'range';
const ALL_MEMBERS: CoreSearchStructuredMetricMembers = 'all';
const AGG = 'a';
const NULL_JSONB = sql`null::jsonb`;
const CARRIED_KEY_COLUMNS = sql`v.key_id, r.own_bit, p.entry_id`;
const SELECTED_COLUMNS = sql`p.entry_id, min(n.lo) as lo, max(n.hi) as hi`;
const BUCKET_COLUMNS = sql`b.bucket, p.entry_id`;
const NUMBER_VALUE = sql`x.v`;
const SELECTED_MINIMUM = sql`min(e.lo)`;
const SELECTED_MAXIMUM = sql`max(e.hi)`;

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

/** Per matching-scope metric filter n: `k<n>` every folded path is known, `m<n>` their minimum. */
const foldColumns = (compiled: CompiledStructuredQuery): readonly SQL[] =>
  matchingFilters(compiled).flatMap(({ metricIndex }, index) => {
    const element = sql.raw(`p.metrics[${Math.trunc(metricIndex) + 1}]`);
    return [
      sql`bool_and(${element} is not null) as ${structuredSqlName('k', index)}`,
      sql`min(${element}) as ${structuredSqlName('m', index)}`,
    ];
  });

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

/** Columns: `key_id, own_bit, entry_id, k<n>, m<n>`. */
const carriedValuesSql = (compiled: CompiledStructuredQuery): SQL =>
  sql`select ${structuredSqlList([CARRIED_KEY_COLUMNS, ...foldColumns(compiled)])} from paths p cross join lateral unnest(p.value_ids) v(key_id) join req r on r.key_id = v.key_id where p.live and (p.fails & ~r.own_bit) = 0 group by v.key_id, r.own_bit, p.entry_id`;

/**
 * The entry is a member once the value joins the selection of its facet. Under an own filter the
 * hypothetical selection is the real one joined by the carrying paths; otherwise the carrying
 * paths alone.
 */
const hypotheticalMember = (compiled: CompiledStructuredQuery): SQL => {
  const joined = matchingFilters(compiled).map((filter, index) => {
    const real = structuredMetricColumn(AGG, filter.metricIndex);
    const known = foldColumn('tv', 'k', index);
    const minimum = foldColumn('tv', 'm', index);
    const joinedMinimum = sql`least(${minimum}, ${real})`;
    return sql`(case when tv.own_bit <> 0 and a.matched_count > 0 then ${real} is not null and ${known} and ${structuredBoundsSql(joinedMinimum, filter)} else ${known} and ${structuredBoundsSql(minimum, filter)} end)`;
  });
  return structuredSqlAll([fixedMetricsHold(compiled), ...joined]);
};

/** Columns: `key_id, hyp, carried`. */
const termsTotalsSql = (compiled: CompiledStructuredQuery): SQL =>
  sql`select tv.key_id, count(*) filter (where ${hypotheticalMember(compiled)}) as hyp, count(*) filter (where tv.own_bit <> 0 and ${structuredMemberPredicate(compiled, AGG, null)}) as carried from tv join agg a on a.entry_id = tv.entry_id group by tv.key_id`;

/**
 * The relations the terms counts share, as `name, body` pairs in dependency order; empty when the
 * request counts no term facet.
 */
export const structuredTermsCountRelations = (
  plan: StructuredSqlPlan,
): readonly { readonly body: SQL; readonly name: string }[] =>
  termsCounts(plan.compiled).length === 0
    ? []
    : [
        { body: requestedKeysSql(plan), name: 'req' },
        { body: carriedValuesSql(plan.compiled), name: 'tv' },
        { body: termsTotalsSql(plan.compiled), name: 'tc' },
      ];

const termsCountValue = (request: TermsCount): SQL =>
  request.filterIndex === null
    ? sql`coalesce(tc.hyp, 0)`
    : sql`coalesce(tc.hyp, 0) + (select count(*) from result) - coalesce(tc.carried, 0)`;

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

const countObject = (min: SQL, max: SQL, buckets: SQL | undefined): SQL =>
  sql`jsonb_build_object('buckets', ${buckets ?? NULL_JSONB}, 'max', ${decimalText(max)}, 'min', ${decimalText(min)})`;

/**
 * Extremes: the own range filter is lifted and the values of the (facet, unit) are read from the
 * selected paths of every entry that stays a member. Buckets replace the own range filter by the
 * bucket, so the metrics are recomputed over the paths with a value in the bucket.
 */
const rangeCountSql = (plan: StructuredSqlPlan, request: RangeCount): SQL => {
  const { compiled } = plan;
  const keyId = plan.numberKeyIds.get(request.facetUnit) ?? STRUCTURED_NO_KEY_ID;
  const lifted = liftedPath(request.filterIndex);
  const holds = structuredSqlAll([fixedMetricsHold(compiled), foldsHold(compiled, 'e')]);
  const folds = foldColumns(compiled);
  const selected = sql`select ${structuredSqlList([SELECTED_COLUMNS, ...folds])} from paths p left join lateral (select min(x.v) as lo, max(x.v) as hi from unnest(p.num_ids, p.num_values) x(i, v) where x.i = ${keyId}::integer) n on true where ${lifted} group by p.entry_id`;
  const { buckets } = request;
  const counted =
    buckets === undefined
      ? undefined
      : sql`select e.bucket, count(*) as n from (select ${structuredSqlList([BUCKET_COLUMNS, ...folds])} from paths p cross join lateral (select distinct ${bucketIndex(NUMBER_VALUE, buckets)} as bucket from unnest(p.num_ids, p.num_values) x(i, v) where x.i = ${keyId}::integer) b where ${lifted} group by b.bucket, p.entry_id) e join agg a on a.entry_id = e.entry_id where ${holds} group by e.bucket`;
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
 * a terms count, `StructuredRangeCountRow` otherwise. They read `paths`, `agg`, `result` and the
 * relations of `structuredTermsCountRelations`.
 */
export const structuredCountExpressions = (plan: StructuredSqlPlan): readonly SQL[] =>
  plan.compiled.counts.map((request, index) => {
    if (request.kind === TERMS) {
      return termsCountSql(request, index);
    }
    return request.kind === RANGE ? rangeCountSql(plan, request) : metricCountSql(plan, request);
  });
