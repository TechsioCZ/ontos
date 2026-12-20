import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import {
  searchIndexEntries,
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredMembers,
  searchStructuredOccurrences,
  searchStructuredStaffAliases,
  searchStructuredTextSegments,
  searchStructuredUnits,
} from '../../../db/schema.ts';
import {
  STRUCTURED_CONNECTORS,
  STRUCTURED_LEXEME_EXACT_SURFACE,
  STRUCTURED_LEXEME_MEMBER_EXACT_SURFACE,
} from '../build.ts';
import { CORE_SEARCH_TIER_MECHANISMS } from '../contracts.ts';
import type { CoreSearchTierMechanism } from '../contracts.ts';
import {
  STRUCTURED_LEXEME_MEMBER_MORPHOLOGY,
  STRUCTURED_LEXEME_MEMBER_SURFACE,
  STRUCTURED_LEXEME_MORPHOLOGY,
  STRUCTURED_LEXEME_SURFACE,
  STRUCTURED_LEADING_TITLE_SCORE,
  STRUCTURED_MAX_ADJUSTMENT,
  STRUCTURED_TIER_SCORE_STEP,
  STRUCTURED_UNPINNED_ORDER,
  structuredScopePrefix,
} from '../model.ts';
import type {
  CompiledStructuredQuery,
  ResolvedFilter,
  ResolvedOrder,
  ResolvedRankAdjustment,
  StructuredScoreQueries,
  TsQueryNode,
} from '../model.ts';
import { tsQueryOperandTexts } from '../tsquery.ts';
import type { TsQueryOperandTexts } from '../tsquery.ts';
import {
  STRUCTURED_HIDDEN_TEXT_BITS,
  STRUCTURED_VECTOR_FULL,
  STRUCTURED_VECTOR_MEMBER,
  structuredCallerColumns,
  structuredCallerVectorSql,
  structuredCandidatesSql,
  structuredCodeExactSql,
  structuredCodePrefixSql,
  structuredCodeProbesSql,
  structuredScopeParam,
  structuredScopePredicate,
  structuredShortTextTarget,
  structuredSomeMemberTextTarget,
  structuredSqlAny,
  structuredSqlInteger,
  structuredSqlList,
  structuredTenantParam,
  structuredTextArray,
  structuredTextProbes,
  structuredTsQuerySql,
} from './candidates.ts';
import type {
  StructuredCallerColumns,
  StructuredSqlPlan,
  StructuredSqlScope,
  StructuredTextProbes,
} from './candidates.ts';
import type { StructuredCountColumn, StructuredCountRow } from './counts.ts';
import {
  STRUCTURED_RESULT_SIZE,
  structuredCountColumn,
  structuredCountExpressions,
  structuredRangeCountRelations,
  structuredReadsResultSize,
  structuredResultSizeSql,
  structuredTermsCountRelations,
} from './counts.ts';
import {
  STRUCTURED_MATCHED_PATH,
  structuredAggSql,
  structuredDocSql,
  structuredIsBrowse,
  structuredMetricColumn,
  structuredPathsSql,
  structuredResultSql,
  structuredSelectorColumn,
} from './paths.ts';

/*
 * Ordering, the keyset seek and the two page statements.
 *
 * `ranked` holds one row per hit with its private order: `k1`, `k2` integers; `k3` the negated
 * rank score (integer) under relevance, the product metric (numeric, null = unknown) under a metric
 * order, the complete folded title key under the name order; `k4` the complete title (empty under
 * a metric order); `k5` resource id; `k6` the unit key of a staff entry (null in a public slice).
 * Text parts compare in `"C"`, equal to `compareCoreSearchText`. No order component leaves the
 * statement: a hit is identified by its row handle (the entry id).
 *
 * The continuation names the row handle of its anchor. The anchor is looked up in `ranked`, the
 * authorized, filtered and ranked population of this very read, and its order is derived there
 * from the complete stored values; the page statement seeks the `pageSize + 1` rows after it in
 * the complete order and returns them with their documents. An anchor `ranked` does not hold
 * (removed, no longer visible or no longer matching) seeks nothing and reports `anchored = 0`:
 * the client restarts. The total and the counts are taken over the complete visible population in
 * the same snapshot, never over the seek. The details statement then reads, for the
 * rows of the page only, their member paths: matched members, the evidence path with its leaf
 * bits and vectors, the probed codes of the matched paths and the occurrence rows, and, only when
 * the request includes them, the boosts and buries that apply to each row. Nothing of a member or
 * an occurrence is read for an entry outside the page.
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
const ENTRY = 'e';
const K1 = 'k1';
const K2 = 'k2';
const K3 = 'k3';
const K4 = 'k4';
const K5 = 'k5';
const K6 = 'k6';
const NAME = 'name';
const KIND_LEXEME = 'lexeme';
const SQL_DESCENDING = sql` desc`;
const SQL_ZERO = sql`0`;
const SQL_SPACE = sql` `;
const SQL_PLUS = sql` + `;
const SQL_OR = sql` or `;
const SQL_NULL_INTEGER = sql`null::integer`;
const SQL_EMPTY_JSON = sql`'[]'::jsonb`;
const SQL_NULL_INTEGER_COLUMN = sql`null::integer as anchored`;
const SEGMENT_LEXEMES = sql`s.lexemes`;
const SQL_FALSE = sql`false`;
const CODE_MEMBER_ORDINAL = sql`k.member_ordinal`;
const CODE_RELATION_MEMBER_ORDINAL = sql`c.member_ordinal`;
const PREFIX_CODE_MEMBER_ORDINAL = sql`pk.member_ordinal`;
const OCCURRENCE_MEMBER = sql`o.member_from`;
const CODE_ORDER = sql`k.code_kind collate "C", k.code_value collate "C", k.state collate "C", k.target collate "C"`;
/** Characters of the indexed title prefix; the expression must be the index expression exactly. */
const TITLE_PREFIX_CHARACTERS = 128;
/**
 * The bounded title prefix of `core_search_structured_entries_title_prefix_idx` (after tenant and
 * scope): the leading seek and order key of a name browse.
 */
const TITLE_PREFIX = sql`left(e.title_key, ${structuredSqlInteger(TITLE_PREFIX_CHARACTERS)}) collate "C"`;
/**
 * The name order of a browse: the indexed prefix, then the complete logical tuple that resolves
 * equal prefixes. In "C" a leading prefix of the title key orders exactly as the title key itself
 * (Unicode code point order), so the complete order is unchanged.
 */
