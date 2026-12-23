import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Match } from 'effect';

import type { ListAccessCondition, ListAccessPredicate } from '../../../access/decision/list-access.ts';
import type { Holder } from '../../../access/model.ts';
import {
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredKeys,
  searchStructuredMembers,
  searchStructuredTextSegments,
  searchStructuredTypoTerms,
  searchStructuredUnits,
} from '../../../db/schema.ts';
import {
  CORE_SEARCH_STAFF_OWNER_FUNCTION_PATTERN,
  isCoreSearchStaffCanonicalUuid,
} from '../../foundation/contracts.ts';
import type { CoreSearchStaffUnitInput } from '../../foundation/contracts.ts';
import { STRUCTURED_MEMBER_LEXEME_NAMESPACES } from '../build.ts';
import { STRUCTURED_CODE_FOLD_SQL } from '../code-prefix.ts';
import type { StructuredCodePrefixRange } from '../code-prefix.ts';
import { isCoreSearchPostgresText } from '../contracts.ts';
import type { CoreSearchWeightClass } from '../contracts.ts';
import type { StructuredPageWindow } from '../evaluate.ts';
import {
  STRUCTURED_LEXEME_FACET,
  STRUCTURED_LEXEME_MEMBER_SURFACE,
  STRUCTURED_LEXEME_SURFACE,
  structuredScopePrefix,
} from '../model.ts';
import type { CompiledStructuredQuery, TsQueryLexemeNode, TsQueryNode } from '../model.ts';
import { planTsQuerySegments, renderTsQuery, simplifyTsQuery, tsQueryExclusions } from '../tsquery.ts';

/*
 * Shared pieces of the structured SQL path: parameters, the visible population, text evaluation
 * on stored vectors, the exact code probe and the candidate superset.
 *
 * Every builder returns a Drizzle `SQL` fragment. Whatever comes from a request, a document, an
 * authorization or a cursor is a bound parameter with an explicit cast; only structural integers
 * the builders derive themselves (filter bits, leaf and column indexes, tier positions, weight
 * bits) are written into the text. An array is always one text parameter holding a PostgreSQL
 * array literal, so a statement has the same shape for any number of elements and no driver type
 * inference is involved.
 *
 * Population. A public slice reads its approved entries when supplied; otherwise its scope is its visibility
 * partition. A staff corpus reads only the entries of authorized units in their serving epoch that
 * the unit's company coverage admits (a legal entity among its companies, or no legal entity when
 * the unit is admitted tenant-wide) and whose list-access columns the caller's predicate for that
 * unit admits (`coreSearchStaffHiddenFields`), and everything later (candidates, matching, typo statistics,
 * order, counts, limit) sees that population only. The weight classes and the title the admitting
 * units hide are carried as a bit mask (`hidden`), and every vector of such an entry is read
 * through `ts_filter` with the visible classes, so a hidden position does not exist for the
 * caller.
 *
 * Text. An entry or member whose logical vector fits one PostgreSQL vector stores it in its row
 * (`lex_full`, `lex_short`, `lexemes`); otherwise its vectors are bounded segments
 * (`search_structured_text_segments`). On segments a query is evaluated as
 * `evaluateCoreSearchSegmentedQuery` does: `and`, `or` and the constants combine across segments,
 * a lexeme holds when it holds in any segment (a weighted member marker of the short vector holds
 * with its weight in its marker group), and a positional operator (phrase, exclusion) holds on the
 * real positions of one segment (consecutive segments overlap by the longest legal phrase), unless
 * an operand it needs positions of matches a positionless lexeme, or one of its exclusions is
 * undecidable on the logical vector: its item holds anywhere while an excluded lexeme is
 * positionless. The positionless parts are probes of the actual operands on the positionless lexemes
 * of a segment. Every condition on one logical vector is decided in one pass over its physical
 * vectors (`structuredTextProbes`).
 */

/** The tenant and the allocated scope every structured statement is confined to. */
export interface StructuredSqlScope {
  /** Proven public entry IDs. Omit for the whole slice; an empty set admits nothing. */
  readonly approvedEntryIds?: readonly string[];
  /** Decimal text of `core.search_structured_scopes.scope_id`. */
  readonly scopeId: string;
  readonly tenantId: string;
}

/**
 * Stands for a dictionary key the scope never allocated. Key ids of
 * `core.search_structured_keys` are integers allocated from 1, so no stored id equals it.
 */
export const STRUCTURED_NO_KEY_ID = 0;

export const STRUCTURED_KEY_KIND_TERM = 2;
export const STRUCTURED_KEY_KIND_NUMBER = 3;

/** Separates facet and unit in the stored identity of a numeric key; the facet grammar excludes it. */
const NUMBER_SUMMARY_SEPARATOR = '/';

/**
 * The stored identity of a numeric (facet, unit) key: the `summary_key` of its value summary and
 * the `facet_key` of its level-3 value segments, written and read through this one function. The
 * original strings are joined without escaping, folding or locale conversion; no facet holds the
 * separator, so the pair is recovered from its first occurrence and no two pairs collide. The
 * U+0000 pair key of the dictionary (`structuredFacetUnitKey`) stays inside JavaScript maps:
 * PostgreSQL text cannot hold it.
 */
export const structuredNumberSummaryKey = (facet: string, unit: string): string =>
  `${facet}${NUMBER_SUMMARY_SEPARATOR}${unit}`;

/** `vector_kind` of `search_structured_text_segments`: the document full and short vectors, a member vector. */
export const STRUCTURED_VECTOR_FULL = 1;
export const STRUCTURED_VECTOR_SHORT = 2;
export const STRUCTURED_VECTOR_MEMBER = 3;

/** Bit of a weight class in the `hidden` mask of a staff entry; the title has its own bit. */
export const STRUCTURED_HIDDEN_CLASS_BITS = {
  A: 1,
  B: 2,
  C: 4,
  D: 8,
} as const satisfies Readonly<Record<CoreSearchWeightClass, number>>;
export const STRUCTURED_HIDDEN_TITLE_BIT = 16;
/** The bits of all four weight classes. */
export const STRUCTURED_HIDDEN_TEXT_BITS = 15;

/**
 * One unit of the caller's authorized unit set, as the population reads it: the identity and the
 * registration fingerprint the decision was taken under, the company coverage (legal entities, and
 * whether entries without one are admitted) and the row predicate that admit an entry, what the
 * unit hides, and its unit key (`coreSearchStaffUnitKey`), the last tie-break of every staff order.
 */
export interface StructuredSqlAuthorizedUnit {
  readonly hiddenTitle: boolean;
  readonly hiddenWeightClasses: readonly CoreSearchWeightClass[];
  readonly legalEntityIds: readonly string[];
  /**
   * An owner-checked unit's visibility function and the principal it is asked for: an entry is
   * admitted only when the function names its record (`CoreSearchStaffOwnerVisibility`).
   */
  readonly owner?: { readonly principalId: string; readonly sqlFunction: string };
  readonly predicate: ListAccessPredicate;
  /** The unit serves the decision only while it is registered under exactly this fingerprint. */
  readonly registrationFingerprint: string;
  readonly tenantWide: boolean;
  readonly unit: CoreSearchStaffUnitInput;
  readonly unitKey: string;
}

/** Row visibility of a staff corpus read: the caller's authorized units. */
export interface StructuredSqlVisibility {
  readonly units: readonly StructuredSqlAuthorizedUnit[];
}

