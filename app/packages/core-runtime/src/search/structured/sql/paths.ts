import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import { searchStructuredEntries, searchStructuredMembers } from '../../../db/schema.ts';
import type { CoreSearchStructuredMetricMembers } from '../contracts.ts';
import { STRUCTURED_KEY_SEPARATOR, structuredScopePrefix } from '../model.ts';
import type { CompiledStructuredQuery, LeafFormula, ResolvedBound, ResolvedFilter } from '../model.ts';
import {
  STRUCTURED_NO_KEY_ID,
  structuredIntegerArray,
  structuredScopePredicate,
  structuredSqlAll,
  structuredSqlAny,
  structuredSqlInteger,
  structuredSqlList,
  structuredSqlName,
  structuredTsQueryParam,
} from './candidates.ts';
import type { StructuredSqlPlan } from './candidates.ts';

/*
 * Document leaves, member paths, per-entry aggregation and the result relation.
 *
 * Relations, in statement order:
 * - `doc`: one row per candidate entry with one boolean per leaf (`l<i>`): the leaf holds on the
 *   document text. The short vector is tried first, the scope-prefixed full vector only on a miss.
 * - `paths`: one row per member of a candidate entry (every member, live or not, because a metric
 *   over all members reads them all) with the best lexical level, the probed code states, the
 *   filter failure mask (`fails`, bit = index of the filter) and `live`.
 * - `agg`: one row per candidate entry: what its matched paths (`live and fails = 0`) give.
 * - `result`: the entries that are hits.
 */

const TERMS = 'terms';
const TERM = 'term';
const RANGE = 'range';
const METRIC_RANGE = 'metric-range';
const METRIC = 'metric';
const RELEVANCE = 'relevance';
const ALL_MEMBERS: CoreSearchStructuredMetricMembers = 'all';
const BROAD = 'broad';
const PIN = 'pin';
const KIND_LEAF = 'leaf';
const KIND_AND = 'and';
const KIND_TRUE = 'true';
const ITEMS_KEY = 'items';
const DOC = 'd';
const MEMBER = 'm';
const PATH = 'p';
const SQL_TRUE = sql`true`;
const SQL_FALSE = sql`false`;
const SQL_SPACE = sql` `;

interface Bounds {
  readonly max?: ResolvedBound;
  readonly min?: ResolvedBound;
}
type MetricFilter = Extract<ResolvedFilter, { readonly kind: 'metric-range' }>;

/** One metric the statement computes per entry, as column `u<metricIndex>` of `agg`. */
export interface StructuredMetricUse {
  readonly members: CoreSearchStructuredMetricMembers;
  readonly metricIndex: number;
}

/** No text and no codes: every path is live and no hit has a tier. */
export const structuredIsBrowse = (compiled: CompiledStructuredQuery): boolean =>
  compiled.queryKey === null && compiled.codes === undefined;

/** The bit of a filter in the failure mask. */
export const structuredFilterBit = (filterIndex: number): number => 2 ** filterIndex;

/**
 * The metrics a request uses in a filter, a count or the order, once each, in that order. Every
 * use of one metric names the same member policy.
 */
export const structuredMetricUses = (compiled: CompiledStructuredQuery): readonly StructuredMetricUse[] => {
  const uses = [...compiled.filters, ...compiled.counts, compiled.order].flatMap((use): StructuredMetricUse[] =>
    use.kind === METRIC_RANGE || use.kind === METRIC ? [{ members: use.members, metricIndex: use.metricIndex }] : [],
  );
  const seen = new Set<number>();
  return uses.filter(({ metricIndex }) => {
    const first = !seen.has(metricIndex);
    seen.add(metricIndex);
    return first;
  });
};

/** `<alias>.u<metricIndex>`: the product metric of an `agg` row; SQL null = unknown. */
export const structuredMetricColumn = (alias: string, metricIndex: number): SQL =>
  sql.raw(`${alias}.u${Math.trunc(metricIndex)}`);

