import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

import { searchStructuredCodes, searchStructuredEntries, searchStructuredKeys } from '../../../db/schema.ts';
import type { StructuredPageWindow } from '../evaluate.ts';
import { structuredScopePrefix } from '../model.ts';
import type { CompiledStructuredQuery, TsQueryNode } from '../model.ts';
import { renderTsQuery, simplifyTsQuery } from '../tsquery.ts';

/*
 * Shared pieces of the structured SQL path and the candidate set.
 *
 * Every builder returns a Drizzle `SQL` fragment. Whatever comes from a request, a document or a
 * cursor is a bound parameter with an explicit cast; only structural integers the builders derive
 * themselves (filter bits, leaf and column indexes, tier positions) are written into the text.
 * An array is always one text parameter holding a PostgreSQL array literal, so a statement has
 * the same shape for any number of elements and no driver type inference is involved.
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
  /** Term facets with a dictionary key some member carries as an own value (`member_level`). */
  readonly memberLevelFacets: ReadonlySet<string>;
  /** `structuredFacetUnitKey` to the id of the kind 3 key. */
  readonly numberKeyIds: ReadonlyMap<string, number>;
  readonly prefilter: TsQueryNode | undefined;
  readonly scope: StructuredSqlScope;
  /** `structuredValueKey` to the id of the kind 2 key. */
  readonly termKeyIds: ReadonlyMap<string, number>;
  readonly window: StructuredPageWindow;
}

const KIND_FALSE = 'false';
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

/** No request with text or codes can have a candidate. */
const NO_CANDIDATES = sql`select null::uuid as entry_id where false`;

/**
 * Probed codes of the scope, grouped per entry and member ordinal (null = product-level code):
 * whether a current and whether a historical code was probed. The candidate set and the path
 * evaluation both read it. Columns: `entry_id, member_ordinal, cur, hist`.
 */
export const structuredCodeProbesSql = (scope: StructuredSqlScope, probes: readonly string[]): SQL =>
  sql`select k.entry_id, k.member_ordinal, bool_or(k.state = 'current') as cur, bool_or(k.state = 'historical') as hist from ${searchStructuredCodes} k where ${structuredScopePredicate(scope, 'k')} and k.code_value = any(${structuredTextArray(probes)}) group by k.entry_id, k.member_ordinal`;

/**
 * The candidate entries of a text or code read (column `entry_id`): the GIN prefilter through the
 * definer routine, united with the entries carrying a probed code (read from the `code` relation
 * of `structuredCodeProbesSql`). Undefined in browse, where every entry of the scope is a
 * candidate. A prefilter that is constantly false skips the routine call.
 */
export const structuredCandidatesSql = (
  plan: Pick<StructuredSqlPlan, 'compiled' | 'prefilter' | 'scope'>,
): SQL | undefined => {
  const { compiled, prefilter, scope } = plan;
  const parts: SQL[] = [];
  if (prefilter !== undefined && simplifyTsQuery(prefilter).kind !== KIND_FALSE) {
    parts.push(
      sql`select c.entry_id from core.search_structured_candidates(${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, ${structuredTsQueryParam(prefilter, structuredScopePrefix(scope.scopeId))}) c`,
    );
  }
  if (compiled.codes !== undefined) {
    parts.push(sql`select k.entry_id from code k`);
  }
  if (parts.length > 0) {
    return sql.join(parts, sql` union `);
  }
  return prefilter === undefined ? undefined : NO_CANDIDATES;
};

/** Every entry of the scope: the candidate relation of a browse read. Column: `entry_id`. */
export const structuredScopeEntriesSql = (scope: StructuredSqlScope): SQL =>
  sql`select e.entry_id from ${searchStructuredEntries} e where ${structuredScopePredicate(scope, 'e')}`;

/**
 * Symmetric-delete lookup of `TypoCandidateSource`: every term of the scope with a positive
 * document frequency that shares one of the delete keys. Columns: `term, doc_frequency`.
 */
export const structuredTypoLookupStatement = (scope: StructuredSqlScope, keys: readonly bigint[]): SQL =>
  sql`select t.term, t.doc_frequency from core.search_structured_typo_lookup(${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, ${structuredBigintArray(keys)}) t`;

/** One dictionary key a request names: a term value (`valueKey`) or a numeric facet (`unitKey`). */
export interface StructuredKeyReference {
  readonly facetKey: string;
  readonly unitKey: string;
  readonly valueKey: string;
}

/**
 * Ids of the named dictionary keys of one kind that the scope has allocated. Columns:
 * `key_id, facet_key, value_key, unit_key, member_level`. A key without a row is carried by no
 * document of the scope.
 */
export const structuredKeyLookupStatement = (
  scope: StructuredSqlScope,
  kind: typeof STRUCTURED_KEY_KIND_NUMBER | typeof STRUCTURED_KEY_KIND_TERM,
  keys: readonly StructuredKeyReference[],
): SQL =>
  sql`select k.key_id, k.facet_key, k.value_key, k.unit_key, k.member_level from unnest(${structuredTextArray(keys.map(({ facetKey }) => facetKey))}, ${structuredTextArray(keys.map(({ valueKey }) => valueKey))}, ${structuredTextArray(keys.map(({ unitKey }) => unitKey))}) r(facet_key, value_key, unit_key) join ${searchStructuredKeys} k on ${structuredScopePredicate(scope, 'k')} and k.kind = ${structuredSqlInteger(kind)} and k.facet_key = r.facet_key and k.value_key = r.value_key and k.unit_key = r.unit_key`;

/**
 * Which of the named term facets some member of the scope carries as an own value. Column:
 * `facet_key`. Feeds `StructuredSqlPlan.memberLevelFacets` for the facets a request filters,
 * counts or ranks by.
 */
export const structuredMemberLevelFacetsStatement = (scope: StructuredSqlScope, facets: readonly string[]): SQL =>
  sql`select distinct k.facet_key from ${searchStructuredKeys} k where ${structuredScopePredicate(scope, 'k')} and k.kind = ${structuredSqlInteger(STRUCTURED_KEY_KIND_TERM)} and k.facet_key = any(${structuredTextArray(facets)}) and k.member_level`;