/**
 * Everything one structured page statement is built from. `compiled` is the compiled request;
 * `prefilter` is the result of `finalizeStructuredPrefilter` for it; the id maps hold the ids of
 * the dictionary keys the request names that the scope has allocated (a missing key is carried by
 * no row of the scope).
 */
export interface StructuredSqlPlan {
  readonly compiled: CompiledStructuredQuery;
  /** `profile.exactTitle` of the scope. */
  readonly exactTitle: boolean;
  /** `structuredFacetUnitKey` to the id of the kind 3 key. */
  readonly numberKeyIds: ReadonlyMap<string, number>;
  readonly prefilter: TsQueryNode | undefined;
  /**
   * Present exactly for the group read of a unit whose profile `requiresPageEntries`: the page's scope as the page
   * reads it, which must hold an entry of every resource id a candidate requires.
   */
  readonly requiredIn?: StructuredSqlScope;
  readonly scope: StructuredSqlScope;
  /** `structuredValueKey` to the id of the kind 2 key. */
  readonly termKeyIds: ReadonlyMap<string, number>;
  /** Present exactly for a staff corpus read. */
  readonly visibility?: StructuredSqlVisibility;
  readonly window: StructuredPageWindow;
  /**
   * Only beside `requiredIn`, when the group read withholds them: resource ids of the page's scope no candidate may
   * require.
   */
  readonly withheld?: readonly string[];
}

const KIND_FALSE = 'false';
const KIND_TRUE = 'true';
const KIND_LEXEME = 'lexeme';
const KIND_OR = 'or';
const KIND_PHRASE = 'phrase';
const KIND_EXCEPT = 'except';
const ARRAY_SEPARATOR = ',';
const ARRAY_NULL = 'NULL';
const BACKSLASH = '\\';
const DOUBLE_QUOTE = '"';
const ESCAPED_BACKSLASH = `${BACKSLASH}${BACKSLASH}`;
const ESCAPED_DOUBLE_QUOTE = `${BACKSLASH}${DOUBLE_QUOTE}`;
const SQL_SEPARATOR = sql`, `;
const SQL_AND = sql` and `;
const SQL_OR = sql` or `;
const SQL_TRUE = sql`true`;
const SQL_FALSE = sql`false`;
const SQL_UNION = sql` union `;
const SQL_INTERSECT = sql` intersect `;
const SQL_ZERO = sql`0`;
const SQL_SPACE = sql` `;
const SQL_BIT_OR = sql` | `;
const SQL_NULL_TEXT = sql`null::text`;
const SEGMENT_BASE = sql`s.base_position`;
const MEMBER_LEXEME = sql`r.member_lexeme`;

/** `a, b, c`. */
export const structuredSqlList = (items: readonly SQL[]): SQL => sql.join([...items], SQL_SEPARATOR);
/** `(a and b)`; `true` for no items. */
export const structuredSqlAll = (items: readonly SQL[]): SQL =>
  items.length === 0 ? SQL_TRUE : sql`(${sql.join([...items], SQL_AND)})`;
/** `(a or b)`; `false` for no items. */
export const structuredSqlAny = (items: readonly SQL[]): SQL =>
  items.length === 0 ? SQL_FALSE : sql`(${sql.join([...items], SQL_OR)})`;
/** A column or relation name the builders derive themselves: `<prefix><index>`. */
export const structuredSqlName = (prefix: string, index: number): SQL => sql.raw(`${prefix}${Math.trunc(index)}`);
/** A structural integer the builders derive themselves, written into the statement text. */
export const structuredSqlInteger = (value: number): SQL => sql.raw(Math.trunc(value).toString());
/** `<alias>.<column>` of a name the builders derive themselves. */
export const structuredSqlColumn = (alias: string, column: string): SQL => sql.raw(`${alias}.${column}`);

const quoteArrayElement = (value: string): string => {
  const escaped = value.replaceAll(BACKSLASH, ESCAPED_BACKSLASH).replaceAll(DOUBLE_QUOTE, ESCAPED_DOUBLE_QUOTE);
  return `${DOUBLE_QUOTE}${escaped}${DOUBLE_QUOTE}`;
};

const arrayLiteral = (elements: readonly string[]): string => `{${elements.join(ARRAY_SEPARATOR)}}`;

/** PostgreSQL array literal of texts; every element is quoted, so no element can read as `NULL`. */
export const structuredTextArrayLiteral = (values: readonly string[]): string =>
  arrayLiteral(values.map(quoteArrayElement));
/** PostgreSQL array literal of numbers or decimal texts; null is the SQL `NULL` element. */
export const structuredNumberArrayLiteral = (values: readonly (bigint | number | string | null)[]): string =>
  arrayLiteral(values.map((value) => (value === null ? ARRAY_NULL : value.toString())));

export const structuredTextArray = (values: readonly string[]): SQL =>
  sql`${structuredTextArrayLiteral(values)}::text[]`;
export const structuredUuidArray = (values: readonly string[]): SQL =>
  sql`${structuredTextArrayLiteral(values)}::uuid[]`;
export const structuredIntegerArray = (values: readonly number[]): SQL =>
  sql`${structuredNumberArrayLiteral(values)}::integer[]`;
export const structuredBigintArray = (values: readonly bigint[]): SQL =>
  sql`${structuredNumberArrayLiteral(values)}::bigint[]`;
/** Decimal texts as `numeric[]`; null = unknown. */
export const structuredNumericArray = (values: readonly (string | null)[]): SQL =>
  sql`${structuredNumberArrayLiteral(values)}::numeric[]`;

export const structuredTenantParam = (scope: StructuredSqlScope): SQL => sql`${scope.tenantId}::uuid`;
export const structuredScopeParam = (scope: StructuredSqlScope): SQL => sql`${scope.scopeId}::bigint`;

/** `<alias>.tenant_id = $tenant and <alias>.scope_id = $scope`. */
export const structuredScopePredicate = (scope: StructuredSqlScope, alias: string): SQL => {
  const row = sql.raw(alias);
  return sql`${row}.tenant_id = ${structuredTenantParam(scope)} and ${row}.scope_id = ${structuredScopeParam(scope)}`;
};

/** A tsquery as one bound text parameter; `prefix` is the scope prefix of the full vector. */
export const structuredTsQueryParam = (node: TsQueryNode, prefix = ''): SQL =>
  sql`${renderTsQuery(node, prefix)}::tsquery`;

/**
 * A query as SQL over atoms: `and`, `or` and the constants of its normal form combine, and every
 * other node (a lexeme, a phrase, an exclusion) is one `atom`. Used where one physical vector does
 * not hold the whole logical vector the query is about.
 */
export const structuredTsQuerySql = (node: TsQueryNode, atom: (node: TsQueryNode) => SQL): SQL => {
  const combine = (current: TsQueryNode): SQL => {
    if (current.kind === KIND_TRUE || current.kind === KIND_FALSE) {
      return current.kind === KIND_TRUE ? SQL_TRUE : SQL_FALSE;
    }
    if (current.kind === 'and' || current.kind === KIND_OR) {
      const items = current.items.map(combine);
      return current.kind === 'and' ? structuredSqlAll(items) : structuredSqlAny(items);
    }
    return atom(current);
  };
  return combine(simplifyTsQuery(node));
};

/* Caller view of stored vectors ------------------------------------------------------------- */

/**
 * The caller columns of a population row: `hidden` (the mask) and `weights` (the visible classes
 * as `"char"[]`). Absent when no unit can hide a weight class.
 */