/** The metric-range filters with their filter index. */
export const structuredMetricFilters = (
  compiled: CompiledStructuredQuery,
): readonly { readonly filter: MetricFilter; readonly index: number }[] =>
  compiled.filters.flatMap((filter, index) => (filter.kind === METRIC_RANGE ? [{ filter, index }] : []));

/** `value` within the bounds; unknown (null) is never within. One condition per present bound. */
export const structuredBoundsSql = (value: SQL, bounds: Bounds): SQL => {
  const conditions: SQL[] = [];
  if (bounds.min !== undefined) {
    conditions.push(
      bounds.min.inclusive
        ? sql`${value} >= ${bounds.min.value}::numeric`
        : sql`${value} > ${bounds.min.value}::numeric`,
    );
  }
  if (bounds.max !== undefined) {
    conditions.push(
      bounds.max.inclusive
        ? sql`${value} <= ${bounds.max.value}::numeric`
        : sql`${value} < ${bounds.max.value}::numeric`,
    );
  }
  return structuredSqlAll([sql`${value} is not null`, ...conditions]);
};

/**
 * Whether an `agg` row satisfies the metric-range filters selected by `keep`: its product metric
 * is known and within the bounds.
 */
export const structuredMetricFiltersHold = (
  compiled: CompiledStructuredQuery,
  alias: string,
  keep: (filter: MetricFilter, index: number) => boolean,
): SQL =>
  structuredSqlAll(
    structuredMetricFilters(compiled).flatMap(({ filter, index }) =>
      keep(filter, index) ? [structuredBoundsSql(structuredMetricColumn(alias, filter.metricIndex), filter)] : [],
    ),
  );

/**
 * The membership rule on an `agg` row: a matched path exists and every metric-range filter other
 * than `ignoredFilter` holds.
 */
export const structuredMemberPredicate = (
  compiled: CompiledStructuredQuery,
  alias: string,
  ignoredFilter: number | null,
): SQL =>
  sql`${sql.raw(alias)}.matched_count > 0 and ${structuredMetricFiltersHold(compiled, alias, (_, index) => index !== ignoredFilter)}`;

const facetOfValueKey = (valueKey: string): string => valueKey.split(STRUCTURED_KEY_SEPARATOR)[0] ?? valueKey;

/** Value keys of the boost and bury term selectors of a relevance order, once each. */
export const structuredSelectorValueKeys = (compiled: CompiledStructuredQuery): readonly string[] => {
  const { order } = compiled;
  if (order.kind !== RELEVANCE) {
    return [];
  }
  return [
    ...new Set(
      order.adjustments.flatMap((adjustment) =>
        adjustment.kind !== PIN && adjustment.selector.kind === TERM ? [adjustment.selector.valueKey] : [],
      ),
    ),
  ];
};

/**
 * `<alias>.s<n>` of an `agg` row: a matched path carries the selector value. `false` for a value
 * the scope never allocated.
 */
export const structuredSelectorColumn = (plan: StructuredSqlPlan, alias: string, valueKey: string): SQL => {
  const index = structuredSelectorValueKeys(plan.compiled).indexOf(valueKey);
  return index === -1 || !plan.termKeyIds.has(valueKey) ? SQL_FALSE : sql.raw(`${alias}.s${index}`);
};

/**
 * The member-less fast path (performance only, same result). An entry without member text has
 * the same text level on every path. When nothing in the request can tell its members apart, it
 * is evaluated as one virtual path on its `doc` row with the product-level values, and its member
 * rows are not read. That holds when the request:
 * - asks for no matched members and probes no code under strict compatibility (both name members);
 * - has no numeric range filter or count (numeric values are stored on member rows only);
 * - uses no metric in a filter, a count or the order (a member may carry an own metric);
 * - names no term facet with a member-level value in a filter, a count or a rank selector.
 */