const NAME_BROWSE_ORDER = sql`${TITLE_PREFIX}, e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C"`;
const NAME_BROWSE_COLUMNS = sql`e.entry_id, null::integer as text_tier, 0 as k1, 0 as k2, e.title_key as k3, e.title_sort as k4, e.resource_id as k5, null::text as k6, null::integer as tier_pos, null::numeric as metric, 0 as hidden, e.title_sort as title, null::text as module_key, null::text as resource_type, null::text as source_revision`;
/** The columns of the index row that `decodeRow` of the Core Search store reads. */
const HIT_DOCUMENT = sql`jsonb_build_object('bodyText', i.body_text, 'facetsJson', i.facets_json, 'legalEntityId', i.legal_entity_id, 'projectionVersion', i.projection_version::text, 'sourceModuleKey', i.source_module_key, 'sourceResourceId', i.source_resource_id, 'sourceResourceType', i.source_resource_type, 'tenantId', i.tenant_id, 'title', i.title, 'writerModuleKey', i.writer_module_key)`;
/** The parts of a staff entry its hit is made of: the unit, the resource, its revision and the title the caller may see. */
const STAFF_HIT_DOCUMENT = sql`jsonb_build_object('moduleId', h.module_key, 'resourceId', h.k5, 'resourceType', h.resource_type, 'sourceRevision', h.source_revision, 'title', h.title)`;

/** Member-level namespaces of the score queries and the namespaces of the member vectors they come from. */
const MEMBER_NAMESPACES: ReadonlyMap<string, string> = new Map([
  [STRUCTURED_LEXEME_MEMBER_EXACT_SURFACE, STRUCTURED_LEXEME_EXACT_SURFACE],
  [STRUCTURED_LEXEME_MEMBER_MORPHOLOGY, STRUCTURED_LEXEME_MORPHOLOGY],
  [STRUCTURED_LEXEME_MEMBER_SURFACE, STRUCTURED_LEXEME_SURFACE],
]);
const NAMESPACE_LENGTH = STRUCTURED_LEXEME_SURFACE.length;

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

/** What the hit of a staff entry is made of; `title` is empty where the caller's grants hide it. */
export interface StructuredPageStaffDocumentRow {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly sourceRevision: string | null;
  readonly title: string;
}

/** One hit of the `hits` column, in page order. */
export interface StructuredPageHitRow {
  /** `StructuredPageDocumentRow` in a public slice, `StructuredPageStaffDocumentRow` in a staff corpus. */
  readonly document: StructuredPageDocumentRow | StructuredPageStaffDocumentRow;
  /** The row handle of the hit. */
  readonly entryId: string;
  /** The hidden mask of the entry for the caller (`STRUCTURED_HIDDEN_*`); 0 in a public slice. */
  readonly hidden: number;
  /** Canonical decimal of the hit metric; null = unknown, or the request uses no metric. */
  readonly metric: string | null;
  /** A relevance pin places the hit, outside the protected tier. */
  readonly pinned: boolean;
  /** The hit is in the protected current-code tier of a relevance order. */
  readonly protected: boolean;
  /** Best lexical level over the matched paths (index in `tierFormulas`); null = no text match. */
  readonly textLevel: number | null;
  /** Index of the hit's tier in `structuredTierPriorities`; null = no tier. */
  readonly tierPosition: number | null;
}

/**
 * The single row of `structuredPageStatement`. `hits` holds up to `pageSize + 1` rows: one more
 * than the page means a next page exists. `anchored` is null without a continuation, else 1 when
 * the anchor row is a hit of this read and 0 when it is not (the client restarts). `total` is null
 * unless requested. The row has one
 * column per count request, `structuredCountColumn(index)` of its index in `compiled.counts`: a
 * `StructuredTermsCountRow` for a terms count, a `StructuredRangeCountRow` otherwise. A column of
 * an index the request does not have is absent.
 */
export interface StructuredPageRow {
  readonly anchored: number | null;
  readonly hits: readonly StructuredPageHitRow[];
  readonly [column: StructuredCountColumn]: StructuredCountRow | undefined;
  readonly total: number | null;
}

/** One positional lexeme of a stored vector: its text, its positions and the weight of each. */
export type StructuredPageLexemeRow = readonly [
  lexeme: string,
  positions: readonly number[],
  weights: readonly string[],
];

/** One physical vector (a row vector or one segment) as the caller sees it, positional lexemes only. */
export interface StructuredPageVectorRow {
  /** Logical position of physical position zero. */
  readonly base: number;
  readonly lexemes: readonly StructuredPageLexemeRow[];
}

/** A member whose own text the evidence of a page hit reads. */
export interface StructuredPageMemberRow {
  readonly ordinal: number;
  /** `structuredRoleSpanTriples` of the member text. */
  readonly spans: readonly number[];
  readonly vectors: readonly StructuredPageVectorRow[];
}

/**
 * One occurrence row of a page hit: the stored row, with the code it names for a code target.
 * Field parts are null on a code target and code parts on a field target.
 */
export interface StructuredPageOccurrenceRow {
  readonly codeKind: string | null;
  readonly codeState: string | null;
  readonly codeTarget: string | null;
  readonly codeValue: string | null;
  readonly displayGranted: boolean;
  readonly fact: string;
  readonly factRevision: string;
  readonly fieldLevel: string | null;
  readonly fieldRole: string | null;
  readonly fieldSlot: number | null;
  readonly locale: string | null;
  readonly locus: string | null;
  readonly matchGranted: boolean;
  readonly memberFrom: number;
  readonly memberTo: number;
  readonly ordinal: number;
  readonly positionFrom: number | null;
  readonly positionTo: number | null;
  readonly targetKind: string;
}

/**
 * What the details statement returns for one page row. `codes` are `[kind, member key or null,
 * state, target]` of the probed codes of the product and of the matched paths (every probed code
 * under broad compatibility), in (kind, value, state, target) order. `evidence` is the lowest
 * ordinal matched path at the best lexical level, with its leaf bits; `document` and `members` are
 * the caller's vectors the slot and occurrence evidence read (lexical reads only); `occurrences`
 * are the rows that can qualify (field occurrences of the product and of matched members, code
 * occurrences of `codes`), `occurrenceRoles` the roles of every field occurrence of the entry and
 * `codeOccurrences` whether it has any code occurrence, so the caller view can tell whether the
 * entry declares occurrences at all.
 */