export interface StructuredCallerColumns {
  readonly hidden: SQL;
  readonly weights: SQL;
}

/** A weight class as the SQL text literal `ts_filter` takes. */
const quoteClass = (weight: string): string => ["'", weight.toLowerCase(), "'"].join('');

/** The visible weight classes of a hidden mask, as the `"char"[]` `ts_filter` takes. */
export const structuredVisibleWeightsSql = (hidden: SQL): SQL => {
  const classes = Object.entries(STRUCTURED_HIDDEN_CLASS_BITS).map(
    ([weight, bit]) =>
      sql`case when ${hidden} & ${structuredSqlInteger(bit)} = 0 then ${sql.raw(quoteClass(weight))} end`,
  );
  return sql`array_remove(array[${structuredSqlList(classes)}], null)::"char"[]`;
};

/** The caller columns of a relation that carries the `hidden` mask; none when all weights are visible. */
export const structuredCallerColumns = (
  plan: Pick<StructuredSqlPlan, 'visibility'>,
  alias: string,
): StructuredCallerColumns | undefined => {
  if (plan.visibility === undefined || !plan.visibility.units.some((unit) => unit.hiddenWeightClasses.length > 0)) {
    return undefined;
  }
  const hidden = structuredSqlColumn(alias, 'hidden');
  return { hidden, weights: structuredVisibleWeightsSql(hidden) };
};

/** A stored vector as the caller sees it: without the positions of hidden weight classes. */
export const structuredCallerVectorSql = (vector: SQL, caller: StructuredCallerColumns | undefined): SQL =>
  caller === undefined
    ? vector
    : sql`(case when ${caller.hidden} & ${structuredSqlInteger(STRUCTURED_HIDDEN_TEXT_BITS)} = 0 then ${vector} else ts_filter(${vector}, ${caller.weights}) end)`;

/*
 * Text probes. A text condition is decided by probes: one tsquery on one logical vector of a row
 * (the full or short vector of an entry, the own vector of a member) in one mode: on the vector as
 * the caller sees it, on the stored vector, or on its positionless lexemes. All probes of one target
 * are evaluated in one pass over the physical vectors of its logical vector (the row vector, or the
 * segments), a lateral relation whose `held` column lists the ordinals of the probes that hold in
 * some physical vector; every condition on the target is an expression over `held`. A statement
 * therefore has one subquery and one tsquery array parameter per target, whatever the number of
 * query parts, slots, levels, weight classes and caller variants it decides.
 */

const PROBE_VIEW = 0;
const PROBE_STORED = 1;
const PROBE_POSITIONLESS = 2;
type ProbeMode = typeof PROBE_POSITIONLESS | typeof PROBE_STORED | typeof PROBE_VIEW;

const ALL_WEIGHTS = sql.raw(`'{a,b,c,d}'::"char"[]`);
const FIRST_MEMBER = sql`0`;
/** Positionless in the full vector: the member-level lexemes and the facet markers. */
const FULL_STRIPPED: readonly string[] = [...STRUCTURED_MEMBER_LEXEME_NAMESPACES, STRUCTURED_LEXEME_FACET];
const NOTHING_STRIPPED: readonly string[] = [];

/** A tsquery array as one bound text parameter. */
const structuredTsQueryArray = (texts: readonly string[]): SQL => sql`${structuredTextArrayLiteral(texts)}::tsquery[]`;

/** One logical vector, as a relation of its physical vectors: columns `stored` and `segment` (a segment, not the row vector). */
export interface StructuredTextTarget {
  /** Alias of the lateral relation that holds `held`. */
  readonly alias: string;
  /** Absent where nothing is hidden. */
  readonly caller?: StructuredCallerColumns;
  /** Scope prefix of the vector's lexemes (the full vector), else empty. */
  readonly prefix: string;
  readonly rows: SQL;
  /** The namespaces whose lexemes are positionless (stripped) in this logical vector. */
  readonly stripped: readonly string[];
}

/** The probes of one target: conditions over its `held` column and the lateral pass that computes it. */
export interface StructuredTextProbes {
  /** Whether a query holds on the logical vector as the caller sees it. */
  readonly holds: (node: TsQueryNode) => SQL;
  /** ` cross join lateral (…) <alias>` evaluating every probe asked for so far; empty when none was. */
  readonly lateral: () => SQL;
  /** Whether a query holds on the stored logical vector, positionless lexemes included. */
  readonly storedHolds: (node: TsQueryNode) => SQL;
}

/**
 * The physical vectors of one logical vector of a row: the row vector `inline`, or the segments of
 * `kind` and member ordinal `member` of entry `entry` when the row is segmented.
 */
export const structuredVectorRowsSql = (vector: {
  readonly entry: SQL;
  readonly inline: SQL;
  readonly kind: number;
  readonly member: SQL;
  readonly segmented: SQL;
}): SQL =>
  sql`select s.lexemes as stored, true as segment from ${searchStructuredTextSegments} s where ${vector.segmented} and s.entry_id = ${vector.entry} and s.vector_kind = ${structuredSqlInteger(vector.kind)} and s.member_ordinal = ${vector.member} union all select ${vector.inline}, false where not ${vector.segmented}`;

/**
 * The own vectors of every member of entry `entry` with text, while `when` holds: each member's row
 * vector, or its segments.
 */
export const structuredMemberVectorRowsSql = (entry: SQL, when: SQL): SQL =>
  sql`select s.lexemes as stored, true as segment from ${searchStructuredMembers} w join ${searchStructuredTextSegments} s on s.entry_id = w.entry_id and s.vector_kind = ${structuredSqlInteger(STRUCTURED_VECTOR_MEMBER)} and s.member_ordinal = w.ordinal where ${when} and w.entry_id = ${entry} and w.segmented union all select w.lexemes, false from ${searchStructuredMembers} w where ${when} and w.entry_id = ${entry} and not w.segmented`;

/** Whether a lexeme operand can match a lexeme of a stripped namespace of the target. */
const strippable = (target: StructuredTextTarget, { prefix, text }: TsQueryLexemeNode): boolean =>
  target.stripped.some((namespace) => text.startsWith(namespace) || (prefix && namespace.startsWith(text)));

/** The lexeme operands whose own positions a positional node needs: not its excluded lexemes. */
const positionedOperands = (node: TsQueryNode): readonly TsQueryLexemeNode[] => {
  if (node.kind === KIND_LEXEME) {
    return [node];
  }
  if (node.kind === KIND_EXCEPT) {
    return [node.item];
  }
  return 'items' in node ? node.items.flatMap(positionedOperands) : [];
};

/** Some of the operands, without weights: a probe of the positionless lexemes. */
const bareOperands = (operands: readonly TsQueryLexemeNode[]): TsQueryNode => ({
  items: operands.map(({ prefix, text }): TsQueryLexemeNode => ({ kind: KIND_LEXEME, prefix, text })),
  kind: KIND_OR,
});

/**
 * The probes of `target`. The answer is `evaluateCoreSearchSegmentedQuery`'s: `and`, `or` and the
 * constants combine across physical vectors and every other node is one probe that holds in some
 * physical vector. On the row vector a positional node (phrase, exclusion) holds as PostgreSQL
 * decides it; on segments it holds on the real positions of one segment (consecutive segments
 * overlap by the longest legal phrase), unless an operand whose positions it needs matches a
 * positionless lexeme, or one of its exclusions is undecidable on the logical vector (its item
 * holds anywhere while an excluded lexeme is positionless). The positionless parts are probes of
 * the actual operands on the positionless lexemes of a segment, made only where the operand's
 * namespace can be stripped in this vector; a row vector has none.
 */
