import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Result } from 'effect';

import {
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredKeys,
  searchStructuredMembers,
  searchStructuredScopes,
  searchStructuredTypoTerms,
} from '../../../db/schema.ts';
import { CoreSearchProjectionInvalid } from '../../projection.ts';
import { coreSearchStableJson, coreSearchStructuredProfileFingerprint } from '../contracts.ts';
import type { CoreSearchStructuredProfileInput } from '../contracts.ts';
import { structuredScopePrefix } from '../model.ts';
import type { StructuredIndexDocument, StructuredIndexMember, StructuredRoleSpan } from '../model.ts';
import { renderTsVector } from '../tsquery.ts';
import {
  structuredIntegerArray,
  structuredNumberArrayLiteral,
  structuredScopeParam,
  structuredScopePredicate,
  structuredSqlList,
  structuredTenantParam,
  structuredTextArray,
} from './candidates.ts';
import type { StructuredSqlScope } from './candidates.ts';

/*
 * Writes of the structured index: the scope row, the id counter, the facet dictionary, the typo
 * dictionary and the batch inserts of a staged page or an applied change.
 *
 * A batch insert reads its rows from `unnest` over one array parameter per column, so a statement
 * has a fixed number of parameters whatever the page size. A nested array (value ids, metrics,
 * delete keys) travels as the text of its array literal and is cast per row; a vector travels as
 * its tsvector text and is cast explicitly.
 *
 * Role spans are stored next to the vector they describe (`role_spans` of the entry for the
 * document lexemes, of the member for its own text) as flat integer triples `role index, from,
 * to`; the role index is the position of the role in `profile.roles`. Two roles of one weight
 * class leave the same vector, so the spans are the only stored record of which role a position
 * belongs to, and a read needs them to name the roles of its lexical evidence.
 */

/** The projection unit columns shared by the scope row and the index rows of a generation. */
export interface StructuredUnitColumns {
  readonly projectionKey: string;
  readonly sliceKey: string;
  readonly sourceModuleKey: string;
  readonly sourceResourceType: string;
  readonly tenantId: string;
  readonly writerModuleKey: string;
}

export interface StructuredKeyRow {
  readonly facetKey: string;
  readonly keyId: number;
  readonly kind: number;
  /** Some member carries the value as an own value. */
  readonly memberLevel: boolean;
  readonly unitKey: string;
  readonly valueKey: string;
}

export interface StructuredTypoTermRow {
  /** `typoIndexKeys` of the term. */
  readonly deleteKeys: readonly bigint[];
  /** Documents of the batch that carry the term. */
  readonly documents: number;
  readonly term: string;
  /** The id the term takes when the scope does not hold it yet. */
  readonly termId: number;
}

export interface StructuredEntryRow {
  readonly entryId: string;
  readonly hasMemberText: boolean;
  /** tsvector text, scope-prefixed. */
  readonly lexFull: string;
  /** tsvector text. */
  readonly lexShort: string;
  readonly productMetrics: readonly (string | null)[];
  readonly productValueIds: readonly number[];
  readonly resourceId: string;
  /** `structuredRoleSpanTriples` of the document lexemes. */
  readonly roleSpans: readonly number[];
  readonly structuredFingerprint: string;
  readonly titleKey: string;
  readonly titleSort: string;
  readonly typoTermIds: readonly number[];
}

export interface StructuredMemberRow {
  readonly entryId: string;
  /** tsvector text; null when the member has no text. */
  readonly lexemes: string | null;
  /** Null only for the virtual member. */
  readonly memberKey: string | null;
  readonly metrics: readonly (string | null)[];
  readonly numIds: readonly number[];
  readonly numValues: readonly string[];
  readonly ordinal: number;
  /** `structuredRoleSpanTriples` of `lexemes`; empty when the member has no text. */
  readonly roleSpans: readonly number[];
  readonly valueIds: readonly number[];
}

export interface StructuredCodeRow {
  readonly codeKind: string;
  readonly codeValue: string;
  readonly entryId: string;
  /** Null = product-level code. */
  readonly memberOrdinal: number | null;
  readonly state: string;
  readonly target: string;
}

export interface StructuredDocumentRows {
  readonly codes: readonly StructuredCodeRow[];
  readonly entry: StructuredEntryRow;
  readonly members: readonly StructuredMemberRow[];
}

