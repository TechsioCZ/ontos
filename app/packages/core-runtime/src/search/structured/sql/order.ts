import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import {
  searchIndexEntries,
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredMembers,
} from '../../../db/schema.ts';
import { CORE_SEARCH_TIER_MECHANISMS } from '../contracts.ts';
import type { CoreSearchStructuredCursorKeyInput, CoreSearchTierMechanism } from '../contracts.ts';
import {
  STRUCTURED_MAX_ADJUSTMENT,
  STRUCTURED_TIER_SCORE_STEP,
  STRUCTURED_UNPINNED_ORDER,
  structuredScopePrefix,
} from '../model.ts';
import type { CompiledStructuredQuery, ResolvedFilter, ResolvedOrder, ResolvedRankAdjustment } from '../model.ts';
import {
  structuredCandidatesSql,
  structuredCodeProbesSql,
  structuredScopeParam,
  structuredScopePredicate,
  structuredSqlInteger,
  structuredSqlList,
  structuredSqlName,
  structuredTenantParam,
  structuredTextArray,
  structuredTsQueryParam,
} from './candidates.ts';
import type { StructuredSqlPlan } from './candidates.ts';
import type { StructuredCountColumn, StructuredCountRow } from './counts.ts';
import { structuredCountColumn, structuredCountExpressions, structuredTermsCountRelations } from './counts.ts';
import {
  structuredAggSql,
  structuredDocSql,
  structuredIsBrowse,
  structuredMetricColumn,
  structuredPathsSql,
  structuredResultSql,
  structuredSelectorColumn,
} from './paths.ts';

/*
 * Ordering, keyset predicates and the page statement.
 *
 * `ranked` holds one row per hit with its keyset key: `k1`, `k2` integers; `k3` the negated rank
 * score (integer) under relevance, the product metric (numeric, null = unknown) under a metric
 * order, the folded title key under the name order; `k4` title (empty under a metric order); `k5` resource id. Text parts
 * compare in `"C"`, equal to `compareCoreSearchText`.
 *
 * `page` holds the rows of the page plus one. Only those rows are joined to their
 * `core.search_index_entries` row (the hit document) and, for a lexical read, to the vectors and
 * role spans of their evidence path; totals and counts never read either.
 */

const RELEVANCE = 'relevance';
const METRIC = 'metric';
const METRIC_RANGE = 'metric-range';
const DESC = 'desc';
const PIN = 'pin';
const BOOST = 'boost';
const TERM = 'term';
const BROAD = 'broad';
const EXACT_TITLE: CoreSearchTierMechanism = 'exact_title';
const HISTORICAL_CODE: CoreSearchTierMechanism = 'historical_code';
const LAST_TIER_POSITION = CORE_SEARCH_TIER_MECHANISMS.length - 1;
const RESULT = 'r';
const K1 = 'k1';
const K2 = 'k2';
const K3 = 'k3';
const K4 = 'k4';
const K5 = 'k5';
const SQL_DESCENDING = sql` desc`;
const SQL_ZERO = sql`0`;
const SQL_SPACE = sql` `;
const SQL_PLUS = sql` + `;
const CODE_ORDER = sql`k.code_kind collate "C", k.code_value collate "C", k.state collate "C", k.target collate "C"`;
const SQL_NULL_INTEGER = sql`null::integer`;
const SQL_NULL_JSON = sql`null::jsonb`;
const DOCUMENT_VECTOR = sql`e.lex_full`;
const MEMBER_VECTOR = sql`m.lexemes`;
const NAME = 'name';
/** The key of `core_search_structured_entries_order_idx` after tenant and scope. */
const NAME_BROWSE_ORDER = sql`e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C"`;
const NAME_BROWSE_COLUMNS = sql`e.entry_id, null::integer as text_tier, null::integer as evidence_ordinal, null::text[] as matched_members, 0 as k1, 0 as k2, e.title_key as k3, e.title_sort as k4, e.resource_id as k5, null::integer as tier_pos, null::numeric as metric`;
/** The columns of the index row that `decodeRow` of the Core Search store reads. */
const HIT_DOCUMENT = sql`jsonb_build_object('bodyText', i.body_text, 'facetsJson', i.facets_json, 'legalEntityId', i.legal_entity_id, 'projectionVersion', i.projection_version::text, 'sourceModuleKey', i.source_module_key, 'sourceResourceId', i.source_resource_id, 'sourceResourceType', i.source_resource_type, 'tenantId', i.tenant_id, 'title', i.title, 'writerModuleKey', i.writer_module_key)`;