export interface StructuredPageDetailsRow {
  readonly codeOccurrences: boolean;
  readonly codes: readonly (readonly [string, string | null, string, string])[];
  readonly document: readonly StructuredPageVectorRow[];
  readonly documentSpans: readonly number[];
  readonly entryId: string;
  readonly evidence: { readonly bits: readonly boolean[]; readonly ordinal: number } | null;
  readonly matchedMembers: readonly string[];
  readonly members: readonly StructuredPageMemberRow[];
  readonly occurrenceRoles: readonly string[];
  readonly occurrences: readonly StructuredPageOccurrenceRow[];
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

/**
 * Position of the best tier among exact title, historical code and the lexical mechanism; null
 * when the hit has none (always in browse). A title the caller may not see never gives the
 * exact-title tier.
 */
const tierPositionSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled } = plan;
  const priorities = structuredTierPriorities(compiled);
  const position = (mechanism: CoreSearchTierMechanism): SQL => structuredSqlInteger(priorities.indexOf(mechanism));
  const candidates: SQL[] = [];
  if (plan.exactTitle && compiled.queryKey !== null) {
    candidates.push(
      sql`case when not d.hidden_title and d.title_key = ${compiled.queryKey}::text then ${position(EXACT_TITLE)} end`,
    );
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

/** The member-vector form of a member-level lexeme of a score query; undefined for any other node. */
const memberVectorLexeme = (node: TsQueryNode): TsQueryNode | undefined => {
  const namespace = node.kind === KIND_LEXEME ? MEMBER_NAMESPACES.get(node.text.slice(0, NAMESPACE_LENGTH)) : undefined;
  return node.kind !== KIND_LEXEME || namespace === undefined
    ? undefined
    : { ...node, text: [namespace, node.text.slice(NAMESPACE_LENGTH)].join('') };
};

/** The texts score queries are evaluated on: the short vector, and the members' own texts where units hide classes. */
interface ScoreText {
  /** Absent where nothing is hidden. */
  readonly members?: StructuredTextProbes;
  readonly short: StructuredTextProbes;
}

/** The score texts of the ranked row: entry `e`, its `doc` row `d`. */
const scoreText = (plan: StructuredSqlPlan): ScoreText => {
  const caller = structuredCallerColumns(plan, 'd');
  const short = structuredTextProbes(structuredShortTextTarget(ENTRY, caller, 'ts'));
  if (caller === undefined) {
    return { short };
  }
  // Read only where the admitting units hide classes and some member has text.
  const hiding = sql`(d.hidden & ${structuredSqlInteger(STRUCTURED_HIDDEN_TEXT_BITS)} <> 0 and d.has_member_text)`;
  return {
    members: structuredTextProbes(structuredSomeMemberTextTarget(sql`e.entry_id`, hiding, caller, 'tw')),
    short,
  };
};

/**
 * Whether a score query holds on the short vector as the caller sees it. Where the admitting units
 * hide weight classes, the document positions of those classes are gone and a member-level lexeme
 * of the short vector holds with the best weight class it still has in the visible text of some
 * member: a member-level lexeme with a weight restriction holds when some member's visible text
 * has it in a restricted class (`coreSearchStaffCallerDocument`). Where nothing is hidden, the
 * caller sees the stored short vector.
 */
const scoreHoldsSql = (text: ScoreText, node: TsQueryNode): SQL => {
  const whole = text.short.holds(node);
  const { members } = text;
  if (members === undefined) {
    return whole;
  }
  const visible = structuredTsQuerySql(node, (atom) => {
    const member = memberVectorLexeme(atom);
    return member === undefined ? text.short.holds(atom) : members.holds(member);
  });
  return sql`(case when d.hidden & ${structuredSqlInteger(STRUCTURED_HIDDEN_TEXT_BITS)} = 0 then ${whole} else ${visible} end)`;
};

/** The class weights of a relevance order once, as the row `w` (`a`, `b`, `c`, `d`) the field score reads. */
const classWeightsSql = (order: RelevanceOrder): SQL => {
  const { A, B, C, D } = order.classWeights;
  return sql`(select ${A}::integer as a, ${B}::integer as b, ${C}::integer as c, ${D}::integer as d) w`;
};

const slotScore = (text: ScoreText, slot: StructuredScoreQueries | undefined): SQL => {
  if (slot === undefined) {
    return sql`w.d`;
  }
  const [first, second, third] = slot;
  return sql`(case when ${scoreHoldsSql(text, first)} then w.a when ${scoreHoldsSql(text, second)} then w.b when ${scoreHoldsSql(text, third)} then w.c else w.d end)`;
};

/** The compiler interns equal triples. Share their SQL, not the tiers themselves: placement still uses each tier. */
const fieldScoreSql = ({ compiled }: StructuredSqlPlan, text: ScoreText): SQL => {
  const { scoreQueries, tierFormulas } = compiled;
  if (scoreQueries.length === 0 || tierFormulas.length === 0) {
    return SQL_ZERO;
  }
  const groups: { readonly first: number; readonly levels: SQL[] }[] = [];
  for (const level of tierFormulas.keys()) {
    const group = groups.find(({ first }) => scoreQueries.every((queries) => queries[level] === queries[first]));
    if (group === undefined) {
      groups.push({ first: level, levels: [structuredSqlInteger(level)] });
    } else {
      group.levels.push(structuredSqlInteger(level));
    }
  }
  const clauses = groups.map(({ first, levels }) => {
    const terms = [...Map.groupBy(scoreQueries, (queries) => queries[first])].map(([slot, occurrences]) => {
      const score = slotScore(text, slot);
      return occurrences.length === 1 ? score : sql`${structuredSqlInteger(occurrences.length)} * ${score}`;
    });
    return sql`when r.text_tier in (${structuredSqlList(levels)}) then ${sql.join(terms, SQL_PLUS)}`;
  });
  return sql`(case ${sql.join(clauses, SQL_SPACE)} else 0 end)`;
};

type RankSelector = Exclude<ResolvedRankAdjustment, { readonly kind: 'pin' }>['selector'];

/** A term selector holds on a matched path (`termHolds`); a resource selector on the entry `d` itself. */
const selectorApplies = (selector: RankSelector, termHolds: (valueKey: string) => SQL): SQL =>
  selector.kind === TERM
    ? termHolds(selector.valueKey)
    : sql`d.resource_id = any(${structuredTextArray(selector.resourceIds)})`;

/** Boosts minus buries of the adjustments that apply, clamped. Pins are not part of the sum. */
const adjustmentSql = (plan: StructuredSqlPlan, order: RelevanceOrder): SQL => {
  const terms = order.adjustments.flatMap((adjustment) => {
    if (adjustment.kind === PIN) {
      return [];
    }
    const amount = adjustment.kind === BOOST ? adjustment.amount : -adjustment.amount;
    const applies = selectorApplies(adjustment.selector, (valueKey) =>
      structuredSelectorColumn(plan, RESULT, valueKey),
    );
    return [sql`(case when ${applies} then ${amount}::integer else 0 end)`];
  });
  const limit = structuredSqlInteger(STRUCTURED_MAX_ADJUSTMENT);
  return terms.length === 0 ? SQL_ZERO : sql`greatest(-${limit}, least(${limit}, ${sql.join(terms, SQL_PLUS)}))`;
};

/**
 * ` + leading` for a visible title that leads with the query (`structuredLeadingTitleHolds`):
 * `STRUCTURED_LEADING_TITLE_SCORE`, else 0. Without the option the rank statement is unchanged.
 */
const leadingSql = ({ leadingTitle }: CompiledStructuredQuery): SQL => {
  if (leadingTitle === undefined) {
    return sql.empty();
  }
  const key = leadingTitle.connectorWords
    ? sql`translate(d.title_key, ${STRUCTURED_CONNECTORS}::text, ${' '.repeat(STRUCTURED_CONNECTORS.length)}::text)`
    : sql`d.title_key`;
  const followed = [leadingTitle.key, ' '].join('');
  const leads = [
    sql`${key} = ${leadingTitle.key}::text`,
    sql`starts_with(${key}, ${followed}::text)`,
    ...(leadingTitle.prefix ? [sql`starts_with(${key}, ${leadingTitle.key}::text)`] : []),
  ];
  const score = structuredSqlInteger(STRUCTURED_LEADING_TITLE_SCORE);
  return sql` + (case when not d.hidden_title and (${sql.join(leads, SQL_OR)}) then ${score} else 0 end)`;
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

const SHARED_RANK_COLUMNS = sql`r.entry_id, r.text_tier, d.unit_key as k6, d.hidden, d.title_sort as title, d.module_key, d.resource_type, d.source_revision`;

/** Columns: `entry_id, text_tier, k1` to `k6`, `tier_pos, metric, hidden, title, module_key, resource_type, source_revision`. */
export const structuredRankedSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, scope } = plan;
  const { order } = compiled;
  const k4 = order.kind === METRIC ? sql`''::text as k4` : sql`d.title_sort as k4`;
  const shared = sql`${SHARED_RANK_COLUMNS}, ${k4}, d.resource_id as k5, ${tierPositionSql(plan)} as tier_pos, ${hitMetricSql(compiled)} as metric`;
  if (order.kind === RELEVANCE) {
    const unpinned = structuredSqlInteger(STRUCTURED_UNPINNED_ORDER);
    const base = sql`coalesce((${structuredSqlInteger(LAST_TIER_POSITION)} - x.tier_pos) * ${structuredSqlInteger(STRUCTURED_TIER_SCORE_STEP)}, 0)`;
    const text = scoreText(plan);
    const score = fieldScoreSql(plan, text);
    const lateral = sql`${text.short.lateral()}${text.members === undefined ? sql.empty() : text.members.lateral()}`;
    const inner = sql`select ${shared}, r.current_code, ${score} as score, ${adjustmentSql(plan, order)}${leadingSql(compiled)} as adjustment, ${pinSql(order)} as pin from result r join doc d on d.entry_id = r.entry_id join ${searchStructuredEntries} e on e.entry_id = r.entry_id and ${structuredScopePredicate(scope, 'e')} cross join ${classWeightsSql(order)}${lateral}`;
    return sql`select x.entry_id, x.text_tier, x.k4, x.k5, x.k6, x.tier_pos, x.metric, x.hidden, x.title, x.module_key, x.resource_type, x.source_revision, (case when x.current_code then 0 else 1 end) as k1, (case when x.current_code then ${unpinned} else x.pin end) as k2, -(case when x.current_code then x.score else ${base} + x.score + x.adjustment end) as k3 from (${inner}) x`;
  }
  const keys =
    order.kind === METRIC
      ? sql`(case when ${structuredMetricColumn(RESULT, order.metricIndex)} is null then 1 else 0 end) as k1, 0 as k2, ${structuredMetricColumn(RESULT, order.metricIndex)} as k3`
      : sql`0 as k1, 0 as k2, d.title_key as k3`;
  return sql`select ${shared}, ${keys} from result r join doc d on d.entry_id = r.entry_id`;
};