const MISSING_ID_REASON = 'Core Search structured document names a dictionary key or typo term without an allocated id';
const UNKNOWN_ROLE_REASON = 'Core Search structured document has a role span of a role the profile does not declare';
const ROLE_SPAN_WIDTH = 3;

const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason });

/**
 * Role spans as stored: `role index, from, to` per span, the index being the position of the
 * role in `roles` (the profile roles in profile order). Undefined when a span names another role.
 */
export const structuredRoleSpanTriples = (
  spans: readonly StructuredRoleSpan[],
  roles: readonly string[],
): readonly number[] | undefined => {
  const triples = spans.flatMap(({ from, role, to }) => {
    const index = roles.indexOf(role);
    return index === -1 ? [] : [index, from, to];
  });
  return triples.length === spans.length * ROLE_SPAN_WIDTH ? triples : undefined;
};

/**
 * The spans of stored triples, for the roles of the same profile. Undefined when the triples are
 * not whole or name a role index the profile does not have.
 */
export const structuredRoleSpansOf = (
  triples: readonly number[],
  roles: readonly string[],
): readonly StructuredRoleSpan[] | undefined => {
  const spans = triples.flatMap((index, offset): StructuredRoleSpan[] => {
    const role = roles[index];
    const from = triples[offset + 1];
    const to = triples[offset + 2];
    return offset % ROLE_SPAN_WIDTH !== 0 || role === undefined || from === undefined || to === undefined
      ? []
      : [{ from, role, to }];
  });
  return spans.length * ROLE_SPAN_WIDTH === triples.length ? spans : undefined;
};

const nestedArrays = (values: readonly (readonly (bigint | number | string | null)[])[]): SQL =>
  structuredTextArray(values.map(structuredNumberArrayLiteral));

const booleanArray = (values: readonly boolean[]): SQL =>
  sql`${structuredNumberArrayLiteral(values.map((value) => value.toString()))}::boolean[]`;

const smallintArray = (values: readonly number[]): SQL => sql`${structuredNumberArrayLiteral(values)}::smallint[]`;

const nullableIntegerArray = (values: readonly (number | null)[]): SQL =>
  sql`${structuredNumberArrayLiteral(values)}::integer[]`;

const uuidArray = (values: readonly string[]): SQL => sql`${structuredNumberArrayLiteral(values)}::uuid[]`;

/** The unit predicate over a row alias of the scope table or of `core.search_index_entries`. */
export const structuredUnitPredicate = (unit: StructuredUnitColumns, alias: string): SQL => {
  const row = sql.raw(alias);
  return sql`${row}.tenant_id = ${unit.tenantId}::uuid and ${row}.source_module_key = ${unit.sourceModuleKey}::text and ${row}.source_resource_type = ${unit.sourceResourceType}::text and ${row}.writer_module_key = ${unit.writerModuleKey}::text and ${row}.projection_key = ${unit.projectionKey}::text and ${row}.slice_key = ${unit.sliceKey}::text`;
};

/**
 * Creates the scope of (unit, generation) with its index profile; an existing scope is left as it
 * is. Read it back with `structuredScopeStatement`.
 */
export const structuredScopeInsertStatement = (
  unit: StructuredUnitColumns,
  generationKey: string,
  profile: CoreSearchStructuredProfileInput,
): SQL =>
  sql`insert into ${searchStructuredScopes} (tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key, generation_key, profile_fingerprint, profile_json) values (${unit.tenantId}::uuid, ${unit.sourceModuleKey}::text, ${unit.sourceResourceType}::text, ${unit.writerModuleKey}::text, ${unit.projectionKey}::text, ${unit.sliceKey}::text, ${generationKey}::text, ${coreSearchStructuredProfileFingerprint(profile)}::text, ${coreSearchStableJson(profile)}::jsonb) on conflict (tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key, generation_key) do nothing`;

/** Columns: `scope_id` (decimal text), `profile_fingerprint, profile_json, next_key_id`. */
export const structuredScopeStatement = (unit: StructuredUnitColumns, generationKey: string): SQL =>
  sql`select s.scope_id::text as scope_id, s.profile_fingerprint, s.profile_json, s.next_key_id from ${searchStructuredScopes} s where ${structuredUnitPredicate(unit, 's')} and s.generation_key = ${generationKey}::text`;

/** Number of structured entries of the scope, for the activation and checkpoint checks. Column: `entries`. */
export const structuredEntryCountStatement = (scope: StructuredSqlScope): SQL =>
  sql`select count(*)::integer as entries from ${searchStructuredEntries} e where ${structuredScopePredicate(scope, 'e')}`;

