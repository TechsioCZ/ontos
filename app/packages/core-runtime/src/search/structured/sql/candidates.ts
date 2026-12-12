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
 * Population. A public slice reads every entry of its scope; its slice is its visibility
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
 * positionless. The positionless parts are bounded presence probes of the actual operands; no read
 * builds a vector of the positionless lexemes.
 */

/** The tenant and the allocated scope every structured statement is confined to. */
export interface StructuredSqlScope {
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
  readonly scope: StructuredSqlScope;
  /** `structuredValueKey` to the id of the kind 2 key. */
  readonly termKeyIds: ReadonlyMap<string, number>;
  /** Present exactly for a staff corpus read. */
  readonly visibility?: StructuredSqlVisibility;
  readonly window: StructuredPageWindow;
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
 * as `"char"[]`). Absent for a public slice, where nothing is hidden.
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

/** The caller columns of a relation that carries the `hidden` mask; none for a public read. */
export const structuredCallerColumns = (
  plan: Pick<StructuredSqlPlan, 'visibility'>,
  alias: string,
): StructuredCallerColumns | undefined => {
  const hidden = structuredSqlColumn(alias, 'hidden');
  return plan.visibility === undefined ? plan.visibility : { hidden, weights: structuredVisibleWeightsSql(hidden) };
};

/** A stored vector as the caller sees it: without the positions of hidden weight classes. */
export const structuredCallerVectorSql = (vector: SQL, caller: StructuredCallerColumns | undefined): SQL =>
  caller === undefined
    ? vector
    : sql`(case when ${caller.hidden} & ${structuredSqlInteger(STRUCTURED_HIDDEN_TEXT_BITS)} = 0 then ${vector} else ts_filter(${vector}, ${caller.weights}) end)`;

/** Where a query is evaluated on the segments of one entry. */
interface SegmentTarget {
  readonly entry: SQL;
  readonly kind: number;
  /** The vector of segment `s` as it is read: `s.lexemes`, through the caller filter where one applies. */
  readonly lexemes: SQL;
  readonly member: SQL;
  readonly prefix: string;
  /** The namespaces whose lexemes are positionless (stripped) in this logical vector. */
  readonly stripped: readonly string[];
}

const SEGMENT_LEXEMES = sql`s.lexemes`;
const FIRST_MEMBER = sql`0`;
/** Positionless in the full vector: the member-level lexemes and the facet markers. */
const FULL_STRIPPED: readonly string[] = [...STRUCTURED_MEMBER_LEXEME_NAMESPACES, STRUCTURED_LEXEME_FACET];
const NOTHING_STRIPPED: readonly string[] = [];

/** The segments `s` of the target's logical vector: the relation and its restriction. */
const targetSegmentsSql = (target: SegmentTarget): SQL =>
  sql`${searchStructuredTextSegments} s where s.entry_id = ${target.entry} and s.vector_kind = ${structuredSqlInteger(target.kind)} and s.member_ordinal = ${target.member}`;

const segmentAtomSql = (target: SegmentTarget, node: TsQueryNode): SQL =>
  sql`exists (select 1 from ${targetSegmentsSql(target)} and ${target.lexemes} @@ ${structuredTsQueryParam(node, target.prefix)})`;

/** Whether a lexeme operand can match a lexeme of a stripped namespace of the target. */
const strippable = (target: SegmentTarget, { prefix, text }: TsQueryLexemeNode): boolean =>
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

/**
 * A bounded Boolean probe: some operand matches a positionless lexeme of the target's logical
 * vector. Each segment that holds an operand is asked whether one of its matching lexemes has no
 * positions; no lexeme set is aggregated, however many lexemes a prefix reaches.
 */
const strippedPresentSql = (target: SegmentTarget, operands: readonly TsQueryLexemeNode[]): SQL => {
  const bare = operands.map(({ prefix, text }): TsQueryLexemeNode => ({ kind: KIND_LEXEME, prefix, text }));
  const matches = structuredSqlAny(
    bare.map(({ prefix, text }) => {
      const stored = [target.prefix, text].join('');
      return prefix ? sql`starts_with(u.lexeme, ${stored}::text)` : sql`u.lexeme = ${stored}::text`;
    }),
  );
  return sql`exists (select 1 from ${targetSegmentsSql(target)} and s.lexemes @@ ${structuredTsQueryParam({ items: bare, kind: KIND_OR }, target.prefix)} and exists (select 1 from unnest(s.lexemes) u where u.positions is null and ${matches}))`;
};