type RelevanceOrder = Extract<ResolvedOrder, { readonly kind: 'relevance' }>;
type MetricFilter = Extract<ResolvedFilter, { readonly kind: 'metric-range' }>;

/** What `decodeRow` of the Core Search store reads from the hit's `core.search_index_entries` row. */
export interface StructuredPageDocumentRow {
  readonly bodyText: string;
  /** `facets_json` as stored. */
  readonly facetsJson: unknown;
  readonly legalEntityId: string | null;
  /** Decimal text of `projection_version`. */
  readonly projectionVersion: string;
  readonly sourceModuleKey: string;
  readonly sourceResourceId: string;
  readonly sourceResourceType: string;
  readonly tenantId: string;
  readonly title: string;
  readonly writerModuleKey: string;
}

/** One positional lexeme of a stored vector: its text, its positions and the weight of each. */
export type StructuredPageLexemeRow = readonly [
  lexeme: string,
  positions: readonly number[],
  weights: readonly string[],
];

/**
 * What the slot evidence of a hit is read from, on its evidence path: the inputs of the
 * evaluator's slot evidence, so both produce `slots` by the same rule. The vectors hold the
 * positional lexemes only (a positionless lexeme belongs to no role); the spans are
 * `structuredRoleSpanTriples` and decode with `structuredRoleSpansOf`.
 */
export interface StructuredPageEvidenceRow {
  /** The document lexemes of the full vector, without the scope prefix. */
  readonly document: readonly StructuredPageLexemeRow[];
  readonly documentSpans: readonly number[];
  /** Per leaf of `compiled.leaves`: the leaf holds on the path (document or the member). */
  readonly leafBits: readonly boolean[];
  /** The member's own text; empty when it has none. */
  readonly member: readonly StructuredPageLexemeRow[];
  readonly memberSpans: readonly number[];
}

/**
 * One hit of the `hits` column, in page order. `k3` is the cursor text of the order: the negated
 * rank score, the canonical metric decimal (empty = unknown) or the folded title key.
 */
export interface StructuredPageHitRow {
  /** `[kind, member key or null, state, target]` of the probed codes; null without codes. */
  readonly codes: readonly (readonly [string, string | null, string, string])[] | null;
  readonly document: StructuredPageDocumentRow;
  /** `core.search_index_entries.search_index_entry_id` of the hit document. */
  readonly entryId: string;
  /** Null when the hit has no lexical match. */
  readonly evidence: StructuredPageEvidenceRow | null;
  /** Ordinal of the evidence path; null when the hit has no lexical match. */
  readonly evidenceOrdinal: number | null;
  readonly k1: number;
  readonly k2: number;
  readonly k3: string;
  readonly k4: string;
  readonly k5: string;
  /** Keys of the matched members in ordinal order, capped at `include.matchedMembers`. */
  readonly matchedMembers: readonly string[];
  /** Canonical decimal of the hit metric; null = unknown, or the request uses no metric. */
  readonly metric: string | null;
  /** Best lexical level over the matched paths (index in `tierFormulas`); null = no text match. */
  readonly textLevel: number | null;
  /** Index of the hit's tier in `structuredTierPriorities`; null = no tier. */
  readonly tierPosition: number | null;
}

/**
 * The single row of `structuredPageStatement`. `hits` holds up to `pageSize + 1` rows: one more
 * than the page means a next page exists. `total` is null unless requested. The row has one
 * column per count request, `structuredCountColumn(index)` of its index in `compiled.counts`: a
 * `StructuredTermsCountRow` for a terms count, a `StructuredRangeCountRow` otherwise. A column of
 * an index the request does not have is absent.
 */