/**
 * Takes `count` consecutive ids from the scope counter; the caller holds the unit lock. Column:
 * `first_id`. Dictionary keys and typo terms both draw from this counter: an id only has to be
 * unique within its table and scope.
 */
export const structuredAllocateIdsStatement = (scope: StructuredSqlScope, count: number): SQL =>
  sql`update ${searchStructuredScopes} s set next_key_id = s.next_key_id + ${count}::integer where ${structuredScopePredicate(scope, 's')} returning s.next_key_id - ${count}::integer as first_id`;

/** Inserts newly allocated dictionary keys. */
export const structuredKeysInsertStatement = (scope: StructuredSqlScope, rows: readonly StructuredKeyRow[]): SQL =>
  sql`insert into ${searchStructuredKeys} (tenant_id, scope_id, key_id, kind, facet_key, value_key, unit_key, member_level) select ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.key_id, x.kind, x.facet_key, x.value_key, x.unit_key, x.member_level from unnest(${structuredIntegerArray(rows.map(({ keyId }) => keyId))}, ${smallintArray(rows.map(({ kind }) => kind))}, ${structuredTextArray(rows.map(({ facetKey }) => facetKey))}, ${structuredTextArray(rows.map(({ valueKey }) => valueKey))}, ${structuredTextArray(rows.map(({ unitKey }) => unitKey))}, ${booleanArray(rows.map(({ memberLevel }) => memberLevel))}) x(key_id, kind, facet_key, value_key, unit_key, member_level)`;

/** Marks existing keys that a member now carries as an own value. */
export const structuredKeysMemberLevelStatement = (scope: StructuredSqlScope, keyIds: readonly number[]): SQL =>
  sql`update ${searchStructuredKeys} k set member_level = true where ${structuredScopePredicate(scope, 'k')} and k.key_id = any(${structuredIntegerArray(keyIds)}) and not k.member_level`;

/** The typo terms the scope already holds among `terms`. Columns: `term_id, term`. */
export const structuredTypoTermsStatement = (scope: StructuredSqlScope, terms: readonly string[]): SQL =>
  sql`select t.term_id, t.term from ${searchStructuredTypoTerms} t where ${structuredScopePredicate(scope, 't')} and t.term = any(${structuredTextArray(terms)})`;

/**
 * Adds the documents of a batch to the typo dictionary: a new term is inserted with its delete
 * keys, an existing one gains the documents and keeps its id. Returns `term_id, term` of every
 * row, which are the ids to store on the entries.
 */
export const structuredTypoTermsUpsertStatement = (
  scope: StructuredSqlScope,
  rows: readonly StructuredTypoTermRow[],
): SQL =>
  sql`insert into ${searchStructuredTypoTerms} as t (tenant_id, scope_id, term_id, term, doc_frequency, delete_keys) select ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.term_id, x.term, x.documents, x.delete_keys::bigint[] from unnest(${structuredIntegerArray(rows.map(({ termId }) => termId))}, ${structuredTextArray(rows.map(({ term }) => term))}, ${structuredIntegerArray(rows.map(({ documents }) => documents))}, ${structuredTextArray(rows.map(({ deleteKeys }) => structuredNumberArrayLiteral(deleteKeys)))}) x(term_id, term, documents, delete_keys) on conflict (tenant_id, scope_id, term) do update set doc_frequency = t.doc_frequency + excluded.doc_frequency returning t.term_id, t.term`;

/**
 * Applies `diffTypoTerms` of a changed entry: every id in `added` gains one document, every id in
 * `removed` loses one. A term at zero stays; the lookup skips it and it goes with the scope.
 */
export const structuredTypoFrequencyStatement = (
  scope: StructuredSqlScope,
  diff: { readonly added: readonly number[]; readonly removed: readonly number[] },
): SQL =>
  sql`update ${searchStructuredTypoTerms} t set doc_frequency = t.doc_frequency + x.delta from (select a.term_id, 1 as delta from unnest(${structuredIntegerArray(diff.added)}) a(term_id) union all select r.term_id, -1 as delta from unnest(${structuredIntegerArray(diff.removed)}) r(term_id)) x where ${structuredScopePredicate(scope, 't')} and t.term_id = x.term_id`;