export const structuredFastPath = (plan: StructuredSqlPlan): boolean => {
  const { compiled, memberLevelFacets, window } = plan;
  const facets = [
    ...compiled.filters.flatMap((filter) => (filter.kind === TERMS ? [filter.facet] : [])),
    ...compiled.counts.flatMap((count) => (count.kind === TERMS ? [count.facet] : [])),
    ...structuredSelectorValueKeys(compiled).map(facetOfValueKey),
  ];
  return (
    window.include.matchedMembers === 0 &&
    (compiled.codes === undefined || compiled.codes.compatibility === BROAD) &&
    structuredMetricUses(compiled).length === 0 &&
    [...compiled.filters, ...compiled.counts].every(({ kind }) => kind === TERMS) &&
    facets.every((facet) => !memberLevelFacets.has(facet))
  );
};

const leafColumn = (alias: string, prefix: string, index: number): SQL => sql.raw(`${alias}.${prefix}${index}`);

/** Columns: `entry_id, resource_id, title_sort, title_key, has_member_text, product_value_ids, product_metrics, l<i>`. */
export const structuredDocSql = (plan: StructuredSqlPlan, candidates: boolean): SQL => {
  const { compiled, scope } = plan;
  const prefix = structuredScopePrefix(scope.scopeId);
  const leaves = compiled.leaves.map(
    (leaf, index) =>
      sql`(e.lex_short @@ ${structuredTsQueryParam(leaf)} or e.lex_full @@ ${structuredTsQueryParam(leaf, prefix)}) as ${structuredSqlName('l', index)}`,
  );
  const columns = structuredSqlList([
    sql`e.entry_id, e.resource_id, e.title_sort, e.title_key, e.has_member_text, e.product_value_ids, e.product_metrics`,
    ...leaves,
  ]);
  const restriction = candidates ? sql` and e.entry_id in (select c.entry_id from cand c)` : sql.empty();
  return sql`select ${columns} from ${searchStructuredEntries} e where ${structuredScopePredicate(scope, 'e')}${restriction}`;
};

const formulaSql = (formula: LeafFormula, bit: (index: number) => SQL): SQL => {
  if (formula.kind === KIND_LEAF) {
    return bit(formula.index);
  }
  if (!(ITEMS_KEY in formula)) {
    return formula.kind === KIND_TRUE ? SQL_TRUE : SQL_FALSE;
  }
  const items = formula.items.map((item) => formulaSql(item, bit));
  return formula.kind === KIND_AND ? structuredSqlAll(items) : structuredSqlAny(items);
};

/** Best lexical level of a path: the first level whose formula holds; null = no text match. */
const tierSql = (compiled: CompiledStructuredQuery, bit: (index: number) => SQL): SQL => {
  if (compiled.tierFormulas.length === 0) {
    return sql`null::integer`;
  }
  const cases = compiled.tierFormulas.map(
    ({ formula }, level) => sql`when ${formulaSql(formula, bit)} then ${structuredSqlInteger(level)}`,
  );
  return sql`case ${sql.join(cases, SQL_SPACE)} end`;
};

/** What one kind of path row reads its values from. */
interface PathSource {
  /** Row alias carrying `entry_id`. */
  readonly alias: string;
  readonly bit: (index: number) => SQL;
  /** Absent = the row has no numeric values. */
  readonly numbers?: { readonly ids: SQL; readonly values: SQL };
  /** Member ordinal a strict code must belong to; undefined = any probed code of the entry. */
  readonly ordinal?: SQL;
  readonly valueIds: SQL;
}

const codeSql = (plan: StructuredSqlPlan, source: PathSource, column: string): SQL => {
  const { codes } = plan.compiled;
  if (codes === undefined) {
    return SQL_FALSE;
  }
  const member =
    codes.compatibility === BROAD || source.ordinal === undefined
      ? sql.empty()
      : sql` and (c.member_ordinal is null or c.member_ordinal = ${source.ordinal})`;
  return sql`exists (select 1 from code c where c.entry_id = ${sql.raw(source.alias)}.entry_id and c.${sql.raw(column)}${member})`;
};