const column = (alias: string, name: string): SQL => sql.raw(`${alias}.${name}`);
const collatedColumn = (alias: string, name: string): SQL => collated(column(alias, name));

/** The identity tie-breaks of every order: resource id, then the unit key of a staff entry. */
const identityColumns = (alias: string, staff: boolean): readonly SQL[] =>
  staff ? [collatedColumn(alias, K5), collatedColumn(alias, K6)] : [collatedColumn(alias, K5)];

/** The `order by` list of the order over a relation with the key columns. */
export const structuredOrderBySql = (order: ResolvedOrder, alias: string, staff: boolean): SQL => {
  const identity = identityColumns(alias, staff);
  const k3 = column(alias, K3);
  const k4 = collatedColumn(alias, K4);
  if (order.kind === RELEVANCE) {
    return structuredSqlList([column(alias, K1), column(alias, K2), k3, k4, ...identity]);
  }
  const direction = order.direction === DESC ? SQL_DESCENDING : sql.empty();
  if (order.kind === METRIC) {
    // Unknown metrics (k1 = 1) stay last in both directions and order by the identity only.
    return structuredSqlList([column(alias, K1), sql`${k3}${direction}`, ...identity]);
  }
  return structuredSqlList([sql`${collated(k3)}${direction}`, sql`${k4}${direction}`, ...identity]);
};

/** `(identity) > (anchor identity)`: the identity tie-breaks strictly after the anchor's. */
const identityAfterSql = (alias: string, anchor: string, staff: boolean): SQL =>
  staff
    ? sql`(${collatedColumn(alias, K5)}, ${collatedColumn(alias, K6)}) > (${collatedColumn(anchor, K5)}, ${collatedColumn(anchor, K6)})`
    : sql`${collatedColumn(alias, K5)} > ${collatedColumn(anchor, K5)}`;

/**
 * Rows of `alias` strictly after the anchor row `anchor` in the order, both with the columns of
 * `ranked`: every component is compared with the complete values, so equal title prefixes are
 * resolved by the exact tuple in either direction.
 */
export const structuredKeysetSql = (order: ResolvedOrder, alias: string, anchor: string, staff: boolean): SQL => {
  const tail = identityAfterSql(alias, anchor, staff);
  if (order.kind === RELEVANCE) {
    const mine = sql`(${column(alias, K1)}, ${column(alias, K2)}, ${column(alias, K3)}, ${collatedColumn(alias, K4)})`;
    const theirs = sql`(${column(anchor, K1)}, ${column(anchor, K2)}, ${column(anchor, K3)}, ${collatedColumn(anchor, K4)})`;
    return sql`(${mine} > ${theirs} or (${mine} = ${theirs} and ${tail}))`;
  }
  const descending = order.direction === DESC;
  const before = descending ? sql`<` : sql`>`;
  if (order.kind === METRIC) {
    const k1 = column(alias, K1);
    const k3 = column(alias, K3);
    const anchorK1 = column(anchor, K1);
    const anchorK3 = column(anchor, K3);
    // Unknown metrics (k1 = 1) stay last in both directions and order by the identity only.
    return sql`(${k1} > ${anchorK1} or (${k1} = ${anchorK1} and (${anchorK1} = 0 and ${k3} ${before} ${anchorK3} or ((${anchorK1} = 1 or ${k3} = ${anchorK3}) and ${tail}))))`;
  }
  const title = collatedColumn(alias, K3);
  const anchorTitle = collatedColumn(anchor, K3);
  const k4 = collatedColumn(alias, K4);
  const anchorK4 = collatedColumn(anchor, K4);
  return sql`(${title} ${before} ${anchorTitle} or (${title} = ${anchorTitle} and (${k4} ${before} ${anchorK4} or (${k4} = ${anchorK4} and ${tail}))))`;
};