/** Inserts the structured entries of a batch; their index rows already exist. */
export const structuredEntriesInsertStatement = (scope: StructuredSqlScope, rows: readonly StructuredEntryRow[]): SQL =>
  sql`insert into ${searchStructuredEntries} (entry_id, tenant_id, scope_id, resource_id, title_sort, title_key, lex_short, lex_full, has_member_text, product_value_ids, product_metrics, typo_term_ids, structured_fingerprint, role_spans) select x.entry_id, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.resource_id, x.title_sort, x.title_key, x.lex_short::tsvector, x.lex_full::tsvector, x.has_member_text, x.product_value_ids::integer[], x.product_metrics::numeric[], x.typo_term_ids::integer[], x.structured_fingerprint, x.role_spans::integer[] from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      structuredTextArray(rows.map(({ resourceId }) => resourceId)),
      structuredTextArray(rows.map(({ titleSort }) => titleSort)),
      structuredTextArray(rows.map(({ titleKey }) => titleKey)),
      structuredTextArray(rows.map(({ lexShort }) => lexShort)),
      structuredTextArray(rows.map(({ lexFull }) => lexFull)),
      booleanArray(rows.map(({ hasMemberText }) => hasMemberText)),
      nestedArrays(rows.map(({ productValueIds }) => productValueIds)),
      nestedArrays(rows.map(({ productMetrics }) => productMetrics)),
      nestedArrays(rows.map(({ typoTermIds }) => typoTermIds)),
      structuredTextArray(rows.map(({ structuredFingerprint }) => structuredFingerprint)),
      nestedArrays(rows.map(({ roleSpans }) => roleSpans)),
    ],
  )}) x(entry_id, resource_id, title_sort, title_key, lex_short, lex_full, has_member_text, product_value_ids, product_metrics, typo_term_ids, structured_fingerprint, role_spans)`;

/** A nullable text column: the texts plus a parallel null mask, so no text can read as null. */
const nullableTexts = (values: readonly (string | null)[]): readonly [SQL, SQL] => [
  structuredTextArray(values.map((value) => value ?? '')),
  booleanArray(values.map((value) => value === null)),
];

/** Inserts the member rows of a batch. */
export const structuredMembersInsertStatement = (
  scope: StructuredSqlScope,
  rows: readonly StructuredMemberRow[],
): SQL =>
  sql`insert into ${searchStructuredMembers} (entry_id, ordinal, tenant_id, scope_id, member_key, lexemes, value_ids, num_ids, num_values, metrics, role_spans) select x.entry_id, x.ordinal, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, case when x.member_key_null then null else x.member_key end, case when x.lexemes_null then null else x.lexemes::tsvector end, x.value_ids::integer[], x.num_ids::integer[], x.num_values::numeric[], x.metrics::numeric[], x.role_spans::integer[] from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      structuredIntegerArray(rows.map(({ ordinal }) => ordinal)),
      ...nullableTexts(rows.map(({ memberKey }) => memberKey)),
      ...nullableTexts(rows.map(({ lexemes }) => lexemes)),
      nestedArrays(rows.map(({ valueIds }) => valueIds)),
      nestedArrays(rows.map(({ numIds }) => numIds)),
      nestedArrays(rows.map(({ numValues }) => numValues)),
      nestedArrays(rows.map(({ metrics }) => metrics)),
      nestedArrays(rows.map(({ roleSpans }) => roleSpans)),
    ],
  )}) x(entry_id, ordinal, member_key, member_key_null, lexemes, lexemes_null, value_ids, num_ids, num_values, metrics, role_spans)`;

/** Inserts the exact codes of a batch. */
export const structuredCodesInsertStatement = (scope: StructuredSqlScope, rows: readonly StructuredCodeRow[]): SQL =>
  sql`insert into ${searchStructuredCodes} (entry_id, tenant_id, scope_id, code_kind, code_value, state, member_ordinal, target) select x.entry_id, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.code_kind, x.code_value, x.state, x.member_ordinal, x.target from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      structuredTextArray(rows.map(({ codeKind }) => codeKind)),
      structuredTextArray(rows.map(({ codeValue }) => codeValue)),
      structuredTextArray(rows.map(({ state }) => state)),
      nullableIntegerArray(rows.map(({ memberOrdinal }) => memberOrdinal)),
      structuredTextArray(rows.map(({ target }) => target)),
    ],
  )}) x(entry_id, code_kind, code_value, state, member_ordinal, target)`;

/**
 * Removes the structured rows of one entry before an applied change replaces or deletes it; its
 * members and codes go with it. Returns `typo_term_ids` of the removed entry for `diffTypoTerms`.
 */