const rangeBoundsSql = (bounds: Bounds): SQL => {
  const conditions: SQL[] = [];
  if (bounds.min !== undefined) {
    conditions.push(
      bounds.min.inclusive
        ? sql` and x.v >= ${bounds.min.value}::numeric`
        : sql` and x.v > ${bounds.min.value}::numeric`,
    );
  }
  if (bounds.max !== undefined) {
    conditions.push(
      bounds.max.inclusive
        ? sql` and x.v <= ${bounds.max.value}::numeric`
        : sql` and x.v < ${bounds.max.value}::numeric`,
    );
  }
  return sql.join(conditions, sql.empty());
};

/** Whether the path fails one filter. A metric-range filter never fails a path. */
const filterFailsSql = (plan: StructuredSqlPlan, source: PathSource, filter: ResolvedFilter): SQL | undefined => {
  if (filter.kind === TERMS) {
    const ids = filter.valueKeys.flatMap((valueKey) => {
      const id = plan.termKeyIds.get(valueKey);
      return id === undefined ? [] : [id];
    });
    return sql`not (${source.valueIds} && ${structuredIntegerArray(ids)})`;
  }
  if (filter.kind !== RANGE) {
    return undefined;
  }
  if (source.numbers === undefined) {
    return SQL_TRUE;
  }
  const keyId = plan.numberKeyIds.get(filter.facetUnit) ?? STRUCTURED_NO_KEY_ID;
  return sql`not exists (select 1 from unnest(${source.numbers.ids}, ${source.numbers.values}) x(i, v) where x.i = ${keyId}::integer${rangeBoundsSql(filter)})`;
};

/** The failure mask: bit `2^j` is set when the path fails filter j. */
const failsSql = (plan: StructuredSqlPlan, source: PathSource): SQL => {
  const bits = plan.compiled.filters.flatMap((filter, index) => {
    const fails = filterFailsSql(plan, source, filter);
    return fails === undefined
      ? []
      : [sql`(case when ${fails} then ${structuredSqlInteger(structuredFilterBit(index))} else 0 end)`];
  });
  return bits.length === 0 ? sql`0` : sql.join(bits, sql` | `);
};

const evaluatedColumns = (plan: StructuredSqlPlan, source: PathSource): SQL =>
  sql`${tierSql(plan.compiled, source.bit)} as text_tier, ${codeSql(plan, source, 'cur')} as code_current, ${codeSql(plan, source, 'hist')} as code_historical, ${failsSql(plan, source)} as fails`;

const memberRowsSql = (plan: StructuredSqlPlan, fast: boolean): SQL => {
  const { compiled, scope } = plan;
  const source: PathSource = {
    alias: MEMBER,
    bit: (index) => leafColumn('b', 'b', index),
    numbers: { ids: sql`m.num_ids`, values: sql`m.num_values` },
    ordinal: sql`m.ordinal`,
    valueIds: sql`m.value_ids`,
  };
  const bits = compiled.leaves.map(
    (leaf, index) =>
      sql`(${leafColumn(DOC, 'l', index)} or coalesce(m.lexemes @@ ${structuredTsQueryParam(leaf)}, false)) as ${structuredSqlName('b', index)}`,
  );
  const lateral = bits.length === 0 ? sql.empty() : sql` cross join lateral (select ${structuredSqlList(bits)}) b`;
  const slow = fast ? sql` and d.has_member_text` : sql.empty();
  return sql`select m.entry_id, m.ordinal, m.member_key, m.value_ids, m.num_ids, m.num_values, m.metrics, ${evaluatedColumns(plan, source)} from ${searchStructuredMembers} m join doc d on d.entry_id = m.entry_id${lateral} where ${structuredScopePredicate(scope, MEMBER)}${slow}`;
};

/** The one virtual path of an entry on the fast path, read from its `doc` row. */
const virtualRowsSql = (plan: StructuredSqlPlan): SQL => {
  const source: PathSource = {
    alias: DOC,
    bit: (index) => leafColumn(DOC, 'l', index),
    valueIds: sql`d.product_value_ids`,
  };
  return sql`select d.entry_id, 0 as ordinal, null::text as member_key, d.product_value_ids as value_ids, '{}'::integer[] as num_ids, '{}'::numeric[] as num_values, d.product_metrics as metrics, ${evaluatedColumns(plan, source)} from doc d where not d.has_member_text`;
};