/**
 * The index-backed browse of a public slice: an ascending name order over the whole scope with
 * nothing that needs the paths (no text, codes, filters, counts, total or matched members). Every
 * entry has at least one member row and in browse every path is matched, so every entry of the
 * scope is a hit and the page is read straight from the entries in the order of
 * `core_search_structured_entries_title_prefix_idx` (equal prefixes ordered by the complete tuple),
 * stopping after `pageSize + 1` rows.
 */
export const structuredIsNameBrowse = (plan: StructuredSqlPlan): boolean => {
  const { compiled, prefilter, visibility, window } = plan;
  const { order } = compiled;
  return (
    visibility === undefined &&
    plan.requiredIn === undefined &&
    plan.scope.approvedEntryIds === undefined &&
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

/** The row handle of the continuation as one bound parameter. */
const anchorParam = (rowId: string): SQL => sql`${rowId}::uuid`;

/**
 * The anchor of `structuredIsNameBrowse`: the entry of the row handle in the scope, with the name
 * order columns of a `ranked` row. Every entry of a public slice is a hit of a name browse.
 */
const nameBrowseAnchorSql = (plan: StructuredSqlPlan, rowId: string): SQL =>
  sql`select ${TITLE_PREFIX} as k0, e.title_key as k3, e.title_sort as k4, e.resource_id as k5 from ${searchStructuredEntries} e where ${structuredScopePredicate(plan.scope, 'e')} and e.unit_id is null and e.entry_id = ${anchorParam(rowId)}`;

/**
 * The page of `structuredIsNameBrowse`, with the columns of a `ranked` row. A continuation seeks
 * on the anchor's prefix, derived from its row inside PostgreSQL, and resolves equal prefixes by
 * the complete tuple.
 */
const nameBrowsePageSql = (plan: StructuredSqlPlan): SQL => {
  const { scope, window } = plan;
  const after =
    window.after === undefined
      ? sql.empty()
      : sql` and ${TITLE_PREFIX} >= (select a.k0 from anchor a) and (${NAME_BROWSE_ORDER}) > (select a.k0, a.k3 collate "C", a.k4 collate "C", a.k5 collate "C" from anchor a)`;
  return sql`select ${NAME_BROWSE_COLUMNS} from ${searchStructuredEntries} e where ${structuredScopePredicate(scope, 'e')} and e.unit_id is null${after} order by ${NAME_BROWSE_ORDER} ${pageLimit(plan)}`;
};

/** The anchor of a continuation: its row in `ranked`, absent when the entry is not a hit of this read. */
const anchorSql = (rowId: string): SQL => sql`select q.* from ranked q where q.entry_id = ${anchorParam(rowId)}`;

/** The keyset seek: the rows of `ranked` after the anchor, in order, `pageSize + 1` of them. */
export const structuredPageSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, visibility, window } = plan;
  const staff = visibility !== undefined;
  const after =
    window.after === undefined
      ? sql.empty()
      : sql` join anchor a on ${structuredKeysetSql(compiled.order, 'q', 'a', staff)}`;
  return sql`select q.* from ranked q${after} order by ${structuredOrderBySql(compiled.order, 'q', staff)} ${pageLimit(plan)}`;
};

/** The page rows with the documents of their hits: the index row of a public entry, the entry itself in a staff corpus. */
const hitSourceSql = (plan: StructuredSqlPlan): { readonly document: SQL; readonly from: SQL } => {
  const { scope } = plan;
  return plan.visibility === undefined
    ? {
        document: HIT_DOCUMENT,
        from: sql`page h join ${searchIndexEntries} i on i.tenant_id = ${structuredTenantParam(scope)} and i.search_index_entry_id = h.entry_id and i.structured_scope_id = ${structuredScopeParam(scope)}`,
      }
    : { document: STAFF_HIT_DOCUMENT, from: sql`page h` };
};

/** Under a relevance order: the protected tier (`k1 = 0`) and a pin outside it (`k2` not the sentinel). */
const hitRankFlagsSql = (plan: StructuredSqlPlan): { readonly pinned: SQL; readonly protectedTier: SQL } =>
  plan.compiled.order.kind === RELEVANCE
    ? {
        pinned: sql`(h.k1 = 1 and h.k2 <> ${structuredSqlInteger(STRUCTURED_UNPINNED_ORDER)})`,
        protectedTier: sql`(h.k1 = 0)`,
      }
    : { pinned: sql`false`, protectedTier: sql`false` };

const hitObjectSql = (plan: StructuredSqlPlan, document: SQL): SQL => {
  const flags = hitRankFlagsSql(plan);
  return sql`jsonb_build_object('document', ${document}, 'entryId', h.entry_id, 'hidden', h.hidden, 'metric', trim_scale(h.metric)::text, 'pinned', ${flags.pinned}, 'protected', ${flags.protectedTier}, 'textLevel', h.text_tier, 'tierPosition', h.tier_pos)`;
};

const relation = (name: string, body: SQL, materialized = false): SQL =>
  materialized ? sql`${sql.raw(name)} as materialized (${body})` : sql`${sql.raw(name)} as (${body})`;

/**
 * The staff entries related to a candidate (`coreSearchStaffRelatedRef` of the candidate's unit key and record key):
 * they can hold through it (`doc`), so they are candidates too. The unit key is the stable JSON of the unit's three
 * keys, whose grammar admits no character JSON escapes, written here as that JSON.
 */
const relatedCandidatesSql = (scope: StructuredSqlScope): SQL => {
  const unitKey = sql`'["' || u.source_module_key || '","' || u.source_resource_type || '","' || u.writer_module_key || '"]' || chr(31)`;
  const targets = sql`cand0 c join ${searchStructuredEntries} t on t.entry_id = c.entry_id join ${searchStructuredUnits} u on u.tenant_id = t.tenant_id and u.scope_id = t.scope_id and u.unit_id = t.unit_id`;
  const keys = sql`select ${unitKey} || t.record_key from ${targets} where t.record_key is not null union all select ${unitKey} || a.alias_key from ${targets} join ${searchStructuredStaffAliases} a on a.tenant_id = t.tenant_id and a.scope_id = t.scope_id and a.unit_id = t.unit_id and a.record_key = t.record_key`;
  return sql`select s.entry_id from ${searchStructuredEntries} s where ${structuredScopePredicate(scope, 's')} and s.related_refs && array(${keys})`;
};

/** The candidate relation `cand`; on a staff corpus also the entries related to a candidate. */
const candidateRelationsOf = (plan: StructuredSqlPlan, candidates: SQL): readonly SQL[] =>
  plan.visibility === undefined
    ? [relation('cand', candidates)]
    : [
        relation('cand0', candidates),
        relation('cand', sql`select c.entry_id from cand0 c union all ${relatedCandidatesSql(plan.scope)}`),
      ];