export interface StructuredPageRow {
  readonly hits: readonly StructuredPageHitRow[];
  readonly [column: StructuredCountColumn]: StructuredCountRow | undefined;
  readonly total: number | null;
}

/** The tier order `tierPosition` indexes: the relevance priorities, else the default order. */
export const structuredTierPriorities = (compiled: CompiledStructuredQuery): readonly CoreSearchTierMechanism[] =>
  compiled.order.kind === RELEVANCE ? compiled.order.priorities : CORE_SEARCH_TIER_MECHANISMS;

/** The metric a hit reports: the order metric, else the metric of the first metric-range filter. */
export const structuredHitMetric = (
  compiled: CompiledStructuredQuery,
): { readonly metric: string; readonly metricIndex: number } | undefined =>
  compiled.order.kind === METRIC
    ? compiled.order
    : compiled.filters.find((filter): filter is MetricFilter => filter.kind === METRIC_RANGE);

const collated = (value: SQL): SQL => sql`${value} collate "C"`;
const textParam = (value: string): SQL => collated(sql`${value}::text`);

/**
 * Position of the best tier among exact title, historical code and the lexical mechanism; null
 * when the hit has none (always in browse).
 */
const tierPositionSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled } = plan;
  const priorities = structuredTierPriorities(compiled);
  const position = (mechanism: CoreSearchTierMechanism): SQL => structuredSqlInteger(priorities.indexOf(mechanism));
  const candidates: SQL[] = [];
  if (plan.exactTitle && compiled.queryKey !== null) {
    candidates.push(sql`case when d.title_key = ${compiled.queryKey}::text then ${position(EXACT_TITLE)} end`);
  }
  if (compiled.codes !== undefined) {
    candidates.push(sql`case when r.historical_code then ${position(HISTORICAL_CODE)} end`);
  }
  if (compiled.tierFormulas.length > 0) {
    const levels = compiled.tierFormulas.map(
      ({ mechanism }, level) => sql`when ${structuredSqlInteger(level)} then ${position(mechanism)}`,
    );
    candidates.push(sql`case r.text_tier ${sql.join(levels, SQL_SPACE)} end`);
  }
  return candidates.length === 0 ? SQL_NULL_INTEGER : sql`least(${structuredSqlList(candidates)})`;
};

/** Sum over the query slots of the weight of the best class whose score query holds on the short vector. */
const fieldScoreSql = (compiled: CompiledStructuredQuery, order: RelevanceOrder): SQL => {
  const { A, B, C, D } = order.classWeights;
  const levels = compiled.tierFormulas.flatMap((_, level) => {
    const slots = compiled.scoreQueries.flatMap((queries) => {
      const slot = queries[level];
      if (slot === undefined) {
        return [sql`${D}::integer`];
      }
      const [first, second, third] = slot;
      return [
        sql`(case when e.lex_short @@ ${structuredTsQueryParam(first)} then ${A}::integer when e.lex_short @@ ${structuredTsQueryParam(second)} then ${B}::integer when e.lex_short @@ ${structuredTsQueryParam(third)} then ${C}::integer else ${D}::integer end)`,
      ];
    });
    return slots.length === 0 ? [] : [sql`when ${structuredSqlInteger(level)} then ${sql.join(slots, SQL_PLUS)}`];
  });
  return levels.length === 0 ? SQL_ZERO : sql`(case r.text_tier ${sql.join(levels, SQL_SPACE)} else 0 end)`;
};

const selectorApplies = (
  plan: StructuredSqlPlan,
  selector: Exclude<ResolvedRankAdjustment, { readonly kind: 'pin' }>['selector'],
): SQL =>
  selector.kind === TERM
    ? structuredSelectorColumn(plan, RESULT, selector.valueKey)
    : sql`d.resource_id = any(${structuredTextArray(selector.resourceIds)})`;

