import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import {
  searchStructuredMembers,
  searchStructuredStaffAliases,
  searchStructuredValueSegments,
  searchStructuredValueSummaries,
  STRUCTURED_SUMMARY_KINDS,
  STRUCTURED_SUMMARY_STATES,
} from '../../../db/schema.ts';
import { structuredFacetMarkerLexeme } from '../build.ts';
import type { CoreSearchStructuredMetricMembers } from '../contracts.ts';
import { STRUCTURED_KEY_SEPARATOR } from '../model.ts';
import type {
  CompiledStructuredQuery,
  LeafFormula,
  ResolvedBound,
  ResolvedFilter,
  TsQueryLexemeNode,
  TsQueryNode,
} from '../model.ts';
import {
  STRUCTURED_HIDDEN_TITLE_BIT,
  STRUCTURED_KEY_KIND_NUMBER,
  STRUCTURED_KEY_KIND_TERM,
  structuredCallerColumns,
  structuredFullTextTarget,
  structuredIntegerArray,
  structuredMarkerHoldsSql,
  structuredMemberTextTarget,
  structuredNumberSummaryKey,
  structuredPopulationSql,
  structuredSqlAll,
  structuredSqlAny,
  structuredSqlColumn,
  structuredSqlInteger,
  structuredSqlList,
  structuredSqlName,
  structuredScopePredicate,
  structuredTextArray,
  structuredTextProbes,
} from './candidates.ts';
import type { StructuredSqlPlan, StructuredSqlScope, StructuredTextProbes } from './candidates.ts';

/*
 * Entry-first evaluation: the visible entries, their entry-level decisions, the paths that need
 * member evaluation, per-entry aggregation and the result relation.
 *
 * Relations, in statement order:
 * - `doc`: one row per visible candidate entry: its order and caller columns, the summary state of
 *   every key the request names (`search_structured_value_summaries`: no row = the key is absent on
 *   every path, `uniform` = every path carries the same values, held as level-3 value segments, or
 *   the same metric, `varying` = paths differ), one boolean per leaf (`l<i>`, the leaf holds on the
 *   document text as the caller sees it), the probed codes it carries, the entry-level decision of
 *   every term filter and term rank selector (`t<j>`, `v<n>`) and of every range filter (`r<j>`):
 *   2 = every path passes, 1 = only some members can tell, 0 = no path passes; and `needs_members`.
 * - `paths`: an entry whose request-relevant parts are the same on all its paths is ONE virtual path
 *   evaluated from `doc` (its values are the common values of its summaries); every other entry has
 *   one row per member, evaluated coherently: text, strict code and filters on the same member
 *   path, so red on member A and size M on member B is no red/M hit. Each row has the best lexical
 *   level, the probed code states, the filter failure mask (`fails`, bit = index of the filter),
 *   the selector flags and `live`.
 * - `agg`: one row per entry: what its matched paths (`live and fails = 0`) give.
 * - `result`: the entries that are hits.
 *
 * Member sensitivity is decided per entry and per requested key, never scope-wide: an entry takes
 * member paths only when member text can change its lexical level, a probed member-level code
 * decides under strict compatibility, a term filter or selector of a varying facet is not decided by
 * the product values, a range filter of a varying number key is not passed by the product values,
 * or a terms count, range count or metric names a key the entry's summary marks varying. A
 * member-owned value on another entry, or a varying key the request does not name, changes nothing.
 * Nothing per member is read for any other entry, and no per-entry array of members is built here:
 * matched members and evidence are read for the rows of the page only
 * (`structuredPageDetailsStatement`).
 *
 * Values are never reassembled into logical arrays before the page limit. A predicate on the values
 * of one level is a keyed probe: the inline array of the row, or an EXISTS over the value segments
 * of exactly that entry, level, member, kind and key (the leading columns of their key).
 */

const TERMS = 'terms';
const TERM = 'term';
const RANGE = 'range';
const METRIC_RANGE = 'metric-range';
const METRIC = 'metric';
const RELEVANCE = 'relevance';
const ALL_MEMBERS: CoreSearchStructuredMetricMembers = 'all';
const STRICT = 'strict';
const PIN = 'pin';
const KIND_LEAF = 'leaf';
const KIND_AND = 'and';
const KIND_OR = 'or';
const KIND_LEXEME = 'lexeme';
const KIND_TRUE = 'true';
const ITEMS_KEY = 'items';
const DOC = 'd';
const DOC_ROW = 'r0';
const POPULATION = 'x';
const SQL_TRUE = sql`true`;
const SQL_FALSE = sql`false`;
const SQL_SPACE = sql` `;
const SQL_ZERO = sql`0`;
const SQL_NULL_NUMERIC = sql`null::numeric`;
const EMPTY_INTEGERS = sql`'{}'::integer[]`;
const EMPTY_NUMERICS = sql`'{}'::numeric[]`;
const NUMBER_VALUE = sql`n.v`;
const ENTRY_COLUMNS = sql`e.*`;
/** The leaf columns of `doc` (`l<i>`) and, on a staff corpus, of an entry's own text before its relations (`o<i>`). */
const LEAF = 'l';
const OWN_LEAF = 'o';
/** A leaf of a related entry (`z<i>`). */
const RELATED_LEAF = 'z';
const [SUMMARY_TERMS, SUMMARY_NUMBER, SUMMARY_METRIC] = STRUCTURED_SUMMARY_KINDS;
const [SUMMARY_UNIFORM] = STRUCTURED_SUMMARY_STATES;

/** `value_level` of `search_structured_value_segments`. */
const PRODUCT_VALUES = 1;
const MEMBER_VALUES = 2;
const UNIFORM_VALUES = 3;

interface Bounds {
  readonly max?: ResolvedBound;
  readonly min?: ResolvedBound;
}
type MetricFilter = Extract<ResolvedFilter, { readonly kind: 'metric-range' }>;
type TermsFilter = Extract<ResolvedFilter, { readonly kind: 'terms' }>;
type RangeFilter = Extract<ResolvedFilter, { readonly kind: 'range' }>;