/** The relations every evaluation of paths starts from: the code probe and the candidate superset. */
const sourceRelations = (plan: StructuredSqlPlan) => {
  const { compiled, scope } = plan;
  const candidates = structuredCandidatesSql(plan);
  const candidateRelations = candidates === undefined ? [] : candidateRelationsOf(plan, candidates);
  return {
    candidates: candidates !== undefined,
    relations: [
      ...(compiled.codes === undefined ? [] : [relation('code', structuredCodeProbesSql(scope, compiled.codes))]),
      ...candidateRelations,
    ],
  };
};

/** The relations of a page read, as `name as (…)` items in dependency order. */
export const structuredPageRelations = (plan: StructuredSqlPlan): readonly SQL[] => {
  const { after } = plan.window;
  if (structuredIsNameBrowse(plan)) {
    return [
      ...(after === undefined ? [] : [relation('anchor', nameBrowseAnchorSql(plan, after.key.rowId))]),
      relation('page', nameBrowsePageSql(plan)),
    ];
  }
  const source = sourceRelations(plan);
  const restriction = source.candidates ? sql`e.entry_id in (select c.entry_id from cand c)` : sql`true`;
  return [
    ...source.relations,
    relation('doc', structuredDocSql(plan, restriction)),
    relation('paths', structuredPathsSql(plan, { details: false })),
    relation('agg', structuredAggSql(plan)),
    relation('result', structuredResultSql(plan)),
    ...(structuredReadsResultSize(plan.compiled, plan.window.include.total)
      ? [relation(STRUCTURED_RESULT_SIZE, structuredResultSizeSql())]
      : []),
    ...structuredTermsCountRelations(plan).map(({ body, name }) => relation(name, body)),
    ...structuredRangeCountRelations(plan).map(({ body, name }) => relation(name, body)),
    relation('ranked', structuredRankedSql(plan)),
    ...(after === undefined ? [] : [relation('anchor', anchorSql(after.key.rowId))]),
    relation('page', structuredPageSql(plan)),
  ];
};

/**
 * One page of a structured read as one statement over one snapshot, returning one
 * `StructuredPageRow`: the hits of the page plus one with their documents, the total when
 * requested and every count, both over the complete visible population.
 */
export const structuredPageStatement = (plan: StructuredSqlPlan): SQL => {
  const { compiled, visibility, window } = plan;
  const total = window.include.total ? sql`(select n from ${sql.raw(STRUCTURED_RESULT_SIZE)})` : SQL_NULL_INTEGER;
  const counts = structuredCountExpressions(plan).map(
    (expression, index) => sql`${expression} as ${sql.raw(structuredCountColumn(index))}`,
  );
  const source = hitSourceSql(plan);
  const anchored =
    window.after === undefined ? SQL_NULL_INTEGER_COLUMN : sql`(select count(*) from anchor)::integer as anchored`;
  const columns = structuredSqlList([
    sql`(select coalesce(jsonb_agg(${hitObjectSql(plan, source.document)} order by ${structuredOrderBySql(compiled.order, 'h', visibility !== undefined)}), '[]'::jsonb) from ${source.from}) as hits`,
    anchored,
    sql`${total} as total`,
    ...counts,
  ]);
  return sql`with ${structuredSqlList(structuredPageRelations(plan))} select ${columns}`;
};

/**
 * The pages of the group units of one read as one statement: each plan's `structuredPageStatement`, with its own
 * order and limit, one row per unit. Columns: `ordinal` (the unit's index among the read's groups), `hits`.
 */
export const structuredGroupPagesStatement = (
  pages: readonly { readonly ordinal: number; readonly plan: StructuredSqlPlan }[],
): SQL =>
  sql.join(
    pages.map(
      ({ ordinal, plan }) =>
        sql`select ${ordinal}::integer as ordinal, p.hits from (${structuredPageStatement(plan)}) p`,
    ),
    sql` union all `,
  );

/* The rows of the page ------------------------------------------------------------------------- */

/**
 * Whether an unprefixed lexeme text is an operand of a compiled leaf: equal to an exact operand or
 * starting with a prefix operand (`tsQueryOperandTexts` of the leaves).
 */
const leafOperandSql = (operands: TsQueryOperandTexts, text: SQL): SQL =>
  structuredSqlAny([
    ...(operands.exact.length === 0 ? [] : [sql`${text} = any(${structuredTextArray(operands.exact)})`]),
    ...(operands.prefixes.length === 0
      ? []
      : [
          sql`exists (select 1 from unnest(${structuredTextArray(operands.prefixes)}) o(p) where starts_with(${text}, o.p))`,
        ]),
  ]);

/**
 * The positional lexemes of one vector that are leaf operands, in `"C"` order, each without its
 * first `prefixLength` characters. Leaves are evaluated on these alone, so the evidence answer is
 * the one the whole vector gives, and nothing else of the text is returned.
 */
const lexemesSql = (vector: SQL, prefixLength: number, operands: TsQueryOperandTexts): SQL => {
  const text = sql`substr(u.lexeme, ${prefixLength + 1}::integer)`;
  return sql`(select coalesce(jsonb_agg(jsonb_build_array(${text}, u.positions, u.weights) order by u.lexeme collate "C"), ${SQL_EMPTY_JSON}) from unnest(${vector}) u where u.positions is not null and ${leafOperandSql(operands, text)})`;
};

/** The physical vectors of one logical vector as the caller sees it: the row vector, or its segments. */
const vectorsSql = (
  caller: StructuredCallerColumns | undefined,
  operands: TsQueryOperandTexts,
  target: {
    readonly entry: SQL;
    readonly inline: SQL;
    readonly kind: number;
    readonly member: SQL;
    readonly prefixLength: number;
    readonly segmented: SQL;
  },
): SQL => {
  const segmentLexemes = lexemesSql(structuredCallerVectorSql(SEGMENT_LEXEMES, caller), target.prefixLength, operands);
  const segments = sql`(select coalesce(jsonb_agg(jsonb_build_object('base', s.base_position, 'lexemes', ${segmentLexemes}) order by s.segment_ordinal), ${SQL_EMPTY_JSON}) from ${searchStructuredTextSegments} s where s.entry_id = ${target.entry} and s.vector_kind = ${structuredSqlInteger(target.kind)} and s.member_ordinal = ${target.member})`;
  const inline = sql`jsonb_build_array(jsonb_build_object('base', 0, 'lexemes', ${lexemesSql(structuredCallerVectorSql(target.inline, caller), target.prefixLength, operands)}))`;
  return sql`(case when ${target.segmented} then ${segments} else ${inline} end)`;
};

/** A matched path of the page entry `d` exists with ordinal `ordinal`. */
const matchedOrdinalSql = (ordinal: SQL): SQL =>
  sql`exists (select 1 from paths p where p.entry_id = d.entry_id and p.ordinal = ${ordinal} and ${STRUCTURED_MATCHED_PATH})`;