/** Boosts minus buries of the adjustments that apply, clamped. Pins are not part of the sum. */
const adjustmentSql = (plan: StructuredSqlPlan, order: RelevanceOrder): SQL => {
  const terms = order.adjustments.flatMap((adjustment) => {
    if (adjustment.kind === PIN) {
      return [];
    }
    const amount = adjustment.kind === BOOST ? adjustment.amount : -adjustment.amount;
    return [sql`(case when ${selectorApplies(plan, adjustment.selector)} then ${amount}::integer else 0 end)`];
  });
  const limit = structuredSqlInteger(STRUCTURED_MAX_ADJUSTMENT);
  return terms.length === 0 ? SQL_ZERO : sql`greatest(-${limit}, least(${limit}, ${sql.join(terms, SQL_PLUS)}))`;
};

/** The order of the first pin on the resource; the unpinned sentinel otherwise. */
const pinSql = (order: RelevanceOrder): SQL => {
  const unpinned = structuredSqlInteger(STRUCTURED_UNPINNED_ORDER);
  const pins = order.adjustments.flatMap((adjustment) =>
    adjustment.kind === PIN ? [sql`when ${adjustment.resourceId}::text then ${adjustment.order}::integer`] : [],
  );
  return pins.length === 0 ? unpinned : sql`coalesce(case d.resource_id ${sql.join(pins, SQL_SPACE)} end, ${unpinned})`;
};

const hitMetricSql = (compiled: CompiledStructuredQuery): SQL => {
  const use = structuredHitMetric(compiled);
  return use === undefined ? sql`null::numeric` : structuredMetricColumn(RESULT, use.metricIndex);
};

const SHARED_RANK_COLUMNS = sql`r.entry_id, r.text_tier, r.evidence_ordinal, r.matched_members, r.matched_ordinals`;

/**
 * Columns: `entry_id, text_tier, evidence_ordinal, matched_members, matched_ordinals, k1` to
 * `k5`, `tier_pos, metric`.
 */
export const structuredRankedSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, scope } = plan;
  const { order } = compiled;
  const k4 = order.kind === METRIC ? sql`''::text as k4` : sql`d.title_sort as k4`;
  const shared = sql`${SHARED_RANK_COLUMNS}, ${k4}, d.resource_id as k5, ${tierPositionSql(plan)} as tier_pos, ${hitMetricSql(compiled)} as metric`;
  if (order.kind === RELEVANCE) {
    const unpinned = structuredSqlInteger(STRUCTURED_UNPINNED_ORDER);
    const base = sql`coalesce((${structuredSqlInteger(LAST_TIER_POSITION)} - x.tier_pos) * ${structuredSqlInteger(STRUCTURED_TIER_SCORE_STEP)}, 0)`;
    const inner = sql`select ${shared}, r.current_code, ${fieldScoreSql(compiled, order)} as score, ${adjustmentSql(plan, order)} as adjustment, ${pinSql(order)} as pin from result r join doc d on d.entry_id = r.entry_id join ${searchStructuredEntries} e on e.entry_id = r.entry_id and ${structuredScopePredicate(scope, 'e')}`;
    return sql`select x.entry_id, x.text_tier, x.evidence_ordinal, x.matched_members, x.matched_ordinals, x.k4, x.k5, x.tier_pos, x.metric, (case when x.current_code then 0 else 1 end) as k1, (case when x.current_code then ${unpinned} else x.pin end) as k2, -(case when x.current_code then x.score else ${base} + x.score + x.adjustment end) as k3 from (${inner}) x`;
  }
  const keys =
    order.kind === METRIC
      ? sql`(case when ${structuredMetricColumn(RESULT, order.metricIndex)} is null then 1 else 0 end) as k1, 0 as k2, ${structuredMetricColumn(RESULT, order.metricIndex)} as k3`
      : sql`0 as k1, 0 as k2, d.title_key as k3`;
  return sql`select ${shared}, ${keys} from result r join doc d on d.entry_id = r.entry_id`;
};

