import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Match, Result } from 'effect';

import {
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredKeys,
  searchStructuredMembers,
  searchStructuredOccurrences,
  searchStructuredScopes,
  searchStructuredTextSegments,
  searchStructuredTypoTerms,
  searchStructuredValueSegments,
} from '../../../db/schema.ts';
import type { CoreSearchStaffEntryWriteColumnsSchema } from '../../foundation/contracts.ts';
import {
  coreSearchDocumentOccurrences,
  segmentCoreSearchFacetValues,
  segmentCoreSearchVector,
} from '../../foundation/contracts.ts';
import { CoreSearchProjectionInvalid } from '../../projection.ts';
import { structuredNumberKey, structuredProductNumbers } from '../build.ts';
import { coreSearchStableJson, coreSearchStructuredProfileFingerprint } from '../contracts.ts';
import type {
  CoreSearchStructuredDocument,
  CoreSearchStructuredOccurrence,
  CoreSearchStructuredProfile,
  CoreSearchStructuredProfileInput,
} from '../contracts.ts';
import {
  STRUCTURED_KEY_SEPARATOR,
  STRUCTURED_MAX_LEXEME_POSITIONS,
  STRUCTURED_MAX_SCOPE_PREFIX_BYTES,
  STRUCTURED_MAX_VECTOR_BYTES,
  STRUCTURED_SEGMENT_FACET_VALUES,
  STRUCTURED_SEGMENT_POSITIONS,
  structuredScopePrefix,
} from '../model.ts';
import type {
  LexemeVector,
  StructuredIndexDocument,
  StructuredIndexMember,
  StructuredIndexNumber,
  StructuredRoleSpan,
} from '../model.ts';
import { renderTsVector } from '../tsquery.ts';
import {
  STRUCTURED_KEY_KIND_NUMBER,
  STRUCTURED_KEY_KIND_TERM,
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
 * Writes of the structured index: the scope row, the id counters, the facet dictionary, the typo
 * dictionary and the batch inserts of a staged page or an applied change, and the entry of a staff
 * corpus as the staff write routine takes it.
 *
 * The builder (`buildStructuredIndexDocument`) returns the uncut LOGICAL document. This file is
 * where the physical bounds apply, and only by splitting, never by cutting or refusing anything
 * inside the logical bounds of `model.ts`:
 * - a vector that fits one PostgreSQL vector (`structuredVectorFits`) is stored inline on its row;
 *   otherwise its row is `segmented` and the vector is in bounded, overlapping segments
 *   (`segmentCoreSearchVector`) in `search_structured_text_segments`, each with the logical
 *   position of its physical position zero (both document vectors of an entry go together);
 * - the values of a level whose every facet holds at most `STRUCTURED_SEGMENT_FACET_VALUES`
 *   values are inline on its row; otherwise the level is `values_segmented` and every facet of it
 *   is in slot segments (`segmentCoreSearchFacetValues`) in `search_structured_value_segments`;
 * - every declared fact source is one occurrence row (`coreSearchDocumentOccurrences`), written
 *   with the entry, so evidence is decided over all of them;
 * - every code is one row with its logical slot in document order.
 * Members store their OWN values; the product values are stored once on the entry. A path carries
 * both, so the stored rows describe every path of the logical document exactly.
 *
 * A batch insert reads its rows from `unnest` over one array parameter per column, so a statement
 * has a fixed number of parameters whatever the page size. A nested array (value ids, metrics,
 * delete keys) travels as the text of its array literal and is cast per row; a vector travels as
 * its tsvector text and is cast explicitly; a nullable column travels with a parallel null mask.
 *
 * Role spans are stored next to the vector they describe (`role_spans` of the entry for the
 * document lexemes, of the member for its own text) as flat integer triples `role index, from,
 * to`; the role index is the position of the role in `profile.roles`.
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

/** `vector_kind` of a text segment: the document full vector, the document short vector, a member vector. */
export const STRUCTURED_VECTOR_FULL = 1;
export const STRUCTURED_VECTOR_SHORT = 2;
export const STRUCTURED_VECTOR_MEMBER = 3;
export type StructuredVectorKind =
  | typeof STRUCTURED_VECTOR_FULL
  | typeof STRUCTURED_VECTOR_MEMBER
  | typeof STRUCTURED_VECTOR_SHORT;

/** `value_level` of a value segment: the product values, a member's own values. */
export const STRUCTURED_VALUES_PRODUCT = 1;
export const STRUCTURED_VALUES_MEMBER = 2;
export type StructuredValueLevel = typeof STRUCTURED_VALUES_MEMBER | typeof STRUCTURED_VALUES_PRODUCT;

export interface StructuredEntryRow {
  readonly entryId: string;
  /** Dense generation-local ordinal of a public entry; null for a staff entry. */
  readonly entryOrdinal: number | null;
  readonly hasMemberText: boolean;
  /** The logical full vector, unprefixed; null when the entry is `segmented`. */
  readonly lexFull: LexemeVector | null;
  /** The logical short vector; null when the entry is `segmented`. */
  readonly lexShort: LexemeVector | null;
  readonly memberCount: number;
  readonly productMetrics: readonly (string | null)[];
  /** Ids of the product-level numeric facets (kind 3), parallel to `productNumValues`; empty when values are segmented. */
  readonly productNumIds: readonly number[];
  readonly productNumValues: readonly string[];
  /** Ids of the product-level term values; empty when values are segmented. */
  readonly productValueIds: readonly number[];
  readonly resourceId: string;
  /** `structuredRoleSpanTriples` of the document lexemes. */
  readonly roleSpans: readonly number[];
  /** Both document vectors are in text segments. */
  readonly segmented: boolean;
  readonly structuredFingerprint: string;
  readonly titleKey: string;
  readonly titleSort: string;
  /** Distinct typo terms of the document, sorted. */
  readonly typoTerms: readonly string[];
  /** The product values are in value segments. */
  readonly valuesSegmented: boolean;
}

export interface StructuredMemberRow {
  readonly entryId: string;
  /** The member vector; null when the member has no text or its vector is segmented. */
  readonly lexemes: LexemeVector | null;
  /** Null only for the virtual member. */
  readonly memberKey: string | null;
  readonly metrics: readonly (string | null)[];
  /** Own numeric facets; empty when values are segmented. */
  readonly numIds: readonly number[];
  readonly numValues: readonly string[];
  readonly ordinal: number;
  /** `structuredRoleSpanTriples` of the member text; empty when the member has no text. */
  readonly roleSpans: readonly number[];
  /** The member vector is in text segments. */
  readonly segmented: boolean;
  /** Own term values; empty when values are segmented. */
  readonly valueIds: readonly number[];
  readonly valuesSegmented: boolean;
}

export interface StructuredCodeRow {
  readonly codeKind: string;
  /** Logical slot of the code in document order. */
  readonly codeOrdinal: number;
  readonly codeValue: string;
  readonly entryId: string;
  /** Null = product-level code. */
  readonly memberOrdinal: number | null;
  readonly state: string;
  readonly target: string;
}

/** One physical segment of a logical vector: physical position p is logical `basePosition + p`. */
export interface StructuredTextSegmentRow {
  readonly basePosition: number;
  readonly entryId: string;
  /** The member ordinal of a member vector; 0 for the document vectors. */
  readonly memberOrdinal: number;
  readonly segmentOrdinal: number;
  /** Unprefixed; a full-vector segment is stored with the scope prefix. */
  readonly vector: LexemeVector;
  readonly vectorKind: StructuredVectorKind;
}

/** One slot segment of one facet on one level: item i is logical slot `firstSlot + i` of the facet. */
export interface StructuredValueSegmentRow {
  readonly entryId: string;
  readonly facetKey: string;
  readonly firstSlot: number;
  readonly keyIds: readonly number[];
  /** The member ordinal of member values; 0 for the entry levels. */
  readonly memberOrdinal: number;
  /** One canonical decimal per key id for numeric facets; null for term values. */
  readonly numValues: readonly string[] | null;
  readonly valueKind: typeof STRUCTURED_KEY_KIND_NUMBER | typeof STRUCTURED_KEY_KIND_TERM;
  readonly valueLevel: StructuredValueLevel;
}

export interface StructuredOccurrenceRow {
  /** Logical slot of the code a code occurrence is incident on. */
  readonly codeOrdinal: number | null;
  readonly displayGranted: boolean;
  readonly entryId: string;
  readonly fact: string;
  readonly factRevision: string;
  readonly fieldLevel: string | null;
  readonly fieldRole: string | null;
  /** Index of the value among the values of its role on its level. */
  readonly fieldSlot: number | null;
  readonly locale: string | null;
  readonly locus: string | null;
  readonly matchGranted: boolean;
  readonly memberFrom: number;
  readonly memberTo: number;
  readonly occurrenceOrdinal: number;
  /** Offsets from the first indexed position of the role span. */
  readonly positionFrom: number | null;
  readonly positionTo: number | null;
  readonly targetKind: CoreSearchStructuredOccurrence['target']['kind'];
}

/** Every physical row of one logical document. */
export interface StructuredDocumentRows {
  readonly codes: readonly StructuredCodeRow[];
  readonly entry: StructuredEntryRow;
  readonly members: readonly StructuredMemberRow[];
  readonly occurrences: readonly StructuredOccurrenceRow[];
  readonly textSegments: readonly StructuredTextSegmentRow[];
  readonly valueSegments: readonly StructuredValueSegmentRow[];
}

/** A public entry row with the scope ids of its typo terms. */
export interface StructuredPublicEntryRow extends StructuredEntryRow {
  readonly typoTermIds: readonly number[];
}

const MISSING_ID_REASON = 'Core Search structured document names a dictionary key without an allocated id';
const UNKNOWN_ROLE_REASON = 'Core Search structured document has a role span of a role the profile does not declare';
const ROLE_SPAN_WIDTH = 3;
/** Alignment byte and position count stored before a position list (as `segmentCoreSearchVector` counts it). */
const POSITION_HEADER_BYTES = 3;
const POSITION_BYTES = 2;
const DOCUMENT_ORDINAL = 0;
const FIELD = 'field';

const invalid = (reason: string): CoreSearchProjectionInvalid =>
  new CoreSearchProjectionInvalid({ code: 'core_search_projection_invalid', reason });

const utf8 = new TextEncoder();

/**
 * Whether a logical vector is stored inline as one PostgreSQL vector: no position above
 * `STRUCTURED_SEGMENT_POSITIONS`, at most `STRUCTURED_MAX_LEXEME_POSITIONS` positions per lexeme
 * and at most `STRUCTURED_MAX_VECTOR_BYTES` with the longest scope prefix on every lexeme, counted
 * as `segmentCoreSearchVector` counts a segment. The answer never depends on a scope or key id.
 */
export const structuredVectorFits = (vector: LexemeVector): boolean => {
  let bytes = 0;
  for (const [lexeme, positions] of vector) {
    const last = positions.at(-1)?.position ?? 0;
    if (positions.length > STRUCTURED_MAX_LEXEME_POSITIONS || last > STRUCTURED_SEGMENT_POSITIONS) {
      return false;
    }
    bytes +=
      utf8.encode(lexeme).length +
      STRUCTURED_MAX_SCOPE_PREFIX_BYTES +
      (positions.length === 0 ? 0 : POSITION_HEADER_BYTES + positions.length * POSITION_BYTES);
  }
  return bytes <= STRUCTURED_MAX_VECTOR_BYTES;
};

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

/** A nullable text column: the texts plus a parallel null mask, so no text can read as null. */
const nullableTexts = (values: readonly (string | null)[]): readonly [SQL, SQL] => [
  structuredTextArray(values.map((value) => value ?? '')),
  booleanArray(values.map((value) => value === null)),
];

/** A nullable nested array column: the array literals plus a parallel null mask. */
const nullableNestedArrays = (values: readonly (readonly (number | string)[] | null)[]): readonly [SQL, SQL] => [
  nestedArrays(values.map((value) => value ?? [])),
  booleanArray(values.map((value) => value === null)),
];

const vectorText = (vector: LexemeVector | null, prefix = ''): string | null =>
  vector === null ? null : renderTsVector(vector, prefix);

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

/**
 * Takes `count` consecutive dense entry ordinals of a public generation from the scope counter;
 * the caller holds the unit lock. Column: `first_ordinal`.
 */
export const structuredAllocateEntryOrdinalsStatement = (scope: StructuredSqlScope, count: number): SQL =>
  sql`update ${searchStructuredScopes} s set next_entry_ordinal = s.next_entry_ordinal + ${count}::integer where ${structuredScopePredicate(scope, 's')} returning s.next_entry_ordinal - ${count}::integer as first_ordinal`;

/** Inserts newly allocated dictionary keys. */
export const structuredKeysInsertStatement = (scope: StructuredSqlScope, rows: readonly StructuredKeyRow[]): SQL =>
  sql`insert into ${searchStructuredKeys} (tenant_id, scope_id, key_id, kind, facet_key, value_key, unit_key) select ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.key_id, x.kind, x.facet_key, x.value_key, x.unit_key from unnest(${structuredIntegerArray(rows.map(({ keyId }) => keyId))}, ${smallintArray(rows.map(({ kind }) => kind))}, ${structuredTextArray(rows.map(({ facetKey }) => facetKey))}, ${structuredTextArray(rows.map(({ valueKey }) => valueKey))}, ${structuredTextArray(rows.map(({ unitKey }) => unitKey))}) x(key_id, kind, facet_key, value_key, unit_key)`;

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
export const structuredEntriesInsertStatement = (
  scope: StructuredSqlScope,
  rows: readonly StructuredPublicEntryRow[],
): SQL => {
  const prefix = structuredScopePrefix(scope.scopeId);
  return sql`insert into ${searchStructuredEntries} (entry_id, tenant_id, scope_id, resource_id, entry_ordinal, member_count, title_sort, title_key, segmented, lex_short, lex_full, role_spans, has_member_text, product_value_ids, product_num_ids, product_num_values, values_segmented, product_metrics, typo_term_ids, structured_fingerprint) select x.entry_id, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.resource_id, x.entry_ordinal, x.member_count, x.title_sort, x.title_key, x.segmented, case when x.lex_short_null then null else x.lex_short::tsvector end, case when x.lex_full_null then null else x.lex_full::tsvector end, x.role_spans::integer[], x.has_member_text, x.product_value_ids::integer[], x.product_num_ids::integer[], x.product_num_values::numeric[], x.values_segmented, x.product_metrics::numeric[], x.typo_term_ids::integer[], x.structured_fingerprint from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      structuredTextArray(rows.map(({ resourceId }) => resourceId)),
      nullableIntegerArray(rows.map(({ entryOrdinal }) => entryOrdinal)),
      structuredIntegerArray(rows.map(({ memberCount }) => memberCount)),
      structuredTextArray(rows.map(({ titleSort }) => titleSort)),
      structuredTextArray(rows.map(({ titleKey }) => titleKey)),
      booleanArray(rows.map(({ segmented }) => segmented)),
      ...nullableTexts(rows.map(({ lexShort }) => vectorText(lexShort))),
      ...nullableTexts(rows.map(({ lexFull }) => vectorText(lexFull, prefix))),
      nestedArrays(rows.map(({ roleSpans }) => roleSpans)),
      booleanArray(rows.map(({ hasMemberText }) => hasMemberText)),
      nestedArrays(rows.map(({ productValueIds }) => productValueIds)),
      nestedArrays(rows.map(({ productNumIds }) => productNumIds)),
      nestedArrays(rows.map(({ productNumValues }) => productNumValues)),
      booleanArray(rows.map(({ valuesSegmented }) => valuesSegmented)),
      nestedArrays(rows.map(({ productMetrics }) => productMetrics)),
      nestedArrays(rows.map(({ typoTermIds }) => typoTermIds)),
      structuredTextArray(rows.map(({ structuredFingerprint }) => structuredFingerprint)),
    ],
  )}) x(entry_id, resource_id, entry_ordinal, member_count, title_sort, title_key, segmented, lex_short, lex_short_null, lex_full, lex_full_null, role_spans, has_member_text, product_value_ids, product_num_ids, product_num_values, values_segmented, product_metrics, typo_term_ids, structured_fingerprint)`;
};

/** Inserts the member rows of a batch. */
export const structuredMembersInsertStatement = (
  scope: StructuredSqlScope,
  rows: readonly StructuredMemberRow[],
): SQL =>
  sql`insert into ${searchStructuredMembers} (entry_id, ordinal, tenant_id, scope_id, member_key, segmented, lexemes, role_spans, value_ids, num_ids, num_values, values_segmented, metrics) select x.entry_id, x.ordinal, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, case when x.member_key_null then null else x.member_key end, x.segmented, case when x.lexemes_null then null else x.lexemes::tsvector end, x.role_spans::integer[], x.value_ids::integer[], x.num_ids::integer[], x.num_values::numeric[], x.values_segmented, x.metrics::numeric[] from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      structuredIntegerArray(rows.map(({ ordinal }) => ordinal)),
      ...nullableTexts(rows.map(({ memberKey }) => memberKey)),
      booleanArray(rows.map(({ segmented }) => segmented)),
      ...nullableTexts(rows.map(({ lexemes }) => vectorText(lexemes))),
      nestedArrays(rows.map(({ roleSpans }) => roleSpans)),
      nestedArrays(rows.map(({ valueIds }) => valueIds)),
      nestedArrays(rows.map(({ numIds }) => numIds)),
      nestedArrays(rows.map(({ numValues }) => numValues)),
      booleanArray(rows.map(({ valuesSegmented }) => valuesSegmented)),
      nestedArrays(rows.map(({ metrics }) => metrics)),
    ],
  )}) x(entry_id, ordinal, member_key, member_key_null, segmented, lexemes, lexemes_null, role_spans, value_ids, num_ids, num_values, values_segmented, metrics)`;

/** Inserts the exact codes of a batch. */
export const structuredCodesInsertStatement = (scope: StructuredSqlScope, rows: readonly StructuredCodeRow[]): SQL =>
  sql`insert into ${searchStructuredCodes} (entry_id, code_ordinal, tenant_id, scope_id, code_kind, code_value, state, member_ordinal, target) select x.entry_id, x.code_ordinal, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.code_kind, x.code_value, x.state, x.member_ordinal, x.target from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      structuredIntegerArray(rows.map(({ codeOrdinal }) => codeOrdinal)),
      structuredTextArray(rows.map(({ codeKind }) => codeKind)),
      structuredTextArray(rows.map(({ codeValue }) => codeValue)),
      structuredTextArray(rows.map(({ state }) => state)),
      nullableIntegerArray(rows.map(({ memberOrdinal }) => memberOrdinal)),
      structuredTextArray(rows.map(({ target }) => target)),
    ],
  )}) x(entry_id, code_ordinal, code_kind, code_value, state, member_ordinal, target)`;

/** Inserts the text segments of a batch; a full-vector segment takes the scope prefix. */
export const structuredTextSegmentsInsertStatement = (
  scope: StructuredSqlScope,
  rows: readonly StructuredTextSegmentRow[],
): SQL => {
  const prefix = structuredScopePrefix(scope.scopeId);
  return sql`insert into ${searchStructuredTextSegments} (entry_id, vector_kind, member_ordinal, segment_ordinal, tenant_id, scope_id, base_position, lexemes) select x.entry_id, x.vector_kind, x.member_ordinal, x.segment_ordinal, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.base_position, x.lexemes::tsvector from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      smallintArray(rows.map(({ vectorKind }) => vectorKind)),
      structuredIntegerArray(rows.map(({ memberOrdinal }) => memberOrdinal)),
      structuredIntegerArray(rows.map(({ segmentOrdinal }) => segmentOrdinal)),
      structuredIntegerArray(rows.map(({ basePosition }) => basePosition)),
      structuredTextArray(
        rows.map(({ vector, vectorKind }) =>
          renderTsVector(vector, vectorKind === STRUCTURED_VECTOR_FULL ? prefix : ''),
        ),
      ),
    ],
  )}) x(entry_id, vector_kind, member_ordinal, segment_ordinal, base_position, lexemes)`;
};

/** Inserts the value segments of a batch. */
export const structuredValueSegmentsInsertStatement = (
  scope: StructuredSqlScope,
  rows: readonly StructuredValueSegmentRow[],
): SQL =>
  sql`insert into ${searchStructuredValueSegments} (entry_id, value_level, member_ordinal, value_kind, facet_key, first_slot, tenant_id, scope_id, key_ids, num_values) select x.entry_id, x.value_level, x.member_ordinal, x.value_kind, x.facet_key, x.first_slot, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.key_ids::integer[], case when x.num_values_null then null else x.num_values::numeric[] end from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      smallintArray(rows.map(({ valueLevel }) => valueLevel)),
      structuredIntegerArray(rows.map(({ memberOrdinal }) => memberOrdinal)),
      smallintArray(rows.map(({ valueKind }) => valueKind)),
      structuredTextArray(rows.map(({ facetKey }) => facetKey)),
      structuredIntegerArray(rows.map(({ firstSlot }) => firstSlot)),
      nestedArrays(rows.map(({ keyIds }) => keyIds)),
      ...nullableNestedArrays(rows.map(({ numValues }) => numValues)),
    ],
  )}) x(entry_id, value_level, member_ordinal, value_kind, facet_key, first_slot, key_ids, num_values, num_values_null)`;

/** Inserts the occurrence rows of a batch. */
export const structuredOccurrencesInsertStatement = (
  scope: StructuredSqlScope,
  rows: readonly StructuredOccurrenceRow[],
): SQL =>
  sql`insert into ${searchStructuredOccurrences} (entry_id, occurrence_ordinal, tenant_id, scope_id, member_from, member_to, target_kind, field_level, field_role, field_slot, position_from, position_to, code_ordinal, fact, fact_revision, locale, locus, match_granted, display_granted) select x.entry_id, x.occurrence_ordinal, ${structuredTenantParam(scope)}, ${structuredScopeParam(scope)}, x.member_from, x.member_to, x.target_kind, case when x.field_level_null then null else x.field_level end, case when x.field_role_null then null else x.field_role end, x.field_slot, x.position_from, x.position_to, x.code_ordinal, x.fact, x.fact_revision, case when x.locale_null then null else x.locale end, case when x.locus_null then null else x.locus end, x.match_granted, x.display_granted from unnest(${structuredSqlList(
    [
      uuidArray(rows.map(({ entryId }) => entryId)),
      structuredIntegerArray(rows.map(({ occurrenceOrdinal }) => occurrenceOrdinal)),
      structuredIntegerArray(rows.map(({ memberFrom }) => memberFrom)),
      structuredIntegerArray(rows.map(({ memberTo }) => memberTo)),
      structuredTextArray(rows.map(({ targetKind }) => targetKind)),
      ...nullableTexts(rows.map(({ fieldLevel }) => fieldLevel)),
      ...nullableTexts(rows.map(({ fieldRole }) => fieldRole)),
      nullableIntegerArray(rows.map(({ fieldSlot }) => fieldSlot)),
      nullableIntegerArray(rows.map(({ positionFrom }) => positionFrom)),
      nullableIntegerArray(rows.map(({ positionTo }) => positionTo)),
      nullableIntegerArray(rows.map(({ codeOrdinal }) => codeOrdinal)),
      structuredTextArray(rows.map(({ fact }) => fact)),
      structuredTextArray(rows.map(({ factRevision }) => factRevision)),
      ...nullableTexts(rows.map(({ locale }) => locale)),
      ...nullableTexts(rows.map(({ locus }) => locus)),
      booleanArray(rows.map(({ matchGranted }) => matchGranted)),
      booleanArray(rows.map(({ displayGranted }) => displayGranted)),
    ],
  )}) x(entry_id, occurrence_ordinal, member_from, member_to, target_kind, field_level, field_level_null, field_role, field_role_null, field_slot, position_from, position_to, code_ordinal, fact, fact_revision, locale, locale_null, locus, locus_null, match_granted, display_granted)`;

/**
 * Removes the structured rows of one entry before an applied change replaces or deletes it; its
 * members, codes, segments and occurrences go with it. Returns `typo_term_ids` of the removed entry
 * for `diffTypoTerms`.
 */
export const structuredEntryDeleteStatement = (scope: StructuredSqlScope, entryId: string): SQL =>
  sql`delete from ${searchStructuredEntries} e where ${structuredScopePredicate(scope, 'e')} and e.entry_id = ${entryId}::uuid returning e.typo_term_ids`;

/* The physical rows of one logical document ------------------------------------------------- */

export interface StructuredDocumentRowsInput {
  /** The logical index document (`buildStructuredIndexDocument`). */
  readonly document: StructuredIndexDocument;
  /** The id of the entry row (the index row id of a public entry). */
  readonly entryId: string;
  /** Dense ordinal of a public entry; null for a staff entry. */
  readonly entryOrdinal: number | null;
  /** `structuredFacetUnitKey` to the id of the kind 3 key. */
  readonly numberKeyIds: ReadonlyMap<string, number>;
  /** The profile of the scope; its roles in profile order name the role spans and occurrences. */
  readonly profile: Pick<CoreSearchStructuredProfile, 'roles'>;
  /** The structured content the document was built from: codes in document order and fact sources. */
  readonly structured: CoreSearchStructuredDocument;
  /** `structuredValueKey` to the id of the kind 2 key. */
  readonly termKeyIds: ReadonlyMap<string, number>;
}

/** One value of one level with its dictionary id: a term value, or a numeric facet value. */
interface LevelValue {
  readonly facet: string;
  readonly keyId: number;
  /** Canonical decimal of a numeric value; null for a term value. */
  readonly value: string | null;
}

/** The values of one level, split by kind; undefined when an id is missing. */
interface LevelValues {
  readonly numbers: readonly LevelValue[];
  readonly terms: readonly LevelValue[];
}

const facetOf = (key: string): string => key.slice(0, Math.max(key.indexOf(STRUCTURED_KEY_SEPARATOR), 0));

const termValues = (keys: readonly string[], ids: ReadonlyMap<string, number>): readonly LevelValue[] | undefined => {
  const values = keys.flatMap((key) => {
    const keyId = ids.get(key);
    return keyId === undefined ? [] : [{ facet: facetOf(key), keyId, value: null }];
  });
  return values.length === keys.length ? values : undefined;
};

const numberValues = (
  numbers: readonly StructuredIndexNumber[],
  ids: ReadonlyMap<string, number>,
): readonly LevelValue[] | undefined => {
  const values = numbers.flatMap(({ facetUnit, value }) => {
    const keyId = ids.get(facetUnit);
    return keyId === undefined ? [] : [{ facet: facetOf(facetUnit), keyId, value }];
  });
  return values.length === numbers.length ? values : undefined;
};

const levelValues = (
  terms: readonly LevelValue[] | undefined,
  numbers: readonly LevelValue[] | undefined,
): LevelValues | undefined => (terms === undefined || numbers === undefined ? undefined : { numbers, terms });

/** The values of each facet in their logical order (the order of the level's sorted values). */
const byFacet = (values: readonly LevelValue[]): ReadonlyMap<string, readonly LevelValue[]> => {
  const facets = new Map<string, LevelValue[]>();
  for (const value of values) {
    const items = facets.get(value.facet);
    if (items === undefined) {
      facets.set(value.facet, [value]);
    } else {
      items.push(value);
    }
  }
  return facets;
};

const facetsFit = (values: readonly LevelValue[]): boolean =>
  [...byFacet(values).values()].every((items) => items.length <= STRUCTURED_SEGMENT_FACET_VALUES);

/** The slot segments of every facet of one level and kind. */
const valueSegments = (
  entryId: string,
  level: StructuredValueLevel,
  memberOrdinal: number,
  kind: StructuredValueSegmentRow['valueKind'],
  values: readonly LevelValue[],
): readonly StructuredValueSegmentRow[] =>
  [...byFacet(values)].flatMap(([facetKey, items]) =>
    segmentCoreSearchFacetValues(items).map((segment): StructuredValueSegmentRow => ({
      entryId,
      facetKey,
      firstSlot: segment.firstSlot,
      keyIds: segment.items.map(({ keyId }) => keyId),
      memberOrdinal,
      numValues: kind === STRUCTURED_KEY_KIND_NUMBER ? segment.items.map(({ value }) => value ?? '') : null,
      valueKind: kind,
      valueLevel: level,
    })),
  );

/** The text segments of one logical vector. */
const textSegments = (
  entryId: string,
  vectorKind: StructuredVectorKind,
  memberOrdinal: number,
  vector: LexemeVector,
): Result.Result<readonly StructuredTextSegmentRow[], CoreSearchProjectionInvalid> =>
  segmentCoreSearchVector(vector).pipe(
    Result.map((segments) =>
      segments.map((segment): StructuredTextSegmentRow => ({
        basePosition: segment.base,
        entryId,
        memberOrdinal,
        segmentOrdinal: segment.ordinal,
        vector: segment.vector,
        vectorKind,
      })),
    ),
  );

const NO_SEGMENTS: Result.Result<readonly StructuredTextSegmentRow[], CoreSearchProjectionInvalid> = Result.succeed([]);

interface MemberRows {
  readonly member: StructuredMemberRow;
  readonly textSegments: readonly StructuredTextSegmentRow[];
  readonly valueSegments: readonly StructuredValueSegmentRow[];
}

const memberRows = (
  input: StructuredDocumentRowsInput,
  member: StructuredIndexMember,
  productNumbers: ReadonlySet<string>,
  roles: readonly string[],
): Result.Result<MemberRows, CoreSearchProjectionInvalid> => {
  const { entryId } = input;
  const roleSpans = structuredRoleSpanTriples(member.roleSpans, roles);
  if (roleSpans === undefined) {
    return Result.fail(invalid(UNKNOWN_ROLE_REASON));
  }
  const own = levelValues(
    termValues(member.ownValueKeys, input.termKeyIds),
    numberValues(
      member.numbers.filter((number) => !productNumbers.has(structuredNumberKey(number))),
      input.numberKeyIds,
    ),
  );
  if (own === undefined) {
    return Result.fail(invalid(MISSING_ID_REASON));
  }
  const inlineText = member.lexemes === null || structuredVectorFits(member.lexemes);
  const inlineValues = facetsFit(own.terms) && facetsFit(own.numbers);
  const segments =
    member.lexemes === null || inlineText
      ? NO_SEGMENTS
      : textSegments(entryId, STRUCTURED_VECTOR_MEMBER, member.ordinal, member.lexemes);
  return segments.pipe(
    Result.map((memberSegments) => ({
      member: {
        entryId,
        lexemes: inlineText ? member.lexemes : null,
        memberKey: member.key,
        metrics: member.metrics,
        numIds: inlineValues ? own.numbers.map(({ keyId }) => keyId) : [],
        numValues: inlineValues ? own.numbers.map(({ value }) => value ?? '') : [],
        ordinal: member.ordinal,
        roleSpans,
        segmented: !inlineText,
        valueIds: inlineValues ? own.terms.map(({ keyId }) => keyId) : [],
        valuesSegmented: !inlineValues,
      },
      textSegments: memberSegments,
      valueSegments: inlineValues
        ? []
        : [
            ...valueSegments(entryId, STRUCTURED_VALUES_MEMBER, member.ordinal, STRUCTURED_KEY_KIND_TERM, own.terms),
            ...valueSegments(
              entryId,
              STRUCTURED_VALUES_MEMBER,
              member.ordinal,
              STRUCTURED_KEY_KIND_NUMBER,
              own.numbers,
            ),
          ],
    })),
  );
};

/** Codes in document order: the code ordinal is the logical slot, the member ordinal the member's index. */
const codeRows = (entryId: string, structured: CoreSearchStructuredDocument): readonly StructuredCodeRow[] => {
  const ordinals = new Map(structured.members.map(({ key }, ordinal) => [key, ordinal]));
  return structured.codes.map(({ kind, member, state, target, value }, codeOrdinal) => ({
    codeKind: kind,
    codeOrdinal,
    codeValue: value,
    entryId,
    memberOrdinal: member === undefined ? null : (ordinals.get(member) ?? null),
    state,
    target,
  }));
};

/**
 * One row per declared fact source (`coreSearchDocumentOccurrences`). A code occurrence names its
 * code by the code's logical slot: the code occurrences come in document order of the sourced codes.
 */
const occurrenceRows = (
  entryId: string,
  structured: CoreSearchStructuredDocument,
  profile: Pick<CoreSearchStructuredProfile, 'roles'>,
): readonly StructuredOccurrenceRow[] => {
  const sourcedCodes = structured.codes.flatMap(({ source }, codeOrdinal) =>
    source === undefined ? [] : [codeOrdinal],
  );
  let codeIndex = 0;
  return coreSearchDocumentOccurrences(structured, profile).map((occurrence, occurrenceOrdinal) => {
    const { target } = occurrence;
    const common = {
      displayGranted: occurrence.grants.display,
      entryId,
      fact: occurrence.fact,
      factRevision: occurrence.revision,
      locale: occurrence.locale ?? null,
      locus: occurrence.locus ?? null,
      matchGranted: occurrence.grants.match,
      memberFrom: occurrence.members.from,
      memberTo: occurrence.members.to,
      occurrenceOrdinal,
    };
    if (target.kind === FIELD) {
      return {
        ...common,
        codeOrdinal: null,
        fieldLevel: target.level,
        fieldRole: target.role,
        fieldSlot: target.value,
        positionFrom: target.from,
        positionTo: target.to,
        targetKind: target.kind,
      };
    }
    const codeOrdinal = sourcedCodes[codeIndex] ?? null;
    codeIndex += 1;
    return {
      ...common,
      codeOrdinal,
      fieldLevel: null,
      fieldRole: null,
      fieldSlot: null,
      positionFrom: null,
      positionTo: null,
      targetKind: target.kind,
    };
  });
};

/**
 * Every physical row of one logical index document: the entry (vectors inline or segmented,
 * product values inline or in value segments), each member with its own
 * values, the codes in document order, the text and value segments and the occurrence rows. Joining
 * the segments of a vector (`joinCoreSearchVectorSegments`) or of a facet (`joinCoreSearchSlots`)
 * gives back the logical vector or value sequence. A dictionary key without an id, a role span of
 * a role outside the profile, or a text that cannot be segmented is `CoreSearchProjectionInvalid`:
 * nothing is written for a document that is not fully described.
 */
export const structuredDocumentRows = (
  input: StructuredDocumentRowsInput,
): Result.Result<StructuredDocumentRows, CoreSearchProjectionInvalid> => {
  const { document, entryId, structured } = input;
  const roles = input.profile.roles.map(({ key }): string => key);
  const roleSpans = structuredRoleSpanTriples(document.roleSpans, roles);
  if (roleSpans === undefined) {
    return Result.fail(invalid(UNKNOWN_ROLE_REASON));
  }
  const productNumbers = structuredProductNumbers(structured);
  const product = levelValues(
    termValues(document.productValueKeys, input.termKeyIds),
    numberValues(productNumbers, input.numberKeyIds),
  );
  if (product === undefined) {
    return Result.fail(invalid(MISSING_ID_REASON));
  }
  const productNumberKeys = new Set(productNumbers.map(structuredNumberKey));
  const inlineText = structuredVectorFits(document.full) && structuredVectorFits(document.short);
  const inlineValues = facetsFit(product.terms) && facetsFit(product.numbers);
  return Result.gen(function* documentRows() {
    const members = yield* Result.all(
      document.members.map((member) => memberRows(input, member, productNumberKeys, roles)),
    );
    const documentSegments = inlineText
      ? []
      : [
          ...(yield* textSegments(entryId, STRUCTURED_VECTOR_FULL, DOCUMENT_ORDINAL, document.full)),
          ...(yield* textSegments(entryId, STRUCTURED_VECTOR_SHORT, DOCUMENT_ORDINAL, document.short)),
        ];
    const entryValueSegments = inlineValues
      ? []
      : [
          ...valueSegments(
            entryId,
            STRUCTURED_VALUES_PRODUCT,
            DOCUMENT_ORDINAL,
            STRUCTURED_KEY_KIND_TERM,
            product.terms,
          ),
          ...valueSegments(
            entryId,
            STRUCTURED_VALUES_PRODUCT,
            DOCUMENT_ORDINAL,
            STRUCTURED_KEY_KIND_NUMBER,
            product.numbers,
          ),
        ];
    const rows: StructuredDocumentRows = {
      codes: codeRows(entryId, structured),
      entry: {
        entryId,
        entryOrdinal: input.entryOrdinal,
        hasMemberText: document.hasMemberText,
        lexFull: inlineText ? document.full : null,
        lexShort: inlineText ? document.short : null,
        memberCount: document.members.length,
        productMetrics: document.productMetrics,
        productNumIds: inlineValues ? product.numbers.map(({ keyId }) => keyId) : [],
        productNumValues: inlineValues ? product.numbers.map(({ value }) => value ?? '') : [],
        productValueIds: inlineValues ? product.terms.map(({ keyId }) => keyId) : [],
        resourceId: document.resourceId,
        roleSpans,
        segmented: !inlineText,
        structuredFingerprint: document.fingerprint,
        titleKey: document.titleKey,
        titleSort: document.titleSort,
        typoTerms: document.typoTerms,
        valuesSegmented: !inlineValues,
      },
      members: members.map(({ member }) => member),
      occurrences: occurrenceRows(entryId, structured, input.profile),
      textSegments: [...documentSegments, ...members.flatMap((member) => member.textSegments)],
      valueSegments: [...entryValueSegments, ...members.flatMap((member) => member.valueSegments)],
    };
    return rows;
  });
};

/* The staff entry as `core.search_structured_staff_write` takes it ------------------------- */

type StaffColumns = typeof CoreSearchStaffEntryWriteColumnsSchema.Type;
type StaffHolder = NonNullable<StaffColumns['listAccess']['assigned']>;

/** One typo term of a staff entry with its delete keys, as decimal texts (no JSON number loses a bigint). */
export interface StructuredStaffTypoTerm {
  readonly deleteKeys: readonly bigint[];
  readonly term: string;
}

const holderJson = (holder: StaffHolder | undefined) =>
  holder === undefined
    ? null
    : Match.value(holder).pipe(
        Match.tag('Principal', ({ principalId }) => ({ id: principalId, kind: 'Principal' })),
        Match.tag('Agent', ({ agentId }) => ({ id: agentId, kind: 'Agent' })),
        Match.exhaustive,
      );

/**
 * The `p_entry` document of `core.search_structured_staff_write` for one upsert: the physical rows
 * of the entry (`structuredDocumentRows` without an entry ordinal), its visibility columns and its
 * typo terms with their delete keys, as JSON the routine reads with `jsonb_to_record`. Vectors are
 * tsvector text (the full vector with the scope prefix), bigints and decimals are texts. The
 * fingerprint is the content the replay rule compares (`structuredFingerprint` of the rows is not
 * used: a staff ledger compares the whole logical write).
 */
export const structuredStaffEntryJson = (input: {
  readonly columns: StaffColumns;
  readonly fingerprint: string;
  readonly rows: StructuredDocumentRows;
  readonly scopeId: string;
  readonly sourceRevision?: string | undefined;
  readonly typoTerms: readonly StructuredStaffTypoTerm[];
}) => {
  const { columns, rows } = input;
  const prefix = structuredScopePrefix(input.scopeId);
  const { entry } = rows;
  const { amount } = columns.listAccess;
  return {
    amount: amount === undefined ? null : { currency: amount.currency, minor: amount.minor.toString() },
    assigned: holderJson(columns.listAccess.assigned),
    codes: rows.codes.map((code) => ({
      kind: code.codeKind,
      member_ordinal: code.memberOrdinal,
      ordinal: code.codeOrdinal,
      state: code.state,
      target: code.target,
      value: code.codeValue,
    })),
    entrusted: holderJson(columns.listAccess.entrusted),
    has_member_text: entry.hasMemberText,
    legal_entity_id: columns.legalEntityId ?? null,
    lex_full: vectorText(entry.lexFull, prefix),
    lex_short: vectorText(entry.lexShort),
    member_count: entry.memberCount,
    members: rows.members.map((member) => ({
      lexemes: vectorText(member.lexemes),
      member_key: member.memberKey,
      metrics: member.metrics,
      num_ids: member.numIds,
      num_values: member.numValues,
      ordinal: member.ordinal,
      role_spans: member.roleSpans,
      segmented: member.segmented,
      value_ids: member.valueIds,
      values_segmented: member.valuesSegmented,
    })),
    occurrences: rows.occurrences.map((occurrence) => ({
      code_ordinal: occurrence.codeOrdinal,
      display_granted: occurrence.displayGranted,
      fact: occurrence.fact,
      fact_revision: occurrence.factRevision,
      field_level: occurrence.fieldLevel,
      field_role: occurrence.fieldRole,
      field_slot: occurrence.fieldSlot,
      locale: occurrence.locale,
      locus: occurrence.locus,
      match_granted: occurrence.matchGranted,
      member_from: occurrence.memberFrom,
      member_to: occurrence.memberTo,
      ordinal: occurrence.occurrenceOrdinal,
      position_from: occurrence.positionFrom,
      position_to: occurrence.positionTo,
      target_kind: occurrence.targetKind,
    })),
    product_metrics: entry.productMetrics,
    product_num_ids: entry.productNumIds,
    product_num_values: entry.productNumValues,
    product_value_ids: entry.productValueIds,
    record_key: columns.listAccess.recordKey,
    role_spans: entry.roleSpans,
    segmented: entry.segmented,
    segments: rows.textSegments.map((segment) => ({
      base_position: segment.basePosition,
      lexemes: renderTsVector(segment.vector, segment.vectorKind === STRUCTURED_VECTOR_FULL ? prefix : ''),
      member_ordinal: segment.memberOrdinal,
      ordinal: segment.segmentOrdinal,
      vector_kind: segment.vectorKind,
    })),
    source_revision: input.sourceRevision ?? null,
    structured_fingerprint: input.fingerprint,
    team_ids: columns.listAccess.teamIds,
    title_key: entry.titleKey,
    title_sort: entry.titleSort,
    typo_terms: input.typoTerms.map(({ deleteKeys, term }) => ({
      delete_keys: deleteKeys.map((key) => key.toString()),
      term,
    })),
    value_segments: rows.valueSegments.map((segment) => ({
      facet_key: segment.facetKey,
      first_slot: segment.firstSlot,
      key_ids: segment.keyIds,
      member_ordinal: segment.memberOrdinal,
      num_values: segment.numValues,
      value_kind: segment.valueKind,
      value_level: segment.valueLevel,
    })),
    values_segmented: entry.valuesSegmented,
  };
};