export const structuredTextProbes = (target: StructuredTextTarget): StructuredTextProbes => {
  const probes: { readonly mode: ProbeMode; readonly text: string }[] = [];
  const ordinals = new Map<string, number>();
  const held = sql.raw(`${target.alias}.held`);
  const probe = (mode: ProbeMode, node: TsQueryNode): SQL => {
    const text = renderTsQuery(node, target.prefix);
    const key = [mode, text].join(ARRAY_SEPARATOR);
    const ordinal = ordinals.get(key) ?? probes.push({ mode, text });
    ordinals.set(key, ordinal);
    return sql`(${structuredSqlInteger(ordinal)} = any(${held}))`;
  };
  const positional = (node: TsQueryNode): SQL => {
    const undecided = positionedOperands(node).filter((operand) => strippable(target, operand));
    const undecidable = [
      ...(undecided.length === 0 ? [] : [probe(PROBE_POSITIONLESS, bareOperands(undecided))]),
      ...tsQueryExclusions(node).flatMap(({ excluded, item }) => {
        const stripped = excluded.filter((operand) => strippable(target, operand));
        return stripped.length === 0
          ? []
          : [sql`(${probe(PROBE_POSITIONLESS, bareOperands(stripped))} and ${probe(PROBE_VIEW, item)})`];
      }),
    ];
    const holds = probe(PROBE_VIEW, node);
    return undecidable.length === 0 ? holds : sql`(${holds} and not ${structuredSqlAny(undecidable)})`;
  };
  const lateral = (): SQL => {
    if (probes.length === 0) {
      return sql.empty();
    }
    const view = structuredCallerVectorSql(sql`v.stored`, target.caller);
    const positionless = probes.some(({ mode }) => mode === PROBE_POSITIONLESS)
      ? sql`(case when v.segment then ts_delete(v.stored, tsvector_to_array(ts_filter(v.stored, ${ALL_WEIGHTS}))) end)`
      : sql`null::tsvector`;
    const modes = sql.raw(`'{${probes.map(({ mode }) => mode.toString()).join(ARRAY_SEPARATOR)}}'::integer[]`);
    const matches = sql`(case p.mode when ${structuredSqlInteger(PROBE_VIEW)} then v.view @@ p.query when ${structuredSqlInteger(PROBE_STORED)} then v.stored @@ p.query else v.positionless @@ p.query end)`;
    // Both subqueries stay apart: each vector is fetched and its caller view computed once, not once per
    // probe. A stored vector is usually out of line; `||` with the empty vector leaves its value in memory.
    const vectors = sql`select v.stored, ${view} as view, ${positionless} as positionless from (select v.stored || ''::tsvector as stored, v.segment from (${target.rows}) v offset 0) v offset 0`;
    const matched = sql`select p.ordinal::integer as ordinal from unnest(${structuredTsQueryArray(probes.map(({ text }) => text))}, ${modes}) with ordinality p(query, mode, ordinal) where ${matches} offset 0`;
    return sql` cross join lateral (select coalesce(array_agg(p.ordinal), '{}'::integer[]) as held from (${vectors}) v cross join lateral (${matched}) p) ${sql.raw(target.alias)}`;
  };
  return {
    holds: (node) =>
      structuredTsQuerySql(node, (atom) =>
        atom.kind === KIND_PHRASE || atom.kind === KIND_EXCEPT ? positional(atom) : probe(PROBE_VIEW, atom),
      ),
    lateral,
    storedHolds: (node) => probe(PROBE_STORED, node),
  };
};

/** The full-vector target of entry row `entry` (scope prefix, positionless member lexemes and markers). */
export const structuredFullTextTarget = (
  scope: StructuredSqlScope,
  entry: string,
  caller: StructuredCallerColumns | undefined,
  alias: string,
): StructuredTextTarget => {
  const row = sql.raw(entry);
  const rows = structuredVectorRowsSql({
    entry: sql`${row}.entry_id`,
    inline: sql`${row}.lex_full`,
    kind: STRUCTURED_VECTOR_FULL,
    member: FIRST_MEMBER,
    segmented: sql`${row}.segmented`,
  });
  const target = { alias, prefix: structuredScopePrefix(scope.scopeId), rows, stripped: FULL_STRIPPED };
  return caller === undefined ? target : { ...target, caller };
};

/** The short-vector target (weight classes A to C) of entry row `entry`. */
export const structuredShortTextTarget = (
  entry: string,
  caller: StructuredCallerColumns | undefined,
  alias: string,
): StructuredTextTarget => {
  const row = sql.raw(entry);
  const rows = structuredVectorRowsSql({
    entry: sql`${row}.entry_id`,
    inline: sql`${row}.lex_short`,
    kind: STRUCTURED_VECTOR_SHORT,
    member: FIRST_MEMBER,
    segmented: sql`${row}.segmented`,
  });
  const target = { alias, prefix: '', rows, stripped: NOTHING_STRIPPED };
  return caller === undefined ? target : { ...target, caller };
};

/** The own-text target of member row `member` (a `search_structured_members` alias). */
export const structuredMemberTextTarget = (
  member: string,
  caller: StructuredCallerColumns | undefined,
  alias: string,
): StructuredTextTarget => {
  const row = sql.raw(member);
  const rows = structuredVectorRowsSql({
    entry: sql`${row}.entry_id`,
    inline: sql`${row}.lexemes`,
    kind: STRUCTURED_VECTOR_MEMBER,
    member: sql`${row}.ordinal`,
    segmented: sql`${row}.segmented`,
  });
  const target = { alias, prefix: '', rows, stripped: NOTHING_STRIPPED };
  return caller === undefined ? target : { ...target, caller };
};

/**
 * The target of the own texts of all members of entry `entry` together, read while `when` holds: a
 * query part holds when it holds on some member's text.
 */
export const structuredSomeMemberTextTarget = (
  entry: SQL,
  when: SQL,
  caller: StructuredCallerColumns | undefined,
  alias: string,
): StructuredTextTarget => {
  const target = { alias, prefix: '', rows: structuredMemberVectorRowsSql(entry, when), stripped: NOTHING_STRIPPED };
  return caller === undefined ? target : { ...target, caller };
};

/** The facet markers of value ids as one stored-vector probe: some member or the product carries the value. */
export const structuredMarkerHoldsSql = (probes: StructuredTextProbes, markers: TsQueryNode): SQL =>
  // Markers are positionless: never read through the caller filter, which drops positionless lexemes.
  probes.storedHolds(markers);

/* The visible population ---------------------------------------------------------------------- */

/*
 * Core Access compares holder, team and legal entity identifiers as exact strings, and every
 * stored staff identifier is a canonical lowercase UUID. An operand outside that domain (another
 * spelling, a malformed or foreign identifier) can never equal a stored one, so it is dropped
 * before anything is bound: it is never coerced by a PostgreSQL `uuid` cast into equality with a
 * stored identifier, and a condition left without an operand is false, never omitted. A record key
 * operand PostgreSQL cannot store can never equal a stored record key and is dropped the same way.
 */