const column = (alias: string, name: string): SQL => sql.raw(`${alias}.${name}`);
const collatedColumn = (alias: string, name: string): SQL => collated(column(alias, name));

/** The `order by` list of the order over a relation with the key columns. */
export const structuredOrderBySql = (order: ResolvedOrder, alias: string): SQL => {
  const k3 = column(alias, K3);
  const k4 = collatedColumn(alias, K4);
  const k5 = collatedColumn(alias, K5);
  if (order.kind === RELEVANCE) {
    return sql`${column(alias, K1)}, ${column(alias, K2)}, ${k3}, ${k4}, ${k5}`;
  }
  const direction = order.direction === DESC ? SQL_DESCENDING : sql.empty();
  if (order.kind === METRIC) {
    // Unknown metrics (k1 = 1) stay last in both directions and order by resource id only.
    return sql`${column(alias, K1)}, ${k3}${direction}, ${k5}`;
  }
  return sql`${collated(k3)}${direction}, ${k4}${direction}, ${k5}`;
};

/**
 * Rows strictly after the cursor key in the order. The key must fit the order
 * (`coreSearchStructuredCursorKeyFits`); every part is a bound parameter.
 */
export const structuredKeysetSql = (
  order: ResolvedOrder,
  alias: string,
  key: CoreSearchStructuredCursorKeyInput,
): SQL => {
  const k1 = column(alias, K1);
  const k3 = column(alias, K3);
  const k4 = collatedColumn(alias, K4);
  const k5 = collatedColumn(alias, K5);
  if (order.kind === RELEVANCE) {
    return sql`(${k1}, ${column(alias, K2)}, ${k3}, ${k4}, ${k5}) > (${key.k1}::integer, ${key.k2}::integer, ${key.k3}::integer, ${textParam(key.k4)}, ${textParam(key.k5)})`;
  }
  const descending = order.direction === DESC;
  if (order.kind === METRIC) {
    const tail = sql`${k5} > ${textParam(key.k5)}`;
    if (key.k1 !== 0) {
      return sql`${k1} = 1 and ${tail}`;
    }
    const beyond = descending ? sql`${k3} < ${key.k3}::numeric` : sql`${k3} > ${key.k3}::numeric`;
    return sql`(${k1} = 1 or ${beyond} or (${k3} = ${key.k3}::numeric and ${tail}))`;
  }
  const title = collated(k3);
  if (!descending) {
    return sql`(${title}, ${k4}, ${k5}) > (${textParam(key.k3)}, ${textParam(key.k4)}, ${textParam(key.k5)})`;
  }
  return sql`(${title} < ${textParam(key.k3)} or (${title} = ${textParam(key.k3)} and (${k4} < ${textParam(key.k4)} or (${k4} = ${textParam(key.k4)} and ${k5} > ${textParam(key.k5)}))))`;
};

/**
 * The index-backed browse: an ascending name order over the whole scope with nothing that needs
 * the paths (no text, codes, filters, counts, total or matched members). Every entry has at least
 * one member row (a member-less document has its virtual member) and in browse every path is
 * matched, so every entry of the scope is a hit and the page is read straight from the entries
 * in the order of `core_search_structured_entries_order_idx`, stopping after `pageSize + 1` rows.
 */
export const structuredIsNameBrowse = (plan: StructuredSqlPlan): boolean => {
  const { compiled, prefilter, window } = plan;
  const { order } = compiled;
  return (
    structuredIsBrowse(compiled) &&
    prefilter === undefined &&
    order.kind === NAME &&
    order.direction !== DESC &&
    compiled.filters.length === 0 &&
    compiled.counts.length === 0 &&
    !window.include.total &&
    window.include.matchedMembers === 0
  );
};

const pageLimit = (plan: StructuredSqlPlan): SQL => sql`limit ${plan.window.pageSize + 1}::integer`;