/**
 * Columns: `entry_id, ordinal, member_key, value_ids, num_ids, num_values, metrics, text_tier,
 * code_current, code_historical, fails, live`.
 */
export const structuredPathsSql = (plan: StructuredSqlPlan): SQL => {
  const fast = structuredFastPath(plan);
  const rows = fast ? sql`${memberRowsSql(plan, fast)} union all ${virtualRowsSql(plan)}` : memberRowsSql(plan, fast);
  const live = structuredIsBrowse(plan.compiled)
    ? SQL_TRUE
    : sql`(q.text_tier is not null or q.code_current or q.code_historical)`;
  return sql`select q.*, ${live} as live from (${rows}) q`;
};

/** A live path that fails no filter. */
export const STRUCTURED_MATCHED_PATH = sql`p.live and p.fails = 0`;

const metricElement = (alias: string, metricIndex: number): SQL =>
  sql.raw(`${alias}.metrics[${Math.trunc(metricIndex) + 1}]`);

/**
 * Minimum of one metric over the paths selected by `selection` (undefined = every path): known
 * only when every selected path has a value; an empty selection is unknown.
 */
export const structuredMetricMinimumSql = (alias: string, metricIndex: number, selection: SQL | undefined): SQL => {
  const element = metricElement(alias, metricIndex);
  const filter = selection === undefined ? sql.empty() : sql` filter (where ${selection})`;
  return sql`case when bool_and(${element} is not null)${filter} then min(${element})${filter} end`;
};

/**
 * Columns: `entry_id, matched_count, text_tier, current_code, historical_code, matched_members,
 * matched_ordinals, evidence_ordinal, u<metricIndex>, s<n>`. `evidence_ordinal` is the
 * lowest-ordinal matched path that reaches the best lexical level of the entry.
 */
export const structuredAggSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, termKeyIds } = plan;
  const metrics = structuredMetricUses(compiled).map(
    ({ members, metricIndex }) =>
      sql`${structuredMetricMinimumSql(PATH, metricIndex, members === ALL_MEMBERS ? undefined : STRUCTURED_MATCHED_PATH)} as ${structuredSqlName('u', metricIndex)}`,
  );
  const selectors = structuredSelectorValueKeys(compiled).flatMap((valueKey, index) => {
    const id = termKeyIds.get(valueKey);
    return id === undefined
      ? []
      : [
          sql`coalesce(bool_or(p.value_ids @> ${structuredIntegerArray([id])}) filter (where ${STRUCTURED_MATCHED_PATH}), false) as ${structuredSqlName('s', index)}`,
        ];
  });
  const columns = structuredSqlList([
    sql`p.entry_id`,
    sql`count(*) filter (where ${STRUCTURED_MATCHED_PATH}) as matched_count`,
    sql`min(p.text_tier) filter (where ${STRUCTURED_MATCHED_PATH}) as text_tier`,
    sql`coalesce(bool_or(p.code_current) filter (where ${STRUCTURED_MATCHED_PATH}), false) as current_code`,
    sql`coalesce(bool_or(p.code_historical) filter (where ${STRUCTURED_MATCHED_PATH}), false) as historical_code`,
    sql`array_agg(p.member_key order by p.ordinal) filter (where ${STRUCTURED_MATCHED_PATH} and p.member_key is not null) as matched_members`,
    sql`array_agg(p.ordinal order by p.ordinal) filter (where ${STRUCTURED_MATCHED_PATH}) as matched_ordinals`,
    sql`(array_agg(p.ordinal order by p.text_tier, p.ordinal) filter (where ${STRUCTURED_MATCHED_PATH} and p.text_tier is not null))[1] as evidence_ordinal`,
    ...metrics,
    ...selectors,
  ]);
  return sql`select ${columns} from paths p group by p.entry_id`;
};

/** The hits: `agg` rows that satisfy the membership rule. */
export const structuredResultSql = (plan: StructuredSqlPlan): SQL =>
  sql`select a.* from agg a where ${structuredMemberPredicate(plan.compiled, 'a', null)}`;