/** The holder condition on one holder column pair; an operand outside the stored domain is false. */
const holderSql = (holder: Holder, kind: SQL, id: SQL): SQL => {
  const [tag, holderId] = Match.value(holder).pipe(
    Match.tags({
      Agent: ({ agentId }): readonly [string, string] => ['Agent', agentId],
      Principal: ({ principalId }): readonly [string, string] => ['Principal', principalId],
    }),
    Match.exhaustive,
  );
  return isCoreSearchStaffCanonicalUuid(holderId)
    ? sql`(${kind} = ${tag}::text and ${id} = ${holderId}::uuid)`
    : SQL_FALSE;
};

/** The operands of a condition that can equal a stored identifier, once each. */
const canonicalIds = (ids: readonly string[]): readonly string[] =>
  [...new Set(ids)].filter(isCoreSearchStaffCanonicalUuid);

const recordKeysSql = (recordKeys: readonly string[]): SQL => {
  const storable = [...new Set(recordKeys)].filter(isCoreSearchPostgresText);
  return storable.length === 0 ? SQL_FALSE : sql`e.record_key = any(${structuredTextArray(storable)})`;
};

const teamsSql = (teamIds: readonly string[]): SQL => {
  const teams = canonicalIds(teamIds);
  return teams.length === 0 ? SQL_FALSE : sql`e.team_ids && ${structuredUuidArray(teams)}`;
};

/** One condition on the list-access columns of entry `e`; an absent column never matches. */
const listConditionSql = (condition: ListAccessCondition): SQL =>
  Match.value(condition).pipe(
    Match.tags({
      AllInScope: () => SQL_TRUE,
      AmountWithinCeiling: ({ ceiling }) =>
        sql`(e.amount_currency = ${ceiling.currency}::text and e.amount_minor >= 0 and e.amount_minor <= ${ceiling.limitMinor}::bigint)`,
      AssignedTo: ({ holder }) => holderSql(holder, sql`e.assigned_kind`, sql`e.assigned_id`),
      EntrustedTo: ({ holder }) => holderSql(holder, sql`e.entrusted_kind`, sql`e.entrusted_id`),
      RecordKeyIn: ({ recordKeys }) => recordKeysSql(recordKeys),
      TeamMemberOf: ({ teamIds }) => teamsSql(teamIds),
    }),
    Match.exhaustive,
  );

/**
 * The predicate on entry `e`, equivalent to `evaluateListAccessPredicate`: every group, any clause
 * of a group, every condition of a clause; no groups is every row.
 */
const listAccessSql = (predicate: ListAccessPredicate): SQL =>
  structuredSqlAll(
    predicate.groups.map((group) =>
      structuredSqlAny(group.clauses.map((clause) => structuredSqlAll(clause.conditions.map(listConditionSql)))),
    ),
  );

/** Unit `u` is the authorized unit's identity. */
const unitIdentitySql = (unit: CoreSearchStaffUnitInput): SQL =>
  sql`(u.source_module_key = ${unit.moduleId}::text and u.source_resource_type = ${unit.resourceType}::text and u.writer_module_key = ${unit.writerModuleKey}::text)`;

/**
 * The company coverage of an authorized unit on entry `e`: a legal entity among its companies, or
 * no legal entity when the unit is admitted tenant-wide. No coverage admits nothing.
 */
const coverageSql = (unit: StructuredSqlAuthorizedUnit): SQL => {
  const legalEntities = canonicalIds(unit.legalEntityIds);
  return structuredSqlAny([
    ...(legalEntities.length === 0 ? [] : [sql`e.legal_entity_id = any(${structuredUuidArray(legalEntities)})`]),
    ...(unit.tenantWide ? [sql`e.legal_entity_id is null`] : []),
  ]);
};

/**
 * The owner's visibility of entry `e` of an owner-checked unit: its record is one the owner's function
 * names for the principal, evaluated once per statement (an uncorrelated init plan) in the statement's
 * snapshot. A name outside the function grammar admits nothing.
 */
const ownerVisibleSql = ({ principalId, sqlFunction }: NonNullable<StructuredSqlAuthorizedUnit['owner']>): SQL => {
  if (!CORE_SEARCH_STAFF_OWNER_FUNCTION_PATTERN.test(sqlFunction)) {
    return SQL_FALSE;
  }
  const [schema = '', name = ''] = sqlFunction.split('.');
  return sql`e.resource_id = any(array(select f.record_id from ${sql.identifier(schema)}.${sql.identifier(name)}(${principalId}::uuid) f(record_id)))`;
};

/**
 * Authorized unit `unit` admits entry `e` of unit `u`: the same identity registered under exactly
 * the registration the decision was taken under (`coreSearchStaffRegisteredAuthorization`), the
 * company coverage, the row predicate and, for an owner-checked unit, the owner's visibility function.
 * A unit without company coverage admits nothing.
 */
const admitsSql = (unit: StructuredSqlAuthorizedUnit): SQL =>
  structuredSqlAll([
    unitIdentitySql(unit.unit),
    sql`u.registration_fingerprint = ${unit.registrationFingerprint}::text`,
    coverageSql(unit),
    listAccessSql(unit.predicate),
    ...(unit.owner === undefined ? [] : [ownerVisibleSql(unit.owner)]),
  ]);

/** The hidden mask of one authorized unit. */
export const structuredHiddenMask = (unit: Pick<StructuredSqlAuthorizedUnit, 'hiddenTitle' | 'hiddenWeightClasses'>) =>
  // Distinct powers of two: their sum is their union.
  [...new Set(unit.hiddenWeightClasses)].reduce(
    (mask, weight) => mask + STRUCTURED_HIDDEN_CLASS_BITS[weight],
    unit.hiddenTitle ? STRUCTURED_HIDDEN_TITLE_BIT : 0,
  );

/**
 * The rows the caller may see, as `from` and `where` fragments over entry `e` (and unit `u` of a
 * staff corpus), with the caller columns: `hidden` (mask of what every admitting unit hides, 0 in
 * a public slice), `unit_key`, `module_key` and `resource_type` (null in a public slice).
 */
export interface StructuredPopulationSql {
  readonly columns: SQL;
  readonly from: SQL;
  readonly where: SQL;
}

/**
 * The public resource index is unique on (tenant, scope, resource). With distinct published IDs,
 * equal cardinality and membership of every entry prove equality. Read one extra key to detect
 * an oversized corpus; neither unapproved ids nor document values leave the database.
 */
export const structuredPublicResourcesStatement = (
  scope: StructuredSqlScope,
  publishedResourceIds: readonly string[],
  resourceIds: readonly string[],
): SQL =>
  sql`select count(*) = ${publishedResourceIds.length}::integer and bool_and(resource_id collate "C" = any(${structuredTextArray(publishedResourceIds)})) as approved,
             coalesce(jsonb_agg(entry_id) filter (where resource_id collate "C" = any(${structuredTextArray(resourceIds)})), '[]'::jsonb) as approved_ids
      from (select e.resource_id, e.entry_id from ${searchStructuredEntries} e
            where ${structuredScopePredicate(scope, 'e')} and e.unit_id is null
            limit ${publishedResourceIds.length + 1}::integer) corpus`;

const populationIds = (scope: StructuredSqlScope, requested?: readonly string[]): readonly string[] | undefined => {
  if (scope.approvedEntryIds === undefined) {
    return requested;
  }
  const approved = new Set(scope.approvedEntryIds);
  return requested === undefined ? [...approved] : [...new Set(requested)].filter((id) => approved.has(id));
};

/**
 * A public entry `e` whose every required resource id has an entry of the page's scope `page`, one of its approved
 * entries under a read constraint; an entry that requires none holds.
 */