/**
 * A positional node (phrase, exclusion) on the segments, with the answer of
 * `evaluateCoreSearchSegmentedQuery`: it holds on the real positions of one segment (consecutive
 * segments overlap by the longest legal phrase), no operand whose positions it needs matches a
 * positionless lexeme (such an operand is undecidable), and no exclusion is undecidable on the
 * logical vector (its item holds anywhere while an excluded lexeme is positionless). The
 * positionless parts are bounded presence probes of the actual operands, made only where the
 * operand's namespace can be stripped in this vector; a segment is never overlaid with them.
 */
const segmentPositionalSql = (target: SegmentTarget, node: TsQueryNode): SQL => {
  const holds = segmentAtomSql(target, node);
  const undecided = positionedOperands(node).filter((operand) => strippable(target, operand));
  const undecidable = [
    ...(undecided.length === 0 ? [] : [strippedPresentSql(target, undecided)]),
    ...tsQueryExclusions(node).flatMap(({ excluded, item }) => {
      const stripped = excluded.filter((operand) => strippable(target, operand));
      return stripped.length === 0
        ? []
        : [sql`(${strippedPresentSql(target, stripped)} and ${segmentAtomSql(target, item)})`];
    }),
  ];
  return undecidable.length === 0 ? holds : sql`(${holds} and not ${structuredSqlAny(undecidable)})`;
};

const segmentedHoldsSql = (node: TsQueryNode, target: SegmentTarget): SQL =>
  structuredTsQuerySql(node, (atom) =>
    atom.kind === KIND_PHRASE || atom.kind === KIND_EXCEPT
      ? segmentPositionalSql(target, atom)
      : segmentAtomSql(target, atom),
  );

/** What a text condition on an entry is evaluated with: the entry row alias and the caller columns. */
export interface StructuredTextSource {
  /** Absent where nothing is hidden. */
  readonly caller?: StructuredCallerColumns;
  /** Alias of a `search_structured_entries` row. */
  readonly entry: string;
}

/** The text source of entry `entry` read with `caller`, when there is one. */
export const structuredTextSource = (
  entry: string,
  caller: StructuredCallerColumns | undefined,
): StructuredTextSource => (caller === undefined ? { entry } : { caller, entry });

/**
 * Whether a document-namespace query holds on the document text as the caller sees it: the
 * scope-prefixed full vector (the short vector first, a cheaper sufficient test), or its segments.
 */
export const structuredDocumentHoldsSql = (
  scope: StructuredSqlScope,
  source: StructuredTextSource,
  node: TsQueryNode,
): SQL => {
  const entry = sql.raw(source.entry);
  const prefix = structuredScopePrefix(scope.scopeId);
  const short = structuredCallerVectorSql(sql`${entry}.lex_short`, source.caller);
  const full = structuredCallerVectorSql(sql`${entry}.lex_full`, source.caller);
  const segmented = segmentedHoldsSql(node, {
    entry: sql`${entry}.entry_id`,
    kind: STRUCTURED_VECTOR_FULL,
    lexemes: structuredCallerVectorSql(SEGMENT_LEXEMES, source.caller),
    member: FIRST_MEMBER,
    prefix,
    stripped: FULL_STRIPPED,
  });
  return sql`(case when ${entry}.segmented then ${segmented} else (${short} @@ ${structuredTsQueryParam(node)} or ${full} @@ ${structuredTsQueryParam(node, prefix)}) end)`;
};