/** One metric the statement computes per entry, as column `u<metricIndex>` of `agg`. */
export interface StructuredMetricUse {
  readonly members: CoreSearchStructuredMetricMembers;
  readonly metric: string;
  readonly metricIndex: number;
}

/** How a relation of paths is built: for a whole page read, or for the rows of a page only. */
export interface StructuredPathsMode {
  /**
   * Evaluate every entry on its member paths and carry the leaf bits of each path (`bits`): the
   * read of the page rows, where matched members and evidence are taken from the paths.
   */
  readonly details: boolean;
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
    use.kind === METRIC_RANGE || use.kind === METRIC
      ? [{ members: use.members, metric: use.metric, metricIndex: use.metricIndex }]
      : [],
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

/** The allocated ids of value keys; an unallocated value is carried by no row. */
const termIds = (plan: StructuredSqlPlan, valueKeys: readonly string[]): readonly number[] =>
  valueKeys.flatMap((valueKey) => {
    const id = plan.termKeyIds.get(valueKey);
    return id === undefined ? [] : [id];
  });

const terms = (
  compiled: CompiledStructuredQuery,
): readonly { readonly filter: TermsFilter; readonly index: number }[] =>
  compiled.filters.flatMap((filter, index) => (filter.kind === TERMS ? [{ filter, index }] : []));

const ranges = (
  compiled: CompiledStructuredQuery,
): readonly { readonly filter: RangeFilter; readonly index: number }[] =>
  compiled.filters.flatMap((filter, index) => (filter.kind === RANGE ? [{ filter, index }] : []));

/** Selector value keys the scope allocated, with their facet and index among `structuredSelectorValueKeys`. */
const selectors = (
  plan: StructuredSqlPlan,
): readonly { readonly facet: string; readonly id: number; readonly index: number }[] =>
  structuredSelectorValueKeys(plan.compiled).flatMap((valueKey, index) => {
    const id = plan.termKeyIds.get(valueKey);
    return id === undefined ? [] : [{ facet: facetOfValueKey(valueKey), id, index }];
  });

/* Summary keys -------------------------------------------------------------------------------- */

/**
 * The summary keys the request names, each once: the term facets of its term filters, terms
 * counts and term selectors (`qt<i>` of `doc`), the numeric (facet, unit) keys of its range
 * filters and counts (`qn<i>`), and the metrics it uses (`qm<metricIndex>`, with the common
 * metric `mv<metricIndex>` of a uniform summary).
 */
interface SummaryKeys {
  readonly facets: readonly string[];
  readonly metrics: readonly StructuredMetricUse[];
  /** `structuredFacetUnitKey` of each numeric key, the identity the request names it by in JavaScript. */
  readonly numbers: readonly string[];
  /** `structuredNumberSummaryKey` of each numeric key, parallel to `numbers`: what PostgreSQL stores. */
  readonly numberSummaries: readonly string[];
}

const summaryKeys = (plan: StructuredSqlPlan): SummaryKeys => {
  const { compiled } = plan;
  const named = [...compiled.filters, ...compiled.counts];
  const numbers = new Map(
    named.flatMap((use) =>
      use.kind === RANGE ? [[use.facetUnit, structuredNumberSummaryKey(use.facet, use.unit)] as const] : [],
    ),
  );
  return {
    facets: [
      ...new Set([
        ...named.flatMap((use) => (use.kind === TERMS ? [use.facet] : [])),
        ...selectors(plan).map(({ facet }) => facet),
      ]),
    ],
    metrics: structuredMetricUses(compiled),
    numbers: [...numbers.keys()],
    numberSummaries: [...numbers.values()],
  };
};

/** `<alias>.<prefix><index>` of a column the builders derive themselves. */
const indexedColumn = (alias: string, prefix: string, index: number): SQL =>
  structuredSqlColumn(alias, [prefix, Math.trunc(index)].join(''));

const facetState = (keys: SummaryKeys, alias: string, facet: string): SQL =>
  indexedColumn(alias, 'qt', keys.facets.indexOf(facet));

const numberState = (keys: SummaryKeys, alias: string, facetUnit: string): SQL =>
  indexedColumn(alias, 'qn', keys.numbers.indexOf(facetUnit));

const summaryOf = (kind: string, key: string): SQL =>
  sql`${searchStructuredValueSummaries} y where y.entry_id = e.entry_id and y.summary_kind = ${kind}::text and y.summary_key = ${key}::text`;

/** The summary state of a key on entry `e`: 2 uniform, 1 varying, 0 absent on every path. */
const summaryStateSql = (kind: string, key: string): SQL =>
  sql`coalesce((select case when y.state = ${SUMMARY_UNIFORM}::text then 2 else 1 end from ${summaryOf(kind, key)}), 0)`;

/** The alias of a metric summary row joined to the visible population row. */
const metricSummaryAlias = (metricIndex: number): string => `ms${Math.trunc(metricIndex)}`;

/** All summary state lookups of one kind: one keyed scan per entry when the request names several. */
const summaryStateJoin = (kind: string, prefix: 'qt' | 'qn', keys: readonly string[], alias: 'fs' | 'ns'): SQL => {
  if (keys.length <= 1) {
    return sql.empty();
  }
  const columns = keys.map(
    (key, index) =>
      sql`coalesce(max(case when y.summary_key = ${key}::text then case when y.state = ${SUMMARY_UNIFORM}::text then 2 else 1 end end), 0) as ${structuredSqlName(prefix, index)}`,
  );
  return sql` left join lateral (select ${structuredSqlList(columns)} from ${searchStructuredValueSummaries} y where y.entry_id = e.entry_id and y.summary_kind = ${kind}::text and y.summary_key = any(${structuredTextArray(keys)})) ${sql.raw(alias)} on true`;
};

/** The metric summaries of the visible population row: one lookup per metric for state and value. */
const metricSummaryJoins = (keys: SummaryKeys): SQL =>
  keys.metrics.length === 0
    ? sql.empty()
    : sql.join(
        keys.metrics.map(({ metric, metricIndex }) => {
          const alias = sql.raw(metricSummaryAlias(metricIndex));
          return sql` left join lateral (select ms.state, ms.metric_value from ${searchStructuredValueSummaries} ms where ms.entry_id = e.entry_id and ms.summary_kind = ${SUMMARY_METRIC}::text and ms.summary_key = ${metric}::text offset 0) ${alias} on true`;
        }),
        sql.empty(),
      );

/** The summary joins of the visible population row: one keyed lookup per named key kind. */
const summaryJoins = (keys: SummaryKeys): SQL =>
  sql`${summaryStateJoin(SUMMARY_TERMS, 'qt', keys.facets, 'fs')}${summaryStateJoin(SUMMARY_NUMBER, 'qn', keys.numberSummaries, 'ns')}${metricSummaryJoins(keys)}`;

/** The summary columns of the visible population row: `qt<i>`, `qn<i>`, `qm<n>`, `mv<n>`. */
const summaryColumns = (keys: SummaryKeys): readonly SQL[] => [
  ...keys.facets.map((facet, index) =>
    keys.facets.length > 1
      ? sql`${indexedColumn('fs', 'qt', index)} as ${structuredSqlName('qt', index)}`
      : sql`${summaryStateSql(SUMMARY_TERMS, facet)} as ${structuredSqlName('qt', index)}`,
  ),
  ...keys.numberSummaries.map((summaryKey, index) =>
    keys.numberSummaries.length > 1
      ? sql`${indexedColumn('ns', 'qn', index)} as ${structuredSqlName('qn', index)}`
      : sql`${summaryStateSql(SUMMARY_NUMBER, summaryKey)} as ${structuredSqlName('qn', index)}`,
  ),
  ...keys.metrics.flatMap(({ metricIndex }) => {
    const alias = sql.raw(metricSummaryAlias(metricIndex));
    const state = sql`case when ${alias}.state = ${SUMMARY_UNIFORM}::text then 2 when ${alias}.state is null then 0 else 1 end`;
    const value = sql`case when ${alias}.state = ${SUMMARY_UNIFORM}::text then ${alias}.metric_value end`;
    return [
      sql`${state} as ${structuredSqlName('qm', metricIndex)}`,
      sql`${value} as ${structuredSqlName('mv', metricIndex)}`,
    ];
  }),
];

/** The summary columns carried from the population row to `doc`. */
const carriedSummaryColumns = (keys: SummaryKeys): readonly SQL[] => [
  ...keys.facets.map((_, index) => indexedColumn(POPULATION, 'qt', index)),
  ...keys.numbers.map((_, index) => indexedColumn(POPULATION, 'qn', index)),
  ...keys.metrics.map(({ metricIndex }) => indexedColumn(POPULATION, 'qm', metricIndex)),
];

/**
 * The metrics of the virtual path, positional by `profile.metrics` up to the last used one: the
 * common metric of each used metric's uniform summary, unknown where it has none.
 */
const virtualMetricsSql = (keys: SummaryKeys): SQL => {
  const used = new Set(keys.metrics.map(({ metricIndex }) => metricIndex));
  const width = Math.max(-1, ...used) + 1;
  if (width === 0) {
    return EMPTY_NUMERICS;
  }
  const elements = Array.from({ length: width }, (_, metricIndex) =>
    used.has(metricIndex) ? indexedColumn(POPULATION, 'mv', metricIndex) : SQL_NULL_NUMERIC,
  );
  return sql`array[${structuredSqlList(elements)}]::numeric[]`;
};

/* Leaves and lexical levels ------------------------------------------------------------------ */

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
export const structuredTierSql = (compiled: CompiledStructuredQuery, bit: (index: number) => SQL): SQL => {
  if (compiled.tierFormulas.length === 0) {
    return sql`null::integer`;
  }
  const cases = compiled.tierFormulas.map(
    ({ formula }, level) => sql`when ${formulaSql(formula, bit)} then ${structuredSqlInteger(level)}`,
  );
  return sql`case ${sql.join(cases, SQL_SPACE)} end`;
};

const docBit = (index: number): SQL => indexedColumn(DOC, 'l', index);

/** A summary state or an entry-level decision of 1: only member paths can tell. */
const varying = (state: SQL): SQL => sql`${state} = 1`;

/**
 * Whether the entry needs member paths for this request (see the module comment), as an expression
 * over a row `alias` with the `doc` columns.
 */
const needsMembersSql = (plan: StructuredSqlPlan, keys: SummaryKeys, alias: string): SQL => {
  const { compiled } = plan;
  const [first] = compiled.tierFormulas;
  const bit = (index: number): SQL => indexedColumn(alias, 'l', index);
  const reasons: SQL[] = [
    ...(first === undefined
      ? []
      : [sql`(${structuredSqlColumn(alias, 'has_member_text')} and not ${formulaSql(first.formula, bit)})`]),
    ...(compiled.codes?.compatibility === STRICT ? [structuredSqlColumn(alias, 'mc')] : []),
    ...terms(compiled).map(({ index }) => varying(indexedColumn(alias, 't', index))),
    ...ranges(compiled).map(({ index }) => varying(indexedColumn(alias, 'r', index))),
    ...selectors(plan).map(({ index }) => varying(indexedColumn(alias, 'v', index))),
    ...compiled.counts.flatMap((count) => {
      if (count.kind === TERMS) {
        return [varying(facetState(keys, alias, count.facet))];
      }
      return count.kind === RANGE ? [varying(numberState(keys, alias, count.facetUnit))] : [];
    }),
    ...keys.metrics.map(({ metricIndex }) => varying(indexedColumn(alias, 'qm', metricIndex))),
  ];
  return structuredSqlAny(reasons);
};

/* Value segments ------------------------------------------------------------------------------ */

/**
 * The stored values of one level of an entry or a member: inline arrays (empty where the level is
 * segmented), or its keyed value segments. Level 3 is the common values of the entry's uniform
 * summaries, always segmented and keyed by the summary key.
 */
export interface StructuredValueSource {
  /** The `entry_id` of the entry. */
  readonly entry: SQL;
  readonly level: number;
  /** The member ordinal of a member level; 0 for the entry levels. */
  readonly member: SQL;
  readonly numIds: SQL;
  readonly numValues: SQL;
  readonly segmented: SQL;
  readonly termIds: SQL;
}

/** The product values of an entry row `alias` with the stored entry columns. */
const productValues = (alias: string): StructuredValueSource => ({
  entry: structuredSqlColumn(alias, 'entry_id'),
  level: PRODUCT_VALUES,
  member: SQL_ZERO,
  numIds: structuredSqlColumn(alias, 'product_num_ids'),
  numValues: structuredSqlColumn(alias, 'product_num_values'),
  segmented: structuredSqlColumn(alias, 'values_segmented'),
  termIds: structuredSqlColumn(alias, 'product_value_ids'),
});

/** The common values of the uniform summaries of the entry of row `alias`. */
const uniformValues = (alias: string): StructuredValueSource => ({
  entry: structuredSqlColumn(alias, 'entry_id'),
  level: UNIFORM_VALUES,
  member: SQL_ZERO,
  numIds: EMPTY_INTEGERS,
  numValues: EMPTY_NUMERICS,
  segmented: SQL_TRUE,
  termIds: EMPTY_INTEGERS,
});

/** The own values of a member row `alias` of `search_structured_members`. */
const memberValues = (alias: string): StructuredValueSource => ({
  entry: structuredSqlColumn(alias, 'entry_id'),
  level: MEMBER_VALUES,
  member: structuredSqlColumn(alias, 'ordinal'),
  numIds: structuredSqlColumn(alias, 'num_ids'),
  numValues: structuredSqlColumn(alias, 'num_values'),
  segmented: structuredSqlColumn(alias, 'values_segmented'),
  termIds: structuredSqlColumn(alias, 'value_ids'),
});

/** The own values a row `alias` of `paths` carries (none on a virtual path). */
export const structuredPathValues = (alias: string): StructuredValueSource => ({
  entry: structuredSqlColumn(alias, 'entry_id'),
  level: MEMBER_VALUES,
  member: structuredSqlColumn(alias, 'ordinal'),
  numIds: structuredSqlColumn(alias, 'own_num_ids'),
  numValues: structuredSqlColumn(alias, 'own_num_values'),
  segmented: structuredSqlColumn(alias, 'own_segmented'),
  termIds: structuredSqlColumn(alias, 'own_ids'),
});

const MEMBER = memberValues('m');

/** The value segments relation `s`; its restriction is `segmentsWhere`. */
const SEGMENTS = sql`${searchStructuredValueSegments} s`;

/**
 * The restriction of the value segments `s` to one level, kind and key set of a source: the
 * leading columns of their key. Kept apart from the relation, so a lateral join of `s` comes
 * before the one `where` that combines this restriction with any further predicate.
 */
const segmentsWhere = (scope: StructuredSqlScope, source: StructuredValueSource, kind: number, keys: SQL): SQL =>
  sql`${source.segmented} and s.entry_id = ${source.entry} and s.value_level = ${structuredSqlInteger(source.level)} and s.member_ordinal = ${source.member} and s.value_kind = ${structuredSqlInteger(kind)} and s.facet_key ${keys} and ${structuredScopePredicate(scope, 's')}`;

const oneKey = (key: string): SQL => sql`= ${key}::text`;

/** Some term value of `ids` (all of one facet) on the level of `source`; a keyed probe. */
const termsHeldSql = (
  scope: StructuredSqlScope,
  source: StructuredValueSource,
  facet: string,
  ids: readonly number[],
): SQL => {
  if (ids.length === 0) {
    return SQL_FALSE;
  }
  const selected = structuredIntegerArray(ids);
  // Do not turn the keyed existence check into a hash of matching segments across all entries.
  const segmented = sql`exists (select 1 from ${SEGMENTS} where ${segmentsWhere(scope, source, STRUCTURED_KEY_KIND_TERM, oneKey(facet))} and s.key_ids && ${selected} offset 0)`;
  return source.level === UNIFORM_VALUES
    ? segmented
    : sql`(case when ${source.segmented} then ${segmented} else coalesce(${source.termIds} && ${selected}, false) end)`;
};

const rangeBoundsSql = (value: SQL, bounds: Bounds): SQL => {
  const conditions: SQL[] = [];
  if (bounds.min !== undefined) {
    conditions.push(
      bounds.min.inclusive
        ? sql` and ${value} >= ${bounds.min.value}::numeric`
        : sql` and ${value} > ${bounds.min.value}::numeric`,
    );
  }
  if (bounds.max !== undefined) {
    conditions.push(
      bounds.max.inclusive
        ? sql` and ${value} <= ${bounds.max.value}::numeric`
        : sql` and ${value} < ${bounds.max.value}::numeric`,
    );
  }
  return sql.join(conditions, sql.empty());
};

/**
 * A numeric (facet, unit) key: the facet keys the product and member segments, the stored summary
 * key (`structuredNumberSummaryKey`) keys its summary and its level-3 segments, and the dictionary
 * id pairs every numeric value with its key.
 */
export interface StructuredNumberKey {
  readonly facet: string;
  readonly keyId: number;
  readonly summaryKey: string;
}

/**
 * The values of one (facet, unit) on the level of `source`, as a relation of column `v`: the
 * matching items of the inline arrays, or of the segments of that key only.
 */
export const structuredNumberIncidencesSql = (
  scope: StructuredSqlScope,
  source: StructuredValueSource,
  key: StructuredNumberKey,
): SQL => {
  const id = sql`${key.keyId}::integer`;
  const segmentKey = oneKey(source.level === UNIFORM_VALUES ? key.summaryKey : key.facet);
  const segmented = sql`select n.v from ${SEGMENTS} cross join lateral unnest(s.key_ids, s.num_values) n(i, v) where ${segmentsWhere(scope, source, STRUCTURED_KEY_KIND_NUMBER, segmentKey)} and n.i = ${id}`;
  return source.level === UNIFORM_VALUES
    ? segmented
    : sql`select n.v from unnest(${source.numIds}, ${source.numValues}) n(i, v) where n.i = ${id} union all ${segmented}`;
};

/**
 * The term value ids of the facets `facets` on the level of `source`, as a relation of column
 * `key_id`: the inline array, or the segments of those facets only.
 */
export const structuredTermIncidencesSql = (
  scope: StructuredSqlScope,
  source: StructuredValueSource,
  facets: readonly string[],
): SQL => {
  const facetKeys = sql`= any(${structuredTextArray(facets)})`;
  const segmented = sql`select v.key_id from ${SEGMENTS} cross join lateral unnest(s.key_ids) v(key_id) where ${segmentsWhere(scope, source, STRUCTURED_KEY_KIND_TERM, facetKeys)}`;
  return source.level === UNIFORM_VALUES
    ? segmented
    : sql`select v.key_id from unnest(${source.termIds}) v(key_id) union all ${segmented}`;
};

/**
 * The values every path of a `doc` row `alias` carries for the counted term facets, as a relation
 * of column `key_id`: the product values of an entry on member paths (each path adds its own), the
 * common values of its uniform summaries on its virtual path.
 */
export const structuredEntryTermIncidencesSql = (
  scope: StructuredSqlScope,
  alias: string,
  facets: readonly string[],
): SQL => {
  const needs = structuredSqlColumn(alias, 'needs_members');
  return sql`select z.key_id from (${structuredTermIncidencesSql(scope, productValues(alias), facets)}) z where ${needs} union all select z.key_id from (${structuredTermIncidencesSql(scope, uniformValues(alias), facets)}) z where not ${needs}`;
};

/** The same for the values of one numeric key, as a relation of column `v`. */
export const structuredEntryNumberIncidencesSql = (
  scope: StructuredSqlScope,
  alias: string,
  key: StructuredNumberKey,
): SQL => {
  const needs = structuredSqlColumn(alias, 'needs_members');
  return sql`select z.v from (${structuredNumberIncidencesSql(scope, productValues(alias), key)}) z where ${needs} union all select z.v from (${structuredNumberIncidencesSql(scope, uniformValues(alias), key)}) z where not ${needs}`;
};

/* The doc relation ---------------------------------------------------------------------------- */

const lexemeNode = (text: string): TsQueryLexemeNode => ({ kind: KIND_LEXEME, prefix: false, text });

/** The numeric key of a range filter; undefined when the scope never allocated it. */
const numberKeyOf = (plan: StructuredSqlPlan, filter: RangeFilter): StructuredNumberKey | undefined => {
  const keyId = plan.numberKeyIds.get(filter.facetUnit);
  return keyId === undefined
    ? undefined
    : { facet: filter.facet, keyId, summaryKey: structuredNumberSummaryKey(filter.facet, filter.unit) };
};

/** Some value of the key of the filter within its bounds on the level of `source`. */
const numberHeldSql = (
  scope: StructuredSqlScope,
  source: StructuredValueSource,
  key: StructuredNumberKey,
  filter: RangeFilter,
): SQL =>
  sql`exists (select 1 from (${structuredNumberIncidencesSql(scope, source, key)}) n where true${rangeBoundsSql(NUMBER_VALUE, filter)})`;

/** The facet markers of value ids, as one query. */
const markersQuery = (ids: readonly number[]): TsQueryNode => ({
  items: ids.map((id) => lexemeNode(structuredFacetMarkerLexeme(id))),
  kind: KIND_OR,
});

/**
 * Entry-level decision of a term condition (any of `ids`) on a population row `x` with summary
 * state `state`: a uniform facet passes every path or none by its common values; a varying one
 * passes every path when a product value is selected (every path carries it), may pass some member
 * when the facet marker of the full vector says the product or some member carries a selected
 * value, else none; an absent facet passes no path.
 */
const termDecisionSql = (
  plan: StructuredSqlPlan,
  fullText: StructuredTextProbes,
  term: { readonly facet: string; readonly ids: readonly number[]; readonly state: SQL },
): SQL => {
  const { facet, ids, state } = term;
  if (ids.length === 0) {
    return SQL_ZERO;
  }
  const uniform = termsHeldSql(plan.scope, uniformValues(POPULATION), facet, ids);
  const product = termsHeldSql(plan.scope, productValues(POPULATION), facet, ids);
  const marker = structuredMarkerHoldsSql(fullText, markersQuery(ids));
  return sql`(case ${state} when 2 then (case when ${uniform} then 2 else 0 end) when 1 then (case when ${product} then 2 when ${marker} then 1 else 0 end) else 0 end)`;
};

/**
 * Entry-level decision of a range filter: a uniform key by its common values; a varying key passes
 * every path when a product value is within the bounds, else only members can tell; an absent key
 * passes no path.
 */
const rangeDecisionSql = (plan: StructuredSqlPlan, keys: SummaryKeys, filter: RangeFilter): SQL => {
  const key = numberKeyOf(plan, filter);
  if (key === undefined) {
    return SQL_ZERO;
  }
  const uniform = numberHeldSql(plan.scope, uniformValues(POPULATION), key, filter);
  const product = numberHeldSql(plan.scope, productValues(POPULATION), key, filter);
  return sql`(case ${numberState(keys, POPULATION, filter.facetUnit)} when 2 then (case when ${uniform} then 2 else 0 end) when 1 then (case when ${product} then 2 else 1 end) else 0 end)`;
};

/** Code columns of an entry from the `code` relation: product-level, any and member-level probes. */
const docCodesSql = (plan: StructuredSqlPlan): { readonly columns: SQL; readonly join: SQL } =>
  plan.compiled.codes === undefined
    ? {
        columns: sql`false as pc, false as ph, false as pp, false as ac, false as ah, false as ap, false as mc`,
        join: sql.empty(),
      }
    : {
        columns: sql`coalesce(k.pc, false) as pc, coalesce(k.ph, false) as ph, coalesce(k.pp, false) as pp, coalesce(k.ac, false) as ac, coalesce(k.ah, false) as ah, coalesce(k.ap, false) as ap, coalesce(k.mc, false) as mc`,
        join: sql` left join lateral (select bool_or(c.cur) filter (where c.member_ordinal is null) as pc, bool_or(c.hist) filter (where c.member_ordinal is null) as ph, bool_or(c.pre) filter (where c.member_ordinal is null) as pp, bool_or(c.cur) as ac, bool_or(c.hist) as ah, bool_or(c.pre) as ap, bool_or(c.member_ordinal is not null) as mc from code c where c.entry_id = ${structuredSqlColumn(POPULATION, 'entry_id')}) k on true`,
      };

/**
 * Leaf `l<i>` of every decided staff entry: its own leaf `o<i>`, or the leaf of an entry of the same visible
 * population its `related_refs` names (`coreSearchStaffRelatedRef`: the related unit key and record key). A related
 * entry counts only when the caller may see it, with what its own unit hides hidden, so an entry is never found
 * through text the caller could not find on the related entry itself; nothing of the related entry is returned.
 */
const relatedLeavesSql = (scope: StructuredSqlScope, count: number, decided: SQL): SQL => {
  const indexes = Array.from({ length: count }, (_, index) => index);
  const targetLeaves = indexes.map((index) => sql`t.${structuredSqlName(OWN_LEAF, index)}`);
  const held = indexes.map((index) => sql`b.${structuredSqlName(OWN_LEAF, index)}`);
  const targetColumns = (ref: SQL): SQL => structuredSqlList([sql`${ref} as ref`, ...targetLeaves]);
  const anyTargetLeaf = structuredSqlAny(targetLeaves);
  const occupied = sql`t.unit_key is not null and t.record_key is not null and ${anyTargetLeaf}`;
  // Each related entry is named by its own record key and by every alias key of that record. Build
  // the target leaf bits once per population entry for every referencing entry, then join the
  // references to them; no lateral pass over the whole population runs once per referencing row.
  const targetRef = sql`t.unit_key || chr(31) || t.record_key`;
  const aliasRef = sql`t.unit_key || chr(31) || a.alias_key`;
  const targets = sql`select ${targetColumns(targetRef)} from base t where ${occupied} union all select ${targetColumns(aliasRef)} from base t join ${searchStructuredStaffAliases} a on ${structuredScopePredicate(scope, 'a')} and a.unit_id = t.unit_id and a.record_key = t.record_key where ${occupied}`;
  const keys = sql`select b.entry_id, r.ref from base b cross join lateral unnest(b.related_refs) r(ref) where b.related_refs is not null and not ${structuredSqlAll(held)}`;
  const aggregates = indexes.map(
    (index) => sql`bool_or(t.${structuredSqlName(OWN_LEAF, index)}) as ${structuredSqlName(RELATED_LEAF, index)}`,
  );
  const related = sql`select r.entry_id, ${structuredSqlList(aggregates)} from related_keys r join related_targets t on t.ref = r.ref group by r.entry_id`;
  const leaves = held.map(
    (leaf, index) =>
      sql`(${leaf} or coalesce(z.${structuredSqlName(RELATED_LEAF, index)}, false)) as ${structuredSqlName(LEAF, index)}`,
  );
  return sql`with base as (${decided}), related_targets as (${targets}), related_keys as (${keys}), related as (${related}) select b.*, ${structuredSqlList(leaves)} from base b left join related z on z.entry_id = b.entry_id`;
};

/**
 * The `doc` relation over the visible population restricted by `restriction` (a condition on entry
 * `e`). Columns: `entry_id, resource_id, title_key, title_sort, hidden_title, member_count,
 * has_member_text, source_revision, hidden, unit_key, module_key, resource_type, values_segmented,
 * product_value_ids, product_num_ids, product_num_values, virtual_metrics, pc, ph, ac, ah, mc,
 * qt<i>, qn<i>, qm<n>, l<i>, t<j>, r<j>, v<n>, needs_members`. The title columns are empty where
 * the caller's grants hide the title; `pc`, `ph` are the probed current and historical
 * product-level codes and `pp` a product-level code a probe starts, `ac`, `ah`, `ap` the same of
 * any code, `mc` a probed or prefix-matched member-level code.
 *
 * With `text`, the row also carries the entry's stored full text vector, its text segmentation
 * flag and its role spans (`lex_full`, `segmented`, `role_spans`), which the details statement
 * reads from here instead of reading the page entry a second time. A page statement leaves them
 * out: it never reads the entry's text.
 */
export const structuredDocSql = (
  plan: StructuredSqlPlan,
  restriction: SQL,
  entryIds?: readonly string[],
  text = false,
): SQL => {
  const { compiled, scope } = plan;
  const keys = summaryKeys(plan);
  const population = structuredPopulationSql(plan, restriction, entryIds);
  const caller = structuredCallerColumns(plan, POPULATION);
  const hiddenTitle =
    plan.visibility === undefined
      ? SQL_FALSE
      : sql`(x.hidden & ${structuredSqlInteger(STRUCTURED_HIDDEN_TITLE_BIT)} <> 0)`;
  // A staff entry's leaves also hold when they hold on an admitted related entry of the same population.
  const related = plan.visibility !== undefined && compiled.leaves.length > 0;
  const ownLeaf = related ? OWN_LEAF : LEAF;
  const fullTarget = structuredFullTextTarget(scope, POPULATION, caller, 'tf');
  const fullText = structuredTextProbes(fullTarget);
  // A facet marker decides only a varying facet (state 1); a browse without text leaves reads no
  // full vector where every filter or selector facet is uniform or absent on the entry.
  const markerFacets = [
    ...new Set([
      ...terms(compiled).flatMap(({ filter }) => (termIds(plan, filter.valueKeys).length === 0 ? [] : [filter.facet])),
      ...selectors(plan).map(({ facet }) => facet),
    ]),
  ];
  const markerText =
    compiled.leaves.length === 0 && markerFacets.length > 0
      ? structuredTextProbes({
          ...fullTarget,
          rows: sql`select v.stored, v.segment from (${fullTarget.rows}) v where ${structuredSqlAny(
            markerFacets.map((facet) => varying(facetState(keys, POPULATION, facet))),
          )}`,
        })
      : fullText;
  const leaves = compiled.leaves.map(
    (leaf, index) => sql`${fullText.holds(leaf)} as ${structuredSqlName(ownLeaf, index)}`,
  );
  const decisions = [
    ...terms(compiled).map(
      ({ filter, index }) =>
        sql`${termDecisionSql(plan, markerText, { facet: filter.facet, ids: termIds(plan, filter.valueKeys), state: facetState(keys, POPULATION, filter.facet) })} as ${structuredSqlName('t', index)}`,
    ),
    ...ranges(compiled).map(
      ({ filter, index }) => sql`${rangeDecisionSql(plan, keys, filter)} as ${structuredSqlName('r', index)}`,
    ),
    ...selectors(plan).map(
      ({ facet, id, index }) =>
        sql`${termDecisionSql(plan, markerText, { facet, ids: [id], state: facetState(keys, POPULATION, facet) })} as ${structuredSqlName('v', index)}`,
    ),
  ];
  const codes = docCodesSql(plan);
  const columns = structuredSqlList([
    sql`x.entry_id, x.resource_id, (case when ${hiddenTitle} then '' else x.title_key end) as title_key, (case when ${hiddenTitle} then '' else x.title_sort end) as title_sort, ${hiddenTitle} as hidden_title`,
    sql`x.member_count, x.has_member_text, x.source_revision, x.hidden, x.unit_key, x.module_key, x.resource_type`,
    sql`x.values_segmented, x.product_value_ids, x.product_num_ids, x.product_num_values`,
    ...(text ? [sql`x.lex_full, x.segmented, x.role_spans`] : []),
    sql`${virtualMetricsSql(keys)} as virtual_metrics`,
    ...(related ? [sql`x.record_key, x.related_refs, x.unit_id`] : []),
    codes.columns,
    ...carriedSummaryColumns(keys),
    ...leaves,
    ...decisions,
  ]);
  const visibleColumns = structuredSqlList([ENTRY_COLUMNS, population.columns, ...summaryColumns(keys)]);
  const visible = sql`select ${visibleColumns} from ${population.from}${summaryJoins(keys)} where ${population.where}`;
  const decided = sql`select ${columns} from (${visible}) x${fullText.lateral()}${markerText === fullText ? sql.empty() : markerText.lateral()}${codes.join}`;
  const withLeaves = related ? relatedLeavesSql(scope, compiled.leaves.length, decided) : decided;
  return sql`select ${sql.raw(DOC_ROW)}.*, ${needsMembersSql(plan, keys, DOC_ROW)} as needs_members from (${withLeaves}) ${sql.raw(DOC_ROW)}`;
};

/* The paths relation -------------------------------------------------------------------------- */

const pathBit = (index: number): SQL => indexedColumn('b', 'b', index);

/** Per code state of the `code` relation: the `doc` columns of any code and of a product-level code. */
const CODE_STATES = {
  cur: { any: sql`d.ac`, product: sql`d.pc` },
  hist: { any: sql`d.ah`, product: sql`d.ph` },
  pre: { any: sql`d.ap`, product: sql`d.pp` },
} as const;
type CodeState = keyof typeof CODE_STATES;

/** The code state of a path: product-level probes and, under strict compatibility, the member's own. */
const memberCodeSql = (plan: StructuredSqlPlan, state: CodeState): SQL => {
  const { codes } = plan.compiled;
  if (codes === undefined || (state === 'pre' && codes.prefixes.length === 0)) {
    return SQL_FALSE;
  }
  if (codes.compatibility !== STRICT) {
    return CODE_STATES[state].any;
  }
  return sql`exists (select 1 from code c where c.entry_id = m.entry_id and c.${sql.raw(state)} and (c.member_ordinal is null or c.member_ordinal = m.ordinal))`;
};

/** The code state of a virtual path: an entry with one is never under strict member-level codes. */
const virtualCodeSql = (plan: StructuredSqlPlan, state: CodeState): SQL => {
  const { codes } = plan.compiled;
  if (codes === undefined || (state === 'pre' && codes.prefixes.length === 0)) {
    return SQL_FALSE;
  }
  return codes.compatibility === STRICT ? CODE_STATES[state].product : CODE_STATES[state].any;
};

const failBit = (index: number, fails: SQL): SQL =>
  sql`(case when ${fails} then ${structuredSqlInteger(structuredFilterBit(index))} else 0 end)`;

const failsOf = (bits: readonly SQL[]): SQL => (bits.length === 0 ? SQL_ZERO : sql.join([...bits], sql` | `));

/** The failure mask of a virtual path: the entry-level decisions alone. */
const virtualFailsSql = (compiled: CompiledStructuredQuery): SQL =>
  failsOf(
    compiled.filters.flatMap((filter, index) =>
      filter.kind === TERMS || filter.kind === RANGE
        ? [failBit(index, sql`${indexedColumn(DOC, filter.kind === TERMS ? 't' : 'r', index)} = 0`)]
        : [],
    ),
  );

/** The failure mask of a member path: the entry-level decision, else the member's own values. */
const memberFailsSql = (plan: StructuredSqlPlan): SQL =>
  failsOf(
    plan.compiled.filters.flatMap((filter, index) => {
      if (filter.kind === TERMS) {
        const decision = indexedColumn(DOC, 't', index);
        const own = termsHeldSql(plan.scope, MEMBER, filter.facet, termIds(plan, filter.valueKeys));
        return [failBit(index, sql`not (${decision} = 2 or (${decision} = 1 and ${own}))`)];
      }
      if (filter.kind !== RANGE) {
        return [];
      }
      const decision = indexedColumn(DOC, 'r', index);
      const key = numberKeyOf(plan, filter);
      const own = key === undefined ? SQL_FALSE : numberHeldSql(plan.scope, MEMBER, key, filter);
      return [failBit(index, sql`not (${decision} = 2 or (${decision} = 1 and ${own}))`)];
    }),
  );

const virtualSelectorsSql = (plan: StructuredSqlPlan): readonly SQL[] =>
  selectors(plan).map(({ index }) => sql`${indexedColumn(DOC, 'v', index)} = 2 as ${structuredSqlName('s', index)}`);

const memberSelectorsSql = (plan: StructuredSqlPlan): readonly SQL[] =>
  selectors(plan).map(({ facet, id, index }) => {
    const decision = indexedColumn(DOC, 'v', index);
    return sql`(${decision} = 2 or (${decision} = 1 and ${termsHeldSql(plan.scope, MEMBER, facet, [id])})) as ${structuredSqlName('s', index)}`;
  });

/** The one virtual path of an entry that needs no member paths, read from its `doc` row. */
const virtualRowsSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled } = plan;
  const columns = structuredSqlList([
    sql`d.entry_id, null::integer as ordinal, null::text as member_key, false as own_segmented, ${EMPTY_INTEGERS} as own_ids, ${EMPTY_INTEGERS} as own_num_ids, ${EMPTY_NUMERICS} as own_num_values, d.virtual_metrics as metrics`,
    sql`${structuredTierSql(compiled, docBit)} as text_tier, ${virtualCodeSql(plan, 'cur')} as code_current, ${virtualCodeSql(plan, 'hist')} as code_historical, ${virtualCodeSql(plan, 'pre')} as code_prefix, ${virtualFailsSql(compiled)} as fails`,
    ...virtualSelectorsSql(plan),
  ]);
  return sql`select ${columns} from doc d where not d.needs_members`;
};