/** The page of `structuredIsNameBrowse`, with the columns of a `ranked` row the hit object reads. */
const nameBrowsePageSql = (plan: StructuredSqlPlan): SQL => {
  const { scope, window } = plan;
  const after =
    window.after === undefined
      ? sql.empty()
      : sql` and (${NAME_BROWSE_ORDER}) > (${textParam(window.after.key.k3)}, ${textParam(window.after.key.k4)}, ${textParam(window.after.key.k5)})`;
  return sql`select ${NAME_BROWSE_COLUMNS} from ${searchStructuredEntries} e where ${structuredScopePredicate(scope, 'e')}${after} order by ${NAME_BROWSE_ORDER} ${pageLimit(plan)}`;
};

/** The rows of the page plus one, in order: `ranked` after the cursor, limited. */
export const structuredPageSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, window } = plan;
  const after =
    window.after === undefined
      ? sql.empty()
      : sql` where ${structuredKeysetSql(compiled.order, 'q', window.after.key)}`;
  return sql`select q.* from ranked q${after} order by ${structuredOrderBySql(compiled.order, 'q')} ${pageLimit(plan)}`;
};

/**
 * Probed codes of a hit in (kind, value, state, target) order: product-level ones and those of
 * matched members; every probed code of the entry under broad compatibility.
 */
const hitCodesSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, scope } = plan;
  if (compiled.codes === undefined) {
    return SQL_NULL_JSON;
  }
  const matched =
    compiled.codes.compatibility === BROAD
      ? sql.empty()
      : sql` and (k.member_ordinal is null or k.member_ordinal = any(h.matched_ordinals))`;
  return sql`(select coalesce(jsonb_agg(jsonb_build_array(k.code_kind, x.member_key, k.state, k.target) order by ${CODE_ORDER}), '[]'::jsonb) from ${searchStructuredCodes} k left join ${searchStructuredMembers} x on x.entry_id = k.entry_id and x.ordinal = k.member_ordinal and ${structuredScopePredicate(scope, 'x')} where ${structuredScopePredicate(scope, 'k')} and k.entry_id = h.entry_id and k.code_value = any(${structuredTextArray(compiled.codes.probes)})${matched})`;
};

const cursorTextSql = (order: ResolvedOrder): SQL => {
  if (order.kind === RELEVANCE) {
    return sql`h.k3::text`;
  }
  return order.kind === METRIC ? sql`coalesce(trim_scale(h.k3)::text, '')` : sql`h.k3`;
};

/** A reading has lexical evidence: its hits can have a best lexical level. */
const hasEvidence = (compiled: CompiledStructuredQuery): boolean => compiled.tierFormulas.length > 0;

/** The positional lexemes of a vector in `"C"` order, each without its first `prefixLength` characters. */
const positionalLexemesSql = (vector: SQL, prefixLength: number): SQL =>
  sql`(select coalesce(jsonb_agg(jsonb_build_array(substr(u.lexeme, ${prefixLength + 1}::integer), u.positions, u.weights) order by u.lexeme collate "C"), '[]'::jsonb) from unnest(${vector}) u where u.positions is not null)`;

/**
 * `StructuredPageEvidenceRow` of a hit: the leaf bits of its evidence path, as `paths` computes
 * them, with the positional vectors and role spans of the document and of the path's member.
 */
const hitEvidenceSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, scope } = plan;
  if (!hasEvidence(compiled)) {
    return SQL_NULL_JSON;
  }
  const bits = compiled.leaves.map(
    (leaf, index) =>
      sql`(d.${structuredSqlName('l', index)} or coalesce(m.lexemes @@ ${structuredTsQueryParam(leaf)}, false))`,
  );
  const member = positionalLexemesSql(MEMBER_VECTOR, 0);
  const document = positionalLexemesSql(DOCUMENT_VECTOR, structuredScopePrefix(scope.scopeId).length);
  return sql`case when h.evidence_ordinal is not null then jsonb_build_object('document', ${document}, 'documentSpans', to_jsonb(e.role_spans), 'leafBits', to_jsonb(array[${structuredSqlList(bits)}]::boolean[]), 'member', ${member}, 'memberSpans', coalesce(to_jsonb(m.role_spans), '[]'::jsonb)) end`;
};