/** Whether a query holds on the short vector of the document (weight classes A to C), or its segments. */
export const structuredShortHoldsSql = (source: StructuredTextSource, node: TsQueryNode): SQL => {
  const entry = sql.raw(source.entry);
  const segmented = segmentedHoldsSql(node, {
    entry: sql`${entry}.entry_id`,
    kind: STRUCTURED_VECTOR_SHORT,
    lexemes: structuredCallerVectorSql(SEGMENT_LEXEMES, source.caller),
    member: FIRST_MEMBER,
    prefix: '',
    stripped: NOTHING_STRIPPED,
  });
  const short = structuredCallerVectorSql(sql`${entry}.lex_short`, source.caller);
  return sql`(case when ${entry}.segmented then ${segmented} else coalesce(${short} @@ ${structuredTsQueryParam(node)}, false) end)`;
};

/** Whether a query holds on the own text of member `member` (a `search_structured_members` alias). */
export const structuredMemberHoldsSql = (
  caller: StructuredCallerColumns | undefined,
  member: string,
  node: TsQueryNode,
): SQL => {
  const row = sql.raw(member);
  const segmented = segmentedHoldsSql(node, {
    entry: sql`${row}.entry_id`,
    kind: STRUCTURED_VECTOR_MEMBER,
    lexemes: structuredCallerVectorSql(SEGMENT_LEXEMES, caller),
    member: sql`${row}.ordinal`,
    prefix: '',
    stripped: NOTHING_STRIPPED,
  });
  const lexemes = structuredCallerVectorSql(sql`${row}.lexemes`, caller);
  return sql`(case when ${row}.segmented then ${segmented} else coalesce(${lexemes} @@ ${structuredTsQueryParam(node)}, false) end)`;
};

/** Whether some member of the entry holds the query on its own text. */
export const structuredSomeMemberHoldsSql = (
  caller: StructuredCallerColumns | undefined,
  entry: string,
  node: TsQueryNode,
): SQL =>
  sql`exists (select 1 from ${searchStructuredMembers} w where w.entry_id = ${sql.raw(entry)}.entry_id and ${structuredMemberHoldsSql(caller, 'w', node)} offset 0)`;

/** Whether some facet marker of `keyIds` is in the full vector: some member or the product carries the value. */
export const structuredMarkerHoldsSql = (scope: StructuredSqlScope, entry: string, markers: TsQueryNode): SQL => {
  const row = sql.raw(entry);
  const prefix = structuredScopePrefix(scope.scopeId);
  // Markers are positionless: never read through the caller filter, which drops positionless lexemes.
  const segmented = segmentAtomSql(
    {
      entry: sql`${row}.entry_id`,
      kind: STRUCTURED_VECTOR_FULL,
      lexemes: SEGMENT_LEXEMES,
      member: FIRST_MEMBER,
      prefix,
      stripped: FULL_STRIPPED,
    },
    markers,
  );
  return sql`(case when ${row}.segmented then ${segmented} else coalesce(${row}.lex_full @@ ${structuredTsQueryParam(markers, prefix)}, false) end)`;
};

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
 * The visible population of the scope, restricted by `restriction` (a condition on `e`). A staff
 * entry is visible when it is in the serving epoch of its unit and an authorized unit of the same
 * identity, taken under the unit's current registration, covers its legal entity (or its absence)
 * and admits its list-access columns; an entry of a unit no authorization names, of an
 * unregistered or re-registered unit or of another epoch is not.
 */