/** Member paths: every member of the entries that need them (all entries in details mode). */
const memberRowsSql = (plan: StructuredSqlPlan, mode: StructuredPathsMode): SQL => {
  const { compiled } = plan;
  const memberText = structuredTextProbes(structuredMemberTextTarget('m', structuredCallerColumns(plan, DOC), 'tm'));
  const bits = compiled.leaves.map(
    (leaf, index) => sql`(${docBit(index)} or ${memberText.holds(leaf)}) as ${structuredSqlName('b', index)}`,
  );
  const lateral = bits.length === 0 ? sql.empty() : sql` cross join lateral (select ${structuredSqlList(bits)}) b`;
  const bitArray =
    compiled.leaves.length === 0
      ? sql`'{}'::boolean[]`
      : sql`array[${structuredSqlList(compiled.leaves.map((_, index) => pathBit(index)))}]::boolean[]`;
  const columns = structuredSqlList([
    sql`m.entry_id, m.ordinal, m.member_key, m.values_segmented as own_segmented, m.value_ids as own_ids, m.num_ids as own_num_ids, m.num_values as own_num_values, m.metrics`,
    sql`${structuredTierSql(compiled, pathBit)} as text_tier, ${memberCodeSql(plan, 'cur')} as code_current, ${memberCodeSql(plan, 'hist')} as code_historical, ${memberCodeSql(plan, 'pre')} as code_prefix, ${memberFailsSql(plan)} as fails`,
    ...memberSelectorsSql(plan),
    ...(mode.details ? [sql`${bitArray} as bits`] : []),
  ]);
  const needed = mode.details ? SQL_TRUE : sql`d.needs_members`;
  // Keep the member lookup parameterized by an eligible entry, even when doc estimates are high.
  return sql`select ${columns} from doc d cross join lateral (select m.* from ${searchStructuredMembers} m where ${needed} and m.entry_id = d.entry_id and ${structuredScopePredicate(plan.scope, 'm')} offset 0) m${memberText.lateral()}${lateral}`;
};