/** The probed codes of the product and of the matched paths (every probed code under broad compatibility). */
const hitCodesCondition = (plan: StructuredSqlPlan): SQL =>
  plan.compiled.codes?.compatibility === BROAD
    ? sql.empty()
    : sql` and (k.member_ordinal is null or ${matchedOrdinalSql(CODE_MEMBER_ORDINAL)})`;

type CompiledCodes = NonNullable<StructuredSqlPlan['compiled']['codes']>;

/** Whether the page entry `d` has a code equal to a probe on the product or a matched path (any under broad). */
const exactHitCodeSql = (plan: StructuredSqlPlan): SQL => {
  const incident =
    plan.compiled.codes?.compatibility === BROAD
      ? sql.empty()
      : sql` and (c.member_ordinal is null or ${matchedOrdinalSql(CODE_RELATION_MEMBER_ORDINAL)})`;
  return sql`exists (select 1 from code c where c.entry_id = d.entry_id and (c.cur or c.hist)${incident})`;
};

/**
 * Whether the page entry's hit lists the codes a probe starts: it has no code equal to one.
 * `d` is the page entry carrying the code decision computed once per row.
 */
const prefixHitSql = (plan: StructuredSqlPlan): SQL => {
  const { codes } = plan.compiled;
  return codes === undefined || codes.prefixes.length === 0 ? SQL_FALSE : sql`not d.exact_hit_code`;
};

/** The ordinal of the least code a probe starts on the product or a matched path (any under broad), in code order. */
const leastPrefixCodeSql = (plan: StructuredSqlPlan, codes: CompiledCodes): SQL => {
  const incident =
    codes.compatibility === BROAD
      ? sql.empty()
      : sql` and (pk.member_ordinal is null or ${matchedOrdinalSql(PREFIX_CODE_MEMBER_ORDINAL)})`;
  return sql`(select pk.code_ordinal from ${searchStructuredCodes} pk where pk.entry_id = d.entry_id and ${structuredScopePredicate(plan.scope, 'pk')} and ${structuredCodePrefixSql('pk', codes.prefixes)}${incident} order by pk.code_kind collate "C", pk.code_value collate "C", pk.state collate "C", pk.target collate "C" limit 1)`;
};

/**
 * A page entry with its code decision computed once: whether an incident code equals a probe,
 * and, when none does and the entry carries any code a probe starts (`d.ap`), the ordinal of its
 * least code a probe starts. `d.ap` is the entry-wide any-code prefix probe (product or member,
 * before matched-path incidence): false means no scoped code row of the entry lies in a prefix
 * range, so the least-prefix lookup would return null and is skipped. Materializing the relation
 * keeps both correlated lookups per page entry instead of per code and occurrence row; the
 * lateral `offset 0` keeps the exact check from being substituted into both columns.
 */
const pageEntryCodeSql = (plan: StructuredSqlPlan, codes: CompiledCodes): SQL =>
  sql`select d.*, code_hit.exact_hit_code as exact_hit_code, case when code_hit.exact_hit_code or not d.ap then null::integer else ${leastPrefixCodeSql(plan, codes)} end as least_prefix_code from doc d cross join lateral (select (${exactHitCodeSql(plan)}) as exact_hit_code offset 0) code_hit`;

/**
 * Whether code row `k` is one of the hit's codes by value: equal to a probe, or, for a hit without
 * one, the least code a probe starts (one code, so its occurrence evidence can be unique). `d` is
 * the page entry carrying the code decision computed once per row.
 */
const hitCodeValueSql = (codes: CompiledCodes): SQL =>
  codes.prefixes.length === 0
    ? structuredCodeExactSql('k', codes.probes)
    : sql`(case when d.exact_hit_code then ${structuredCodeExactSql('k', codes.probes)} else k.code_ordinal = d.least_prefix_code end)`;

const detailCodesSql = (plan: StructuredSqlPlan): SQL => {
  const { codes } = plan.compiled;
  if (codes === undefined) {
    return SQL_EMPTY_JSON;
  }
  return sql`(select coalesce(jsonb_agg(jsonb_build_array(k.code_kind, x.member_key, k.state, k.target) order by ${CODE_ORDER}), ${SQL_EMPTY_JSON}) from ${searchStructuredCodes} k left join lateral (select x.member_key from ${searchStructuredMembers} x where x.entry_id = k.entry_id and x.ordinal = k.member_ordinal offset 0) x on true where k.entry_id = d.entry_id and ${structuredScopePredicate(plan.scope, 'k')} and ${hitCodeValueSql(codes)}${hitCodesCondition(plan)})`;
};

const OCCURRENCE_OBJECT = sql`jsonb_build_object('codeKind', k.code_kind, 'codeState', k.state, 'codeTarget', k.target, 'codeValue', k.code_value, 'displayGranted', o.display_granted, 'fact', o.fact, 'factRevision', o.fact_revision, 'fieldLevel', o.field_level, 'fieldRole', o.field_role, 'fieldSlot', o.field_slot, 'locale', o.locale, 'locus', o.locus, 'matchGranted', o.match_granted, 'memberFrom', o.member_from, 'memberTo', o.member_to, 'ordinal', o.occurrence_ordinal, 'positionFrom', o.position_from, 'positionTo', o.position_to, 'targetKind', o.target_kind)`;

/**
 * The occurrence rows that can qualify for the hit, in document order: field occurrences of the
 * product and of matched members (lexical reads), code occurrences of the probed codes of the hit.
 */
const detailOccurrencesSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled } = plan;
  const kinds = [
    ...(compiled.tierFormulas.length > 0
      ? [sql`(o.target_kind = 'field' and (o.field_level = 'product' or ${matchedOrdinalSql(OCCURRENCE_MEMBER)}))`]
      : []),
    ...(compiled.codes === undefined
      ? []
      : [sql`(o.target_kind = 'code' and ${hitCodeValueSql(compiled.codes)}${hitCodesCondition(plan)})`]),
  ];
  if (kinds.length === 0) {
    return SQL_EMPTY_JSON;
  }
  const codeJoin =
    compiled.codes === undefined
      ? sql`cross join (select null::text as code_kind, null::text as state, null::text as target, null::text as code_value) k`
      : sql`left join lateral (select k.* from ${searchStructuredCodes} k where k.entry_id = o.entry_id and k.code_ordinal = o.code_ordinal offset 0) k on true`;
  return sql`(select coalesce(jsonb_agg(${OCCURRENCE_OBJECT} order by o.occurrence_ordinal), ${SQL_EMPTY_JSON}) from ${searchStructuredOccurrences} o ${codeJoin} where o.entry_id = d.entry_id and ${structuredScopePredicate(plan.scope, 'o')} and ${structuredSqlAny(kinds)})`;
};