const requirementsHeldSql = (page: StructuredSqlScope): SQL => {
  const approved =
    page.approvedEntryIds === undefined
      ? sql.empty()
      : sql` and pe.entry_id = any(${structuredUuidArray(page.approvedEntryIds)})`;
  return sql` and not exists (select 1 from unnest(e.required_resource_ids) r(resource_id) where not exists (select 1 from ${searchStructuredEntries} pe where ${structuredScopePredicate(page, 'pe')} and pe.unit_id is null and pe.resource_id = r.resource_id${approved}))`;
};

/**
 * A public entry `e` that requires none of the `withheld` resource ids; an entry that requires none (a null array)
 * holds.
 */
const requirementsNotWithheldSql = (withheld: readonly string[]): SQL =>
  sql` and (e.required_resource_ids is null or not (e.required_resource_ids && ${structuredTextArray(withheld)}))`;

/** What a group read that requires page entries keeps: requirements `requiredIn` holds, none of them withheld. */
const groupRequirementsSql = ({ requiredIn, withheld }: Pick<StructuredSqlPlan, 'requiredIn' | 'withheld'>): SQL => {
  if (requiredIn === undefined) {
    return sql.empty();
  }
  const held = requirementsHeldSql(requiredIn);
  return withheld === undefined ? held : sql`${held}${requirementsNotWithheldSql(withheld)}`;
};

/**
 * The visible population of the scope, restricted by `restriction` (a condition on `e`). A staff
 * entry is visible when it is in the serving epoch of its unit and an authorized unit of the same
 * identity, taken under the unit's current registration, covers its legal entity (or its absence)
 * and admits its list-access columns; an entry of a unit no authorization names, of an
 * unregistered or re-registered unit or of another epoch is not. A group read that requires page
 * entries (`requiredIn`) sees only the public entries whose requirements the page's scope holds and
 * that require none of the resource ids it withholds (`withheld`).
 */
export const structuredPopulationSql = (
  plan: Pick<StructuredSqlPlan, 'requiredIn' | 'scope' | 'visibility' | 'withheld'>,
  restriction: SQL,
  requested?: readonly string[],
): StructuredPopulationSql => {
  const { scope, visibility } = plan;
  const entryIds = populationIds(scope, requested);
  const entries =
    entryIds === undefined
      ? sql`${searchStructuredEntries} e`
      : sql`unnest(${structuredUuidArray(entryIds)}) p(entry_id) cross join lateral (select e.* from ${searchStructuredEntries} e where e.entry_id = p.entry_id and ${structuredScopePredicate(scope, 'e')} offset 0) e`;
  const inScope = entryIds === undefined ? structuredScopePredicate(scope, 'e') : SQL_TRUE;
  if (visibility === undefined) {
    return {
      columns: sql`0 as hidden, null::text as unit_key, null::text as module_key, null::text as resource_type`,
      from: entries,
      where: sql`${inScope} and e.unit_id is null and ${restriction}${groupRequirementsSql(plan)}`,
    };
  }
  const { units } = visibility;
  const hidden = units.flatMap((unit) => {
    const bits = structuredHiddenMask(unit);
    return bits === 0 ? [] : [sql`(case when ${admitsSql(unit)} then ${structuredSqlInteger(bits)} else 0 end)`];
  });
  const unitKeys = units.map((unit) => sql`when ${unitIdentitySql(unit.unit)} then ${unit.unitKey}::text`);
  const mask = hidden.length === 0 ? SQL_ZERO : sql.join(hidden, SQL_BIT_OR);
  const unitKey = unitKeys.length === 0 ? SQL_NULL_TEXT : sql`(case ${sql.join(unitKeys, SQL_SPACE)} end)`;
  return {
    columns: sql`${mask} as hidden, ${unitKey} as unit_key, u.source_module_key as module_key, u.source_resource_type as resource_type`,
    from: sql`${entries} join ${searchStructuredUnits} u on u.tenant_id = e.tenant_id and u.scope_id = e.scope_id and u.unit_id = e.unit_id and u.serving_epoch = e.unit_epoch`,
    where: sql`${inScope} and e.unit_id is not null and (e.expires_at is null or e.expires_at > statement_timestamp()) and ${structuredSqlAny(units.map(admitsSql))} and ${restriction}`,
  };
};

/**
 * The units of a staff corpus scope with their registration and serving epoch. Columns:
 * `source_module_key, source_resource_type, writer_module_key, registration_fingerprint,
 * serving_epoch` (decimal text).
 */
export const structuredStaffUnitsStatement = (scope: StructuredSqlScope): SQL =>
  sql`select u.source_module_key, u.source_resource_type, u.writer_module_key, u.registration_fingerprint, u.serving_epoch::text as serving_epoch from ${searchStructuredUnits} u where ${structuredScopePredicate(scope, 'u')}`;

/* Exact codes and the candidate superset -------------------------------------------------------- */

/** Whether code row `alias` equals one of the probes. */
export const structuredCodeExactSql = (alias: string, probes: readonly string[]): SQL =>
  sql`${sql.raw(alias)}.code_value = any(${structuredTextArray(probes)})`;

/**
 * Whether code row `alias` starts with one of the prefixes: one range of the folded value per
 * prefix, each a bounded scan of `core_search_structured_codes_prefix_idx`.
 */
export const structuredCodePrefixSql = (alias: string, prefixes: readonly StructuredCodePrefixRange[]): SQL => {
  const folded = sql.raw(STRUCTURED_CODE_FOLD_SQL(`${alias}.code_value`));
  return structuredSqlAny(
    prefixes.map(({ from, to }) =>
      to === undefined
        ? sql`${folded} >= ${from}::text`
        : sql`(${folded} >= ${from}::text and ${folded} < ${to}::text)`,
    ),
  );
};

/**
 * The code probe: the probed codes of the scope on the covering btree index and, with prefixes,
 * the codes a probe starts on the prefix index, grouped per entry and member ordinal (null =
 * product-level code): whether a current and whether a historical code equals a probe, and
 * whether a code starts with one. Columns: `entry_id, member_ordinal, cur, hist, pre`.
 */
export const structuredCodeProbesSql = (
  scope: StructuredSqlScope,
  codes: NonNullable<CompiledStructuredQuery['codes']>,
  requested?: readonly string[],
): SQL => {
  const exact = structuredCodeExactSql('k', codes.probes);
  const scoped = structuredScopePredicate(scope, 'k');
  const ids = populationIds(scope, requested);
  const where = ids === undefined ? scoped : sql`${scoped} and k.entry_id = any(${structuredUuidArray(ids)})`;
  if (codes.prefixes.length === 0) {
    return sql`select k.entry_id, k.member_ordinal, bool_or(k.state = 'current') as cur, bool_or(k.state = 'historical') as hist, false as pre from ${searchStructuredCodes} k where ${where} and ${exact} group by k.entry_id, k.member_ordinal`;
  }
  const prefix = structuredCodePrefixSql('k', codes.prefixes);
  return sql`select k.entry_id, k.member_ordinal, bool_or(k.state = 'current' and ${exact}) as cur, bool_or(k.state = 'historical' and ${exact}) as hist, bool_or(${prefix}) as pre from ${searchStructuredCodes} k where ${where} and (${exact} or ${prefix}) group by k.entry_id, k.member_ordinal`;
};