/**
 * Columns: `entry_id, ordinal (null for a virtual path), member_key, own_segmented, own_ids,
 * own_num_ids, own_num_values, metrics, text_tier, code_current, code_historical, code_prefix, fails, s<n>,
 * live`
 * (and `bits` in details mode). The `own_*` columns are the member's stored own value columns
 * (`structuredPathValues`; none on a virtual path); the values of a member path are its entry's
 * product values and its own, those of a virtual path its entry's common summary values
 * (`structuredEntryTermIncidencesSql`, `structuredEntryNumberIncidencesSql`).
 */
export const structuredPathsSql = (plan: StructuredSqlPlan, mode: StructuredPathsMode): SQL => {
  const members = memberRowsSql(plan, mode);
  const rows = mode.details ? members : sql`${virtualRowsSql(plan)} union all ${members}`;
  const live = structuredIsBrowse(plan.compiled)
    ? SQL_TRUE
    : sql`(q.text_tier is not null or q.code_current or q.code_historical or q.code_prefix)`;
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
 * Columns: `entry_id, matched_count, text_tier, current_code, historical_code, u<metricIndex>,
 * s<n>`. No per-entry array is built.
 */
export const structuredAggSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled } = plan;
  if (
    compiled.codes === undefined &&
    compiled.tierFormulas.length === 0 &&
    selectors(plan).length === 0 &&
    structuredMetricUses(compiled).length === 0
  ) {
    // Rankless, codeless browse: every path has a null text tier and no code and no metric or
    // selector is used, so one filtered count replaces the three constant aggregates.
    return sql`select p.entry_id, count(*) filter (where ${STRUCTURED_MATCHED_PATH}) as matched_count, null::integer as text_tier, false as current_code, false as historical_code from paths p group by p.entry_id`;
  }
  const metrics = structuredMetricUses(compiled).map(
    ({ members, metricIndex }) =>
      sql`${structuredMetricMinimumSql('p', metricIndex, members === ALL_MEMBERS ? undefined : STRUCTURED_MATCHED_PATH)} as ${structuredSqlName('u', metricIndex)}`,
  );
  const selected = selectors(plan).map(
    ({ index }) =>
      sql`coalesce(bool_or(${indexedColumn('p', 's', index)}) filter (where ${STRUCTURED_MATCHED_PATH}), false) as ${structuredSqlName('s', index)}`,
  );
  const columns = structuredSqlList([
    sql`p.entry_id`,
    sql`count(*) filter (where ${STRUCTURED_MATCHED_PATH}) as matched_count`,
    sql`min(p.text_tier) filter (where ${STRUCTURED_MATCHED_PATH}) as text_tier`,
    sql`coalesce(bool_or(p.code_current) filter (where ${STRUCTURED_MATCHED_PATH}), false) as current_code`,
    sql`coalesce(bool_or(p.code_historical) filter (where ${STRUCTURED_MATCHED_PATH}), false) as historical_code`,
    ...metrics,
    ...selected,
  ]);
  return sql`select ${columns} from paths p group by p.entry_id`;
};

/** The hits: `agg` rows that satisfy the membership rule. */
export const structuredResultSql = (plan: StructuredSqlPlan): SQL =>
  sql`select a.* from agg a where ${structuredMemberPredicate(plan.compiled, 'a', null)}`;