/**
 * The page rows with what only a returned hit needs: its index row, confined to the tenant and
 * the scope, and for a lexical read the rows its evidence is read from.
 */
const hitSourceSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, scope } = plan;
  const evidence = hasEvidence(compiled)
    ? sql` join doc d on d.entry_id = h.entry_id join ${searchStructuredEntries} e on ${structuredScopePredicate(scope, 'e')} and e.entry_id = h.entry_id left join ${searchStructuredMembers} m on ${structuredScopePredicate(scope, 'm')} and m.entry_id = h.entry_id and m.ordinal = h.evidence_ordinal`
    : sql.empty();
  return sql`page h join ${searchIndexEntries} i on i.tenant_id = ${structuredTenantParam(scope)} and i.search_index_entry_id = h.entry_id and i.structured_scope_id = ${structuredScopeParam(scope)}${evidence}`;
};

const hitObjectSql = (plan: StructuredSqlPlan): SQL =>
  sql`jsonb_build_object('codes', ${hitCodesSql(plan)}, 'document', ${HIT_DOCUMENT}, 'entryId', h.entry_id, 'evidence', ${hitEvidenceSql(plan)}, 'evidenceOrdinal', h.evidence_ordinal, 'k1', h.k1, 'k2', h.k2, 'k3', ${cursorTextSql(plan.compiled.order)}, 'k4', h.k4, 'k5', h.k5, 'matchedMembers', coalesce(to_jsonb(h.matched_members[1:${plan.window.include.matchedMembers}::integer]), '[]'::jsonb), 'metric', trim_scale(h.metric)::text, 'textLevel', h.text_tier, 'tierPosition', h.tier_pos)`;

const relation = (name: string, body: SQL): SQL => sql`${sql.raw(name)} as materialized (${body})`;

/** The relations of a page read, as `name as materialized (…)` items in dependency order. */
export const structuredPageRelations = (plan: StructuredSqlPlan): readonly SQL[] => {
  const { compiled, scope } = plan;
  if (structuredIsNameBrowse(plan)) {
    return [relation('page', nameBrowsePageSql(plan))];
  }
  const candidates = structuredCandidatesSql(plan);
  return [
    ...(compiled.codes === undefined ? [] : [relation('code', structuredCodeProbesSql(scope, compiled.codes.probes))]),
    ...(candidates === undefined ? [] : [relation('cand', candidates)]),
    relation('doc', structuredDocSql(plan, candidates !== undefined)),
    relation('paths', structuredPathsSql(plan)),
    relation('agg', structuredAggSql(plan)),
    relation('result', structuredResultSql(plan)),
    ...structuredTermsCountRelations(plan).map(({ body, name }) => relation(name, body)),
    relation('ranked', structuredRankedSql(plan)),
    relation('page', structuredPageSql(plan)),
  ];
};

/**
 * One page of a structured read as one statement over one snapshot, returning one
 * `StructuredPageRow`: the hits of the page plus one with their documents and evidence inputs,
 * the total when requested and every count.
 */
export const structuredPageStatement = (plan: StructuredSqlPlan): SQL => {
  const { compiled, window } = plan;
  const total = window.include.total ? sql`(select count(*) from result)::integer` : SQL_NULL_INTEGER;
  const counts = structuredCountExpressions(plan).map(
    (expression, index) => sql`${expression} as ${sql.raw(structuredCountColumn(index))}`,
  );
  const columns = structuredSqlList([
    sql`(select coalesce(jsonb_agg(${hitObjectSql(plan)} order by ${structuredOrderBySql(compiled.order, 'h')}), '[]'::jsonb) from ${hitSourceSql(plan)}) as hits`,
    sql`${total} as total`,
    ...counts,
  ]);
  return sql`with ${structuredSqlList(structuredPageRelations(plan))} select ${columns}`;
};