export const structuredEntryDeleteStatement = (scope: StructuredSqlScope, entryId: string): SQL =>
  sql`delete from ${searchStructuredEntries} e where ${structuredScopePredicate(scope, 'e')} and e.entry_id = ${entryId}::uuid returning e.typo_term_ids`;

const idsOf = <Key>(keys: readonly Key[], ids: ReadonlyMap<Key, number>): readonly number[] | undefined => {
  const found = keys.flatMap((key) => {
    const id = ids.get(key);
    return id === undefined ? [] : [id];
  });
  return found.length === keys.length ? found : undefined;
};

const memberRow = (
  entryId: string,
  member: StructuredIndexMember,
  ids: Pick<StructuredDocumentRowsInput, 'numberKeyIds' | 'roles' | 'termKeyIds'>,
): StructuredMemberRow | undefined => {
  const roleSpans = structuredRoleSpanTriples(member.roleSpans, ids.roles);
  const valueIds = idsOf(member.valueKeys, ids.termKeyIds);
  const numIds = idsOf(
    member.numbers.map(({ facetUnit }) => facetUnit),
    ids.numberKeyIds,
  );
  return valueIds === undefined || numIds === undefined || roleSpans === undefined
    ? undefined
    : {
        entryId,
        lexemes: member.lexemes === null ? null : renderTsVector(member.lexemes),
        memberKey: member.key,
        metrics: member.metrics,
        numIds,
        numValues: member.numbers.map(({ value }) => value),
        ordinal: member.ordinal,
        roleSpans,
        valueIds,
      };
};

export interface StructuredDocumentRowsInput {
  readonly document: StructuredIndexDocument;
  /** `core.search_index_entries.search_index_entry_id` of the document's index row. */
  readonly entryId: string;
  /** `structuredFacetUnitKey` to the id of the kind 3 key. */
  readonly numberKeyIds: ReadonlyMap<string, number>;
  /** Keys of `profile.roles` of the scope, in profile order. */
  readonly roles: readonly string[];
  /** Decimal text of the scope id. */
  readonly scopeId: string;
  /** `structuredValueKey` to the id of the kind 2 key. */
  readonly termKeyIds: ReadonlyMap<string, number>;
  /** Typo term to its id in the scope. */
  readonly typoTermIds: ReadonlyMap<string, number>;
}

/**
 * The rows of one built index document: the vectors rendered (the full vector with the scope
 * prefix), every dictionary key and typo term replaced by its id, every role span by its triple.
 * A key or term without an id, or a span of a role outside the profile, is
 * `CoreSearchProjectionInvalid`: nothing is written for a document that is not fully described.
 */
export const structuredDocumentRows = (
  input: StructuredDocumentRowsInput,
): Result.Result<StructuredDocumentRows, CoreSearchProjectionInvalid> => {
  const { document, entryId, scopeId } = input;
  const roleSpans = structuredRoleSpanTriples(document.roleSpans, input.roles);
  const memberSpansKnown = document.members.every(
    (member) => structuredRoleSpanTriples(member.roleSpans, input.roles) !== undefined,
  );
  if (roleSpans === undefined || !memberSpansKnown) {
    return Result.fail(invalid(UNKNOWN_ROLE_REASON));
  }
  const productValueIds = idsOf(document.productValueKeys, input.termKeyIds);
  const typoTermIds = idsOf(document.typoTerms, input.typoTermIds);
  const members = document.members.flatMap((member) => {
    const row = memberRow(entryId, member, input);
    return row === undefined ? [] : [row];
  });
  if (productValueIds === undefined || typoTermIds === undefined || members.length !== document.members.length) {
    return Result.fail(invalid(MISSING_ID_REASON));
  }
  return Result.succeed({
    codes: document.codes.map(({ kind, ordinal, state, target, value }) => ({
      codeKind: kind,
      codeValue: value,
      entryId,
      memberOrdinal: ordinal,
      state,
      target,
    })),
    entry: {
      entryId,
      hasMemberText: document.hasMemberText,
      lexFull: renderTsVector(document.full, structuredScopePrefix(scopeId)),
      lexShort: renderTsVector(document.short),
      productMetrics: document.productMetrics,
      productValueIds,
      resourceId: document.resourceId,
      roleSpans,
      structuredFingerprint: document.fingerprint,
      titleKey: document.titleKey,
      titleSort: document.titleSort,
      typoTermIds,
    },
    members,
  });
};