export const structuredPopulationSql = (
  plan: Pick<StructuredSqlPlan, 'scope' | 'visibility'>,
  restriction: SQL,
  entryIds?: readonly string[],
): StructuredPopulationSql => {
  const { scope, visibility } = plan;
  // In details, drive the population from the page keys, not a scan of all staff entries.
  const entries =
    entryIds === undefined
      ? sql`${searchStructuredEntries} e`
      : sql`unnest(${structuredUuidArray(entryIds)}) p(entry_id) cross join lateral (select e.* from ${searchStructuredEntries} e where e.entry_id = p.entry_id and ${structuredScopePredicate(scope, 'e')} offset 0) e`;
  const inScope = entryIds === undefined ? structuredScopePredicate(scope, 'e') : SQL_TRUE;
  if (visibility === undefined) {
    return {
      columns: sql`0 as hidden, null::text as unit_key, null::text as module_key, null::text as resource_type`,
      from: entries,
      where: sql`${inScope} and e.unit_id is null and ${restriction}`,
    };
  }
  const { units } = visibility;
  const hidden = units.map(
    (unit) => sql`(case when ${admitsSql(unit)} then ${structuredSqlInteger(structuredHiddenMask(unit))} else 0 end)`,
  );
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
): SQL => {
  const exact = structuredCodeExactSql('k', codes.probes);
  const where = structuredScopePredicate(scope, 'k');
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
 */
const segmentedCandidatesSql = (scope: StructuredSqlScope, query: TsQueryNode): SQL | undefined => {
  const prefix = structuredScopePrefix(scope.scopeId);
  const tenant = structuredTenantParam(scope);
  const scopeId = structuredScopeParam(scope);
  const planned = planTsQuerySegments<SQL>(query, {
    intersect: (sets) => sql`(${sql.join([...sets], SQL_INTERSECT)})`,
    lookup: (lexemes) =>
      sql`(select c.entry_id from core.search_structured_segment_candidates(${tenant}, ${scopeId}, ${structuredTsQueryParam(lexemes, prefix)}) c)`,
    unite: (sets) => sql`(${sql.join([...sets], SQL_UNION)})`,
  });
  if (planned.kind === 'none') {
    return undefined;
  }
  return planned.kind === 'all'
    ? sql`select g.entry_id from ${searchStructuredEntries} g where ${structuredScopePredicate(scope, 'g')} and g.segmented`
    : sql`select x.entry_id from ${planned.set} x`;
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
export const structuredTypoLookupStatement = (scope: StructuredSqlScope, keys: readonly bigint[]): SQL =>
  sql`select t.term, t.doc_frequency from core.search_structured_typo_lookup(${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, ${structuredBigintArray(keys)}) t`;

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
  const roles = structuredIntegerArray(typoRoles);
  const weights = structuredVisibleWeightsSql(sql`v.hidden`);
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
  const visible = sql`(v.hidden & ${structuredSqlInteger(STRUCTURED_HIDDEN_TEXT_BITS)} = 0 or ${documentPresent} or ${memberPresent})`;
  const documentTerm = lexemeQuerySql(sql`${prefix}::text || ${STRUCTURED_LEXEME_SURFACE}::text || w.term`);
  const memberTerm = lexemeQuerySql(sql`${prefix}::text || ${STRUCTURED_LEXEME_MEMBER_SURFACE}::text || w.term`);
  const query = sql`${documentTerm} || ${memberTerm}`;
  const named = sql`select w.term, w.term_id, ${query} as query, ${STRUCTURED_LEXEME_SURFACE}::text || w.term as member_lexeme from ${searchStructuredTypoTerms} w where ${structuredScopePredicate(scope, 'w')} and w.term = any(${structuredTextArray(terms)})`;
  const containing = sql`select c.entry_id from core.search_structured_candidates(${tenant}, ${scopeId}, r.query) c union select c.entry_id from core.search_structured_segment_candidates(${tenant}, ${scopeId}, r.query) c`;
  const entries = sql`select e.entry_id, e.segmented, e.lex_full, e.role_spans, e.typo_term_ids, ${population.columns} from ${population.from} where ${population.where}`;
  return sql`select r.term, count(*)::integer as doc_frequency from (${named}) r cross join lateral (${containing}) c cross join lateral (${entries}) v where v.typo_term_ids @> array[r.term_id] and ${visible} group by r.term`;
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
  const tenant = structuredTenantParam(scope);
  const scopeId = structuredScopeParam(scope);
  const population = structuredPopulationSql(plan, sql`e.entry_id = c.entry_id`);
  const carrying = sql`select c.entry_id from core.search_structured_candidates(${tenant}, ${scopeId}, r.query::tsquery) c union select c.entry_id from core.search_structured_segment_candidates(${tenant}, ${scopeId}, r.query::tsquery) c`;
  return sql`select r.key_id from unnest(${structuredIntegerArray(keyIds)}, ${structuredTextArray(keyIds.map((keyId) => renderTsQuery(markerQuery(keyId), prefix)))}) r(key_id, query) where exists (select 1 from (${carrying}) c where exists (select 1 from ${population.from} where ${population.where}))`;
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