/**
 * The segmented entries that can satisfy `query` (column `entry_id`), a superset planned from the
 * query itself: `and` and phrases intersect, `or` unites, over the segment lookups of single
 * lexemes. Lexemes of one `and` may lie in different segments; nothing requires them to share one.
 * The lookups are one relation over one tsquery array, whatever the number of query parts.
 */
const segmentedCandidatesSql = (scope: StructuredSqlScope, query: TsQueryNode): SQL | undefined => {
  const prefix = structuredScopePrefix(scope.scopeId);
  const lookups: string[] = [];
  const planned = planTsQuerySegments<SQL>(query, {
    intersect: (sets) => sql`(${sql.join([...sets], SQL_INTERSECT)})`,
    lookup: (lexemes) => {
      const ordinal = lookups.push(renderTsQuery(lexemes, prefix));
      return sql`(select l.entry_id from lookup l where l.ordinal = ${structuredSqlInteger(ordinal)})`;
    },
    unite: (sets) => sql`(${sql.join([...sets], SQL_UNION)})`,
  });
  if (planned.kind === 'none') {
    return undefined;
  }
  if (planned.kind === 'all') {
    return sql`select g.entry_id from ${searchStructuredEntries} g where ${structuredScopePredicate(scope, 'g')} and g.segmented`;
  }
  const lookup = sql`select l.ordinal::integer as ordinal, c.entry_id from unnest(${structuredTsQueryArray(lookups)}) with ordinality l(query, ordinal) cross join lateral core.search_structured_segment_candidates(${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, l.query) c`;
  return sql`(with lookup as (${lookup}) select x.entry_id from ${planned.set} x)`;
};

/**
 * The candidate entries of a read (column `entry_id`), a superset of the hits: the GIN lookup of
 * the finalized candidate query (`finalizeStructuredPrefilter`: the lexical prefilter and the
 * mandatory facet marker groups, or the marker groups alone in a filtered browse) through the
 * definer routine over the entries whose full vector fits one row; the segmented entries planned
 * from the same query; and, as independent alternatives, the entries carrying a probed code (from
 * the `code` relation). Undefined when the visible population is the candidate set (a browse
 * without mandatory markers). A candidate query that is constantly false skips the lookups.
 */
export const structuredCandidatesSql = (
  plan: Pick<StructuredSqlPlan, 'compiled' | 'prefilter' | 'scope'>,
): SQL | undefined => {
  const { compiled, prefilter, scope } = plan;
  if (scope.approvedEntryIds !== undefined) {
    return undefined;
  }
  const prefix = structuredScopePrefix(scope.scopeId);
  const parts: SQL[] = [];
  if (prefilter !== undefined && simplifyTsQuery(prefilter).kind !== KIND_FALSE) {
    parts.push(
      sql`select c.entry_id from core.search_structured_candidates(${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, ${structuredTsQueryParam(prefilter, prefix)}) c`,
    );
    const segmented = segmentedCandidatesSql(scope, prefilter);
    if (segmented !== undefined) {
      parts.push(segmented);
    }
  }
  if (compiled.codes !== undefined) {
    parts.push(sql`select k.entry_id from code k`);
  }
  if (parts.length > 0) {
    return sql.join(parts, SQL_UNION);
  }
  return prefilter === undefined ? undefined : sql`select null::uuid as entry_id where false`;
};

/* Typo statistics and the dictionary ------------------------------------------------------------ */

/**
 * Symmetric-delete lookup of `TypoCandidateSource` in a public slice: every term of the scope with
 * a positive document frequency that shares one of the delete keys. Columns: `term, doc_frequency`.
 */
export const structuredTypoLookupStatement = (scope: StructuredSqlScope, keys: readonly bigint[]): SQL => {
  if (scope.approvedEntryIds !== undefined) {
    const population = structuredPopulationSql({ scope }, SQL_TRUE);
    const frequencies = sql`select x.term_id, count(distinct e.entry_id)::integer as doc_frequency from ${population.from} cross join lateral unnest(e.typo_term_ids) x(term_id) where ${population.where} group by x.term_id`;
    return sql`select t.term, f.doc_frequency from (${frequencies}) f join ${searchStructuredTypoTerms} t on ${structuredScopePredicate(scope, 't')} and t.term_id = f.term_id where t.delete_keys && ${structuredBigintArray(keys)}`;
  }
  return sql`select t.term, t.doc_frequency from core.search_structured_typo_lookup(${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, ${structuredBigintArray(keys)}) t`;
};

/** The typo probe keys of one group unit's public scope, and the unit's index among the read's groups. */
export interface StructuredGroupTypoLookup {
  readonly keys: readonly bigint[];
  readonly ordinal: number;
  readonly scope: StructuredSqlScope;
}

/**
 * The typo lookups of the group units of one read as one statement: each public scope's dictionary terms sharing
 * one of its keys, with their slice frequency (`structuredTypoLookupStatement` without a constraint). Columns:
 * `ordinal`, `term`, `doc_frequency`.
 */
export const structuredGroupTypoLookupStatement = (lookups: readonly StructuredGroupTypoLookup[]): SQL =>
  sql.join(
    lookups.map(
      ({ keys, ordinal, scope }) =>
        sql`select ${ordinal}::integer as ordinal, t.term, t.doc_frequency from core.search_structured_typo_lookup(${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, ${structuredBigintArray(keys)}) t`,
    ),
    sql` union all `,
  );

/**
 * Whether lexeme `lexeme` has a position of a visible weight class inside the span of a role of
 * `typoRoles` (indexes of `profile.roles`) on one vector, as `structuredRoleSpanTriples` lays the
 * spans out; `base` shifts the physical positions of a segment to logical ones.
 */
const lexemeInRolesSql = (vector: SQL, spans: SQL, base: SQL, lexeme: SQL, typoRoles: SQL): SQL =>
  sql`exists (select 1 from unnest(${vector}) x cross join lateral unnest(x.positions) y(position) cross join lateral generate_series(1, coalesce(cardinality(${spans}), 0) / 3) g(span) where x.lexeme = ${lexeme} and ${spans}[3 * g.span - 2] = any(${typoRoles}) and ${base} + y.position between ${spans}[3 * g.span - 1] and ${spans}[3 * g.span])`;

/** A tsquery of one lexeme given as SQL text, quoted as `renderTsQuery` quotes a lexeme. */
const lexemeQuerySql = (text: SQL): SQL =>
  sql`(chr(39) || replace(replace(${text}, chr(92), chr(92) || chr(92)), chr(39), chr(39) || chr(39)) || chr(39))::tsquery`;

/**
 * `TypoStaffCandidateSource.lookupTerms`: every term of the staff scope dictionary sharing one of
 * the delete keys, without a frequency and uncut. Nothing of any entry is read. Column: `term`.
 */
export const structuredStaffTypoTermsStatement = (scope: StructuredSqlScope, keys: readonly bigint[]): SQL =>
  sql`select t.term from core.search_structured_typo_lookup(${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, ${structuredBigintArray(keys)}) t`;