/** Read matched text only for the selected evidence, occurrence decisions, or a competing exact-code witness. */
const detailMembersSql = (
  plan: StructuredSqlPlan,
  caller: StructuredCallerColumns | undefined,
  operands: TsQueryOperandTexts,
): SQL => {
  if (plan.compiled.tierFormulas.length === 0) {
    return SQL_EMPTY_JSON;
  }
  const vectors = vectorsSql(caller, operands, {
    entry: sql`m.entry_id`,
    inline: sql`m.lexemes`,
    kind: STRUCTURED_VECTOR_MEMBER,
    member: sql`m.ordinal`,
    prefixLength: 0,
    segmented: sql`m.segmented`,
  });
  const withOccurrences = sql`exists (select 1 from ${searchStructuredOccurrences} o where o.entry_id = m.entry_id and o.target_kind = 'field' and o.field_level = 'member' and o.member_from = m.ordinal offset 0)`;
  const competing =
    plan.compiled.codes === undefined
      ? SQL_FALSE
      : sql`(p.text_tier is not null and exists (select 1 from code c where c.entry_id = d.entry_id and c.member_ordinal is not null and (c.cur or c.hist)))`;
  const member = sql`jsonb_build_object('ordinal', p.ordinal, 'key', p.member_key, 'bits', case when ${competing} then to_jsonb(p.bits) else ${SQL_EMPTY_JSON} end, 'spans', to_jsonb(m.role_spans), 'vectors', ${vectors})`;
  return sql`(select coalesce(jsonb_agg(${member} order by p.ordinal), ${SQL_EMPTY_JSON}) from paths p cross join lateral (select m.* from ${searchStructuredMembers} m where m.entry_id = p.entry_id and m.ordinal = p.ordinal offset 0) m where p.entry_id = d.entry_id and ${STRUCTURED_MATCHED_PATH} and (p.ordinal = ev.ordinal or ${withOccurrences} or ${competing}))`;
};

/**
 * The indexes in `order.adjustments` of the boosts and buries whose selector holds for the page row, ascending, by the
 * predicates `adjustmentSql` ranks with: a term selector on a matched path of the row (the `agg` reading of `s<n>`), a
 * resource selector on the row. Only a request that includes adjustments reads them.
 */
const detailAdjustmentsSql = (plan: StructuredSqlPlan): SQL => {
  const { order } = plan.compiled;
  const applied =
    order.kind === RELEVANCE
      ? order.adjustments.flatMap((adjustment, index) => {
          if (adjustment.kind === PIN) {
            return [];
          }
          const applies = selectorApplies(
            adjustment.selector,
            (valueKey) =>
              sql`exists (select 1 from paths p where p.entry_id = d.entry_id and ${STRUCTURED_MATCHED_PATH} and ${structuredSelectorColumn(plan, 'p', valueKey)})`,
          );
          return [sql`case when ${applies} then ${structuredSqlInteger(index)} end`];
        })
      : [];
  return applied.length === 0
    ? SQL_EMPTY_JSON
    : sql`to_jsonb(array_remove(array[${structuredSqlList(applied)}]::integer[], null))`;
};

const detailObjectSql = (plan: StructuredSqlPlan): SQL => {
  const { compiled, scope, window } = plan;
  const caller = structuredCallerColumns(plan, 'd');
  const lexical = compiled.tierFormulas.length > 0;
  const operands = tsQueryOperandTexts(compiled.leaves);
  const matchedMembers =
    window.include.matchedMembers === 0
      ? SQL_EMPTY_JSON
      : sql`(select coalesce(jsonb_agg(x.member_key order by x.ordinal), ${SQL_EMPTY_JSON}) from (select p.member_key, p.ordinal from paths p where p.entry_id = d.entry_id and ${STRUCTURED_MATCHED_PATH} and p.member_key is not null order by p.ordinal limit ${window.include.matchedMembers}::integer) x)`;
  const document = lexical
    ? vectorsSql(caller, operands, {
        entry: sql`d.entry_id`,
        inline: sql`d.lex_full`,
        kind: STRUCTURED_VECTOR_FULL,
        member: SQL_ZERO,
        prefixLength: structuredScopePrefix(scope.scopeId).length,
        segmented: sql`d.segmented`,
      })
    : SQL_EMPTY_JSON;
  const adjustments =
    window.include.adjustments === true ? sql`'adjustments', ${detailAdjustmentsSql(plan)}, ` : sql.empty();
  return sql`jsonb_build_object(${adjustments}'codePrefix', ${prefixHitSql(plan)}, 'codeOccurrences', exists (select 1 from ${searchStructuredOccurrences} o where o.entry_id = d.entry_id and o.target_kind = 'code' offset 0), 'codes', ${detailCodesSql(plan)}, 'document', ${document}, 'documentSpans', to_jsonb(d.role_spans), 'entryId', d.entry_id, 'evidence', case when ev.ordinal is null then null else jsonb_build_object('bits', to_jsonb(ev.bits), 'ordinal', ev.ordinal) end, 'matchedMembers', ${matchedMembers}, 'members', ${detailMembersSql(plan, caller, operands)}, 'occurrenceRoles', (select coalesce(jsonb_agg(distinct o.field_role), ${SQL_EMPTY_JSON}) from ${searchStructuredOccurrences} o where o.entry_id = d.entry_id and o.target_kind = 'field'), 'occurrences', ${detailOccurrencesSql(plan)})`;
};

/**
 * The details of the page rows `entryIds`, read in the snapshot of the page statement: their
 * member paths are evaluated again for these entries only (every entry on its member paths), and
 * one `StructuredPageDetailsRow` per entry is returned in the single column `details`. With code
 * prefixes, the exact-hit decision and least-prefix code ordinal are computed once per page entry
 * in the materialized `page_entry` relation and read by the prefix flag, code list and occurrences.
 */
export const structuredPageDetailsStatement = (plan: StructuredSqlPlan, entryIds: readonly string[]): SQL => {
  const { compiled, scope } = plan;
  const { codes } = compiled;
  const prefixCodes = codes !== undefined && codes.prefixes.length > 0 ? codes : undefined;
  const relations = [
    ...(codes === undefined ? [] : [relation('code', structuredCodeProbesSql(scope, codes, entryIds))]),
    relation('doc', structuredDocSql(plan, sql`true`, entryIds, true)),
    relation('paths', structuredPathsSql(plan, { details: true })),
    ...(prefixCodes === undefined ? [] : [relation('page_entry', pageEntryCodeSql(plan, prefixCodes), true)]),
  ];
  // The entry's text vector and spans come from `doc`, which already reads the page entries: one
  // entry read per page row, not two.
  const evidence = sql`left join lateral (select p.ordinal, p.bits from paths p where p.entry_id = d.entry_id and ${STRUCTURED_MATCHED_PATH} and p.text_tier is not null order by p.text_tier, p.ordinal limit 1) ev on true`;
  const source = prefixCodes === undefined ? sql`doc d` : sql`page_entry d`;
  return sql`with ${structuredSqlList(relations)} select coalesce(jsonb_agg(${detailObjectSql(plan)}), ${SQL_EMPTY_JSON}) as details from ${source} ${evidence}`;
};