const typoVisibilitySql = (prefix: string, typoRoles: readonly number[], weights: SQL): SQL => {
  const roles = structuredIntegerArray(typoRoles);
  const documentLexeme = sql`${prefix}::text || r.member_lexeme`;
  const segmentLexemes = sql`ts_filter(s.lexemes, ${weights})`;
  const documentSegment = lexemeInRolesSql(segmentLexemes, sql`v.role_spans`, SEGMENT_BASE, documentLexeme, roles);
  const documentRow = lexemeInRolesSql(
    sql`ts_filter(v.lex_full, ${weights})`,
    sql`v.role_spans`,
    SQL_ZERO,
    documentLexeme,
    roles,
  );
  const memberSegment = lexemeInRolesSql(segmentLexemes, sql`m.role_spans`, SEGMENT_BASE, MEMBER_LEXEME, roles);
  const memberRow = lexemeInRolesSql(
    sql`ts_filter(m.lexemes, ${weights})`,
    sql`m.role_spans`,
    SQL_ZERO,
    MEMBER_LEXEME,
    roles,
  );
  const documentPresent = sql`(case when v.segmented then exists (select 1 from ${searchStructuredTextSegments} s where s.entry_id = v.entry_id and s.vector_kind = ${structuredSqlInteger(STRUCTURED_VECTOR_FULL)} and s.member_ordinal = 0 and ${documentSegment}) else ${documentRow} end)`;
  const memberPresent = sql`exists (select 1 from ${searchStructuredMembers} m where m.entry_id = v.entry_id and (case when m.segmented then exists (select 1 from ${searchStructuredTextSegments} s where s.entry_id = m.entry_id and s.vector_kind = ${structuredSqlInteger(STRUCTURED_VECTOR_MEMBER)} and s.member_ordinal = m.ordinal and ${memberSegment}) else ${memberRow} end))`;
  return sql` and (v.hidden & ${structuredSqlInteger(STRUCTURED_HIDDEN_TEXT_BITS)} = 0 or ${documentPresent} or ${memberPresent})`;
};

/**
 * `TypoStaffCandidateSource.countVisible` as one statement: the document frequency of each of the
 * named (verified) terms over the caller-visible population as the caller sees it; no other term
 * is counted. A visible entry counts when the term is one of its typo terms and, where the
 * admitting units hide weight classes, the term still occurs in a visible position of a
 * typo-enabled role (`coreSearchStaffCallerDocument`). The entries that contain the term are found
 * through the GIN lookups of `t:<term> | u:<term>`. Only terms with a positive frequency are
 * returned; a term only hidden entries carry is absent. Columns: `term, doc_frequency`.
 */
export const structuredStaffTypoFrequencyStatement = (
  plan: Pick<StructuredSqlPlan, 'scope' | 'visibility'>,
  terms: readonly string[],
  typoRoles: readonly number[],
): SQL => {
  const { scope } = plan;
  const prefix = structuredScopePrefix(scope.scopeId);
  const tenant = structuredTenantParam(scope);
  const scopeId = structuredScopeParam(scope);
  const population = structuredPopulationSql(plan, sql`e.entry_id = c.entry_id`);
  const caller = structuredCallerColumns(plan, 'v');
  const visible = caller === undefined ? sql.empty() : typoVisibilitySql(prefix, typoRoles, caller.weights);
  const documentTerm = lexemeQuerySql(sql`${prefix}::text || ${STRUCTURED_LEXEME_SURFACE}::text || w.term`);
  const memberTerm = lexemeQuerySql(sql`${prefix}::text || ${STRUCTURED_LEXEME_MEMBER_SURFACE}::text || w.term`);
  const query = sql`${documentTerm} || ${memberTerm}`;
  const named = sql`select w.term, w.term_id, ${query} as query, ${STRUCTURED_LEXEME_SURFACE}::text || w.term as member_lexeme from ${searchStructuredTypoTerms} w where ${structuredScopePredicate(scope, 'w')} and w.term = any(${structuredTextArray(terms)})`;
  const containing = sql`select c.entry_id from core.search_structured_candidates(${tenant}, ${scopeId}, r.query) c union select c.entry_id from core.search_structured_segment_candidates(${tenant}, ${scopeId}, r.query) c`;
  const vectors =
    caller === undefined
      ? sql.empty()
      : sql`, e.entry_id, e.segmented, e.lex_full, e.role_spans, ${population.columns}`;
  const entries = sql`select e.typo_term_ids${vectors} from ${population.from} where ${population.where}`;
  return sql`select r.term, count(*)::integer as doc_frequency from (${named}) r cross join lateral (${containing}) c cross join lateral (${entries}) v where v.typo_term_ids @> array[r.term_id]${visible} group by r.term`;
};

/**
 * Which of the term value ids some caller-visible entry carries (its facet marker is in the full
 * vector: the product or some member carries the value), found through the GIN lookups of the
 * markers. A staff read adds to its candidate query only the markers of these values, as the
 * reference evaluator does over the visible population, so values only hidden entries carry never
 * reach the prefilter or its caps. Column: `key_id`.
 */
export const structuredStaffVisibleKeysStatement = (
  plan: Pick<StructuredSqlPlan, 'scope' | 'visibility'>,
  keyIds: readonly number[],
  markerQuery: (keyId: number) => TsQueryNode,
): SQL => {
  const { scope } = plan;
  const prefix = structuredScopePrefix(scope.scopeId);
  const markers = sql`unnest(${structuredIntegerArray(keyIds)}, ${structuredTextArray(keyIds.map((keyId) => renderTsQuery(markerQuery(keyId), prefix)))}) r(key_id, query)`;
  if (scope.approvedEntryIds !== undefined) {
    const bounded = structuredPopulationSql(plan, SQL_TRUE);
    const vectors = structuredFullTextTarget(scope, 'e', undefined, 'v').rows;
    return sql`select r.key_id from ${markers} where exists (select 1 from ${bounded.from} cross join lateral (${vectors}) v where ${bounded.where} and v.stored @@ r.query::tsquery)`;
  }
  const tenant = structuredTenantParam(scope);
  const scopeId = structuredScopeParam(scope);
  const population = structuredPopulationSql(plan, sql`e.entry_id = c.entry_id`);
  const carrying = sql`select c.entry_id from core.search_structured_candidates(${tenant}, ${scopeId}, r.query::tsquery) c union all select c.entry_id from core.search_structured_segment_candidates(${tenant}, ${scopeId}, r.query::tsquery) c`;
  return sql`select r.key_id from ${markers} where exists (select 1 from (${carrying}) c where exists (select 1 from ${population.from} where ${population.where}))`;
};

/** One dictionary key a request names: a term value (`valueKey`) or a numeric facet (`unitKey`). */
export interface StructuredKeyReference {
  readonly facetKey: string;
  readonly unitKey: string;
  readonly valueKey: string;
}

/**
 * Ids of the named dictionary keys of one kind that the scope has allocated. Columns:
 * `key_id, facet_key, value_key, unit_key`. A key without a row is carried by no document of the
 * scope.
 */
export const structuredKeyLookupStatement = (
  scope: StructuredSqlScope,
  kind: typeof STRUCTURED_KEY_KIND_NUMBER | typeof STRUCTURED_KEY_KIND_TERM,
  keys: readonly StructuredKeyReference[],
): SQL =>
  sql`select k.key_id, k.facet_key, k.value_key, k.unit_key from unnest(${structuredTextArray(keys.map(({ facetKey }) => facetKey))}, ${structuredTextArray(keys.map(({ valueKey }) => valueKey))}, ${structuredTextArray(keys.map(({ unitKey }) => unitKey))}) r(facet_key, value_key, unit_key) join ${searchStructuredKeys} k on ${structuredScopePredicate(scope, 'k')} and k.kind = ${structuredSqlInteger(kind)} and k.facet_key = r.facet_key and k.value_key = r.value_key and k.unit_key = r.unit_key`;
