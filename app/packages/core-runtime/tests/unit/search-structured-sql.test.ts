import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { getTableColumns, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { Effect, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { describe, expect, it } from 'effect-rstest';
import { loadModule, parseSync } from 'libpg-query';

import {
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredKeys,
  searchStructuredMembers,
  searchStructuredScopes,
  searchStructuredTypoTerms,
  searchStructuredValueSummaries,
} from '../../src/db/schema.ts';
import { CoreSearchStaffEntryWriteColumnsSchema } from '../../src/search/foundation/contracts.ts';
import { CoreSearchProjectionHitSchema } from '../../src/search/projection.ts';
import {
  CoreSearchStructuredCursorSchema,
  CoreSearchStructuredDocumentSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredCursorInput,
  CoreSearchStructuredProfileInput,
} from '../../src/search/structured/contracts.ts';
import {
  STRUCTURED_CODE_FOLD_SQL,
  structuredCodeHasPrefix,
  structuredCodePrefixRanges,
} from '../../src/search/structured/code-prefix.ts';
import type { StructuredPageWindow } from '../../src/search/structured/evaluate.ts';
import { structuredFacetUnitKey, structuredValueKey } from '../../src/search/structured/model.ts';
import type {
  CompiledStructuredQuery,
  LeafFormula,
  ResolvedCountRequest,
  ResolvedFilter,
  ResolvedOrder,
  StructuredIndexDocument,
  TsQueryNode,
} from '../../src/search/structured/model.ts';
import {
  STRUCTURED_KEY_KIND_TERM,
  structuredCandidatesSql,
  structuredCodeProbesSql,
  structuredKeyLookupStatement,
  structuredNumberSummaryKey,
  structuredPublicResourcesStatement,
  structuredStaffTypoFrequencyStatement,
  structuredStaffTypoTermsStatement,
  structuredStaffUnitsStatement,
  structuredStaffVisibleKeysStatement,
  structuredTextArrayLiteral,
  structuredTypoLookupStatement,
} from '../../src/search/structured/sql/candidates.ts';
import type { StructuredSqlPlan, StructuredSqlVisibility } from '../../src/search/structured/sql/candidates.ts';
import {
  structuredCountColumn,
  structuredCountExpressions,
  structuredRangeCountRelations,
  structuredTermsCountRelations,
} from '../../src/search/structured/sql/counts.ts';
import {
  structuredKeysetSql,
  structuredIsNameBrowse,
  structuredOrderBySql,
  structuredPageDetailsStatement,
  structuredPageRelations,
  structuredPageStatement,
  structuredRankedSql,
  structuredTierPriorities,
} from '../../src/search/structured/sql/order.ts';
import type { StructuredPageRow } from '../../src/search/structured/sql/order.ts';
import {
  structuredAggSql,
  structuredDocSql,
  structuredPathsSql,
  structuredResultSql,
} from '../../src/search/structured/sql/paths.ts';
import {
  STRUCTURED_RETIRE_TABLES,
  structuredRetireIndexEntriesStatement,
  structuredRetireScopeStatement,
  structuredRetireStaffEpochsStatement,
  structuredRetireTableStatement,
  structuredStaffRetirableScopesStatement,
} from '../../src/search/structured/sql/retire.ts';
import {
  structuredAllocateIdsStatement,
  structuredCodesInsertStatement,
  structuredDocumentRows,
  structuredEntriesInsertStatement,
  structuredEntryDeleteStatement,
  structuredKeysInsertStatement,
  structuredMembersInsertStatement,
  structuredRoleSpanTriples,
  structuredRoleSpansOf,
  structuredScopeInsertStatement,
  structuredScopeStatement,
  structuredStaffEntryJson,
  structuredTextSegmentsInsertStatement,
  structuredTypoFrequencyStatement,
  structuredTypoTermsUpsertStatement,
  structuredValueSegmentsInsertStatement,
  structuredValueSummariesInsertStatement,
} from '../../src/search/structured/sql/write.ts';
import { evaluateTsQuery } from '../../src/search/structured/tsquery.ts';

const dialect = new PgDialect();
const render = (statement: SQL) => dialect.sqlToQuery(statement);

const tenantId = '10000000-0000-4000-8000-000000000001';
const entryId = '20000000-0000-4000-8000-000000000002';
/** Scope 43 is `17` in base 36: every full-vector lexeme carries the prefix `17|`. */
const scope = { scopeId: '43', tenantId };
const SCOPE_PARAMS = [tenantId, '43'];
/** The row handle a continuation names. */
const anchorRowId = '30000000-0000-4000-8000-000000000003';
const unit = {
  projectionKey: 'test.products',
  sliceKey: 'store-one/cs',
  sourceModuleKey: 'test.catalog',
  sourceResourceType: 'test.catalog.product',
  tenantId,
  writerModuleKey: 'test.discovery',
};
const UNIT_PARAMS = [
  tenantId,
  'test.catalog',
  'test.catalog.product',
  'test.discovery',
  'test.products',
  'store-one/cs',
];

const lexeme = (text: string): TsQueryNode => ({ kind: 'lexeme', prefix: false, text });
const leaf = (index: number): LeafFormula => ({ index, kind: 'leaf' });

/*
 * Query "triko červené" over a clothing slice. Leaves: `triko`, `cervene` (surface) and the
 * attested lexeme of "červený". The direct level needs both surface tokens; the morphology level
 * admits the inflected form for the second slot.
 */
const TRIKO = lexeme('t:triko');
const CERVENE = lexeme('t:cervene');
const CERVENY = lexeme('m:1a');
const leaves = [TRIKO, CERVENE, CERVENY];
const tierFormulas: CompiledStructuredQuery['tierFormulas'] = [
  { formula: { items: [leaf(0), leaf(1)], kind: 'and' }, mechanism: 'direct' },
  { formula: { items: [leaf(0), { items: [leaf(1), leaf(2)], kind: 'or' }], kind: 'and' }, mechanism: 'morphology' },
];
const weighted = (node: TsQueryNode, weights: 'A' | 'AB' | 'ABC'): TsQueryNode =>
  node.kind === 'lexeme' ? { ...node, weights } : node;
const scoreOf = (node: TsQueryNode) => [weighted(node, 'A'), weighted(node, 'AB'), weighted(node, 'ABC')] as const;
const scoreQueries = [
  [scoreOf(TRIKO), scoreOf(TRIKO)],
  [scoreOf(CERVENE), scoreOf(CERVENY)],
];
const prefilter: TsQueryNode = { items: [TRIKO, { items: [CERVENE, CERVENY], kind: 'or' }], kind: 'and' };

const RED = structuredValueKey('color', 'red');
const BLUE = structuredValueKey('color', 'blue');
const SIZE_XL = structuredValueKey('size', 'XL');
const BRAND = structuredValueKey('brand', "O'Neil");
const WIDTH_CM = structuredFacetUnitKey('width', 'cm');

const relevance: ResolvedOrder = {
  adjustments: [],
  classWeights: { A: 100, B: 60, C: 30, D: 10 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
};

const textQuery: CompiledStructuredQuery = {
  counts: [],
  edges: [],
  filters: [],
  fingerprint: 'f'.repeat(64),
  leaves,
  order: relevance,
  prefilter,
  queryKey: 'triko cervene',
  scoreQueries,
  tierFormulas,
};
const withoutText = (candidateQuery?: TsQueryNode): CompiledStructuredQuery => ({
  counts: [],
  edges: [],
  filters: [],
  fingerprint: 'f'.repeat(64),
  leaves: [],
  order: { direction: 'asc', kind: 'name' },
  prefilter: candidateQuery,
  queryKey: null,
  scoreQueries: [],
  tierFormulas: [],
});
const browseQuery = withoutText();

const windowOf = (
  options: { after?: CoreSearchStructuredCursorInput; matchedMembers?: number; total?: boolean } = {},
): StructuredPageWindow => {
  const window = {
    include: { matchedMembers: options.matchedMembers ?? 3, total: options.total ?? false },
    pageSize: 24,
  };
  return options.after === undefined
    ? window
    : { ...window, after: Schema.decodeSync(CoreSearchStructuredCursorSchema)(options.after) };
};

const planOf = (compiled: CompiledStructuredQuery, overrides: Partial<StructuredSqlPlan> = {}): StructuredSqlPlan => ({
  compiled,
  exactTitle: true,
  numberKeyIds: new Map([[WIDTH_CM, 9]]),
  prefilter: compiled.prefilter,
  scope,
  termKeyIds: new Map([
    [RED, 4],
    [BLUE, 5],
    [SIZE_XL, 6],
    [BRAND, 8],
  ]),
  window: windowOf(),
  ...overrides,
});

const cursor = (rowId: string): CoreSearchStructuredCursorInput => ({
  activeRevision: '3',
  fingerprint: 'f'.repeat(64),
  invalidationRevision: '1',
  key: { rowId },
  scopeId: '43',
  version: 2,
});

/** SHA-256 of a statement's rendered text and parameters, to pin it exactly. */
const digest = (statement: SQL) => {
  const { params, sql: text } = render(statement);
  return Hex.encode(sha256(utf8ToBytes(JSON.stringify([text, params]))));
};
/** A statement with its parameter numbers blanked, to compare a part whose position varies. */
const unnumbered = (statement: string): string => statement.replaceAll(/\$\d+/gu, '$n');
/** The values of the parameters a pattern's `param` group numbers, in order of appearance. */
const paramsAt = (query: { readonly params: readonly unknown[]; readonly sql: string }, pattern: RegExp) =>
  Array.from(query.sql.matchAll(pattern), (match) => query.params[Number(match.groups?.['param']) - 1]);

describe('candidates and lookups', () => {
  it('reads text candidates through the definer routines with the scope-prefixed query as parameters', () => {
    const query = render(structuredCandidatesSql(planOf(textQuery)) ?? expect.fail('text read has candidates'));
    // The GIN lookup of the entries whose vector fits one row, united with the segment lookups of
    // the segmented entries: `and` intersects, `or` stays one lookup. The lookups are one relation
    // over one tsquery array, however many query parts there are.
    expect(query.sql).toBe(
      'select c.entry_id from core.search_structured_candidates($1::uuid, $2::bigint, $3::tsquery) c union (with lookup as (select l.ordinal::integer as ordinal, c.entry_id from unnest($4::tsquery[]) with ordinality l(query, ordinal) cross join lateral core.search_structured_segment_candidates($5::uuid, $6::bigint, l.query) c) select x.entry_id from ((select l.entry_id from lookup l where l.ordinal = 1) intersect (select l.entry_id from lookup l where l.ordinal = 2)) x)',
    );
    expect(query.params).toEqual([
      ...SCOPE_PARAMS,
      "'17|t:triko' & ( '17|t:cervene' | '17|m:1a' )",
      String.raw`{"'17|t:triko'","'17|t:cervene' | '17|m:1a'"}`,
      ...SCOPE_PARAMS,
    ]);
  });

  it('unites the probed codes and skips the routines when the prefilter is constantly false', () => {
    const codes = { compatibility: 'strict', prefixes: [], probes: ['TR-001'] } as const;
    const withCodes = render(
      structuredCandidatesSql(planOf({ ...textQuery, codes })) ?? expect.fail('code read has candidates'),
    );
    expect(withCodes.sql.endsWith(') x) union select k.entry_id from code k')).toBe(true);
    const unmatched = planOf(textQuery, { prefilter: { kind: 'false' } });
    expect(render(structuredCandidatesSql(unmatched) ?? expect.fail('text read has candidates'))).toEqual({
      params: [],
      sql: 'select null::uuid as entry_id where false',
    });
    expect(structuredCandidatesSql(planOf(browseQuery))).toBeUndefined();
  });

  it('groups the probed codes per entry and member, the probes bound as one array', () => {
    const query = render(
      structuredCodeProbesSql(scope, { compatibility: 'strict', prefixes: [], probes: ['TR-001', 'a"b'] }),
    );
    expect(query.sql).toBe(
      'select k.entry_id, k.member_ordinal, bool_or(k.state = \'current\') as cur, bool_or(k.state = \'historical\') as hist, false as pre from "core"."search_structured_codes" k where k.tenant_id = $1::uuid and k.scope_id = $2::bigint and k.code_value = any($3::text[]) group by k.entry_id, k.member_ordinal',
    );
    expect(query.params).toEqual([...SCOPE_PARAMS, String.raw`{"TR-001","a\"b"}`]);
  });

  it('probes the codes a probe starts as one folded range each, on the prefix index expression', () => {
    const prefixes = structuredCodePrefixRanges(['KVX20', '859400', 'z\u{10FFFF}', 'a\uD7FF']);
    expect(prefixes).toEqual([
      { from: 'kvx20', to: 'kvx21' },
      { from: '859400', to: '859401' },
      { from: 'z\u{10FFFF}', to: '{' },
      { from: 'a\uD7FF', to: 'a\uE000' },
    ]);
    expect(
      ['KVX2025-0001', 'kvx2', 'KVX21', '8594001234567'].map((code) => structuredCodeHasPrefix(prefixes, code)),
    ).toEqual([true, false, false, true]);
    const query = render(
      structuredCodeProbesSql(scope, { compatibility: 'strict', prefixes: prefixes.slice(0, 1), probes: ['KVX20'] }),
    );
    const folded = STRUCTURED_CODE_FOLD_SQL('k.code_value');
    expect(query.sql).toBe(
      `select k.entry_id, k.member_ordinal, bool_or(k.state = 'current' and k.code_value = any($1::text[])) as cur, bool_or(k.state = 'historical' and k.code_value = any($2::text[])) as hist, bool_or(((${folded} >= $3::text and ${folded} < $4::text))) as pre from "core"."search_structured_codes" k where k.tenant_id = $5::uuid and k.scope_id = $6::bigint and (k.code_value = any($7::text[]) or ((${folded} >= $8::text and ${folded} < $9::text))) group by k.entry_id, k.member_ordinal`,
    );
    expect(query.params.slice(2, 4)).toEqual(['kvx20', 'kvx21']);
  });

  it('quotes every array element, so separators, quotes, backslashes and NULL stay data', () => {
    expect(structuredTextArrayLiteral(['x,y', 'a"b', String.raw`c\d`, 'NULL', '{}', ''])).toBe(
      String.raw`{"x,y","a\"b","c\\d","NULL","{}",""}`,
    );
  });

  it('looks typo terms up through the definer routine with the delete keys as one bigint array', () => {
    const query = render(structuredTypoLookupStatement(scope, [12n, -9_007_199_254_740_993n]));
    expect(query.sql).toBe(
      'select t.term, t.doc_frequency from core.search_structured_typo_lookup($1::uuid, $2::bigint, $3::bigint[]) t',
    );
    expect(query.params).toEqual([...SCOPE_PARAMS, '{12,-9007199254740993}']);
  });

  it('resolves dictionary keys inside the scope', () => {
    const lookup = render(
      structuredKeyLookupStatement(scope, STRUCTURED_KEY_KIND_TERM, [
        { facetKey: 'color', unitKey: '', valueKey: 'red' },
        { facetKey: 'brand', unitKey: '', valueKey: "O'Neil" },
      ]),
    );
    expect(lookup.sql).toBe(
      'select k.key_id, k.facet_key, k.value_key, k.unit_key from unnest($1::text[], $2::text[], $3::text[]) r(facet_key, value_key, unit_key) join "core"."search_structured_keys" k on k.tenant_id = $4::uuid and k.scope_id = $5::bigint and k.kind = 2 and k.facet_key = r.facet_key and k.value_key = r.value_key and k.unit_key = r.unit_key',
    );
    expect(lookup.params).toEqual(['{"color","brand"}', `{"red","O'Neil"}`, '{"",""}', ...SCOPE_PARAMS]);
  });
});

/** The filters of one browse: a term filter, a range filter, a metric range and a range of a key the scope never allocated. */
const filteredBrowse: CompiledStructuredQuery = {
  ...browseQuery,
  filters: [
    { facet: 'color', kind: 'terms', valueKeys: [RED, structuredValueKey('color', 'never-indexed')] },
    {
      facet: 'width',
      facetUnit: WIDTH_CM,
      kind: 'range',
      max: { inclusive: false, value: '120' },
      min: { inclusive: true, value: '60.5' },
      unit: 'cm',
    },
    {
      kind: 'metric-range',
      max: { inclusive: true, value: '500' },
      members: 'matching',
      metric: 'price',
      metricIndex: 0,
    },
    { facet: 'depth', facetUnit: structuredFacetUnitKey('depth', 'cm'), kind: 'range', unit: 'cm' },
  ],
};
const PAGE_MODE = { details: false };
const DETAILS_MODE = { details: true };
const VISIBLE_CANDIDATES = sql`e.entry_id in (select c.entry_id from cand c)`;

describe('entry-level decisions and member paths', () => {
  it('evaluates every leaf on the prefixed full vector in one pass over its row vector or its segments', () => {
    const query = render(structuredDocSql(planOf({ ...textQuery, leaves: [TRIKO] }), VISIBLE_CANDIDATES));
    expect(query.sql).toContain('(1 = any(tf.held)) as l0');
    expect(query.sql).toContain(
      `from "core"."search_structured_entries" e where e.tenant_id = $1::uuid and e.scope_id = $2::bigint and e.unit_id is null and e.entry_id in (select c.entry_id from cand c)) x cross join lateral (select coalesce(array_agg(p.ordinal), '{}'::integer[]) as held from (select v.stored, v.stored as view, null::tsvector as positionless from (select v.stored || ''::tsvector as stored, v.segment from (select s.lexemes as stored, true as segment from "core"."search_structured_text_segments" s where x.segmented and s.entry_id = x.entry_id and s.vector_kind = 1 and s.member_ordinal = 0 union all select x.lex_full, false where not x.segmented) v offset 0) v offset 0) v cross join lateral (select p.ordinal::integer as ordinal from unnest($3::tsquery[], '{0}'::integer[]) with ordinality p(query, mode, ordinal) where (case p.mode when 0 then v.view @@ p.query when 1 then v.stored @@ p.query else v.positionless @@ p.query end) offset 0) p) tf`,
    );
    // Full-vector probes carry the scope prefix, on the row vector and on its segments alike.
    expect(query.params).toEqual([...SCOPE_PARAMS, String.raw`{"'17|t:triko'"}`]);
    const browse = render(structuredDocSql(planOf(browseQuery), sql`true`)).sql;
    expect(browse).not.toMatch(/ as l\d/u);
    expect(browse.startsWith('select r0.*, false as needs_members from (')).toBe(true);
  });

  it('takes a leaf from the document or from the one member, and the tier from the first level that holds', () => {
    const query = render(structuredPathsSql(planOf(textQuery), PAGE_MODE));
    // An entry nothing can tell members apart in is one virtual path, evaluated on its document row.
    expect(query.sql).toContain(
      'case when (d.l0 and d.l1) then 0 when (d.l0 and (d.l1 or d.l2)) then 1 end as text_tier, false as code_current, false as code_historical, false as code_prefix, 0 as fails from doc d where not d.needs_members union all ',
    );
    // Every other entry has one path per member: a leaf holds on the document or on that member,
    // every leaf decided in one pass over the member's row vector or its segments.
    expect(query.sql).toContain(
      'from (select s.lexemes as stored, true as segment from "core"."search_structured_text_segments" s where m.segmented and s.entry_id = m.entry_id and s.vector_kind = 3 and s.member_ordinal = m.ordinal union all select m.lexemes, false where not m.segmented) v offset 0) v offset 0) v cross join lateral (select p.ordinal::integer as ordinal from unnest($3::tsquery[], \'{0,0,0}\'::integer[]) with ordinality',
    );
    expect(query.sql).toContain(
      'cross join lateral (select (d.l0 or (1 = any(tm.held))) as b0, (d.l1 or (2 = any(tm.held))) as b1, (d.l2 or (3 = any(tm.held))) as b2) b',
    );
    expect(query.sql).toContain(
      'case when (b.b0 and b.b1) then 0 when (b.b0 and (b.b1 or b.b2)) then 1 end as text_tier, false as code_current, false as code_historical, false as code_prefix, 0 as fails from doc d cross join lateral (select m.* from "core"."search_structured_members" m where d.needs_members and m.entry_id = d.entry_id and m.tenant_id = $1::uuid and m.scope_id = $2::bigint offset 0) m cross join lateral',
    );
    expect(query.params).toEqual([...SCOPE_PARAMS, String.raw`{"'t:triko'","'t:cervene'","'m:1a'"}`]);
  });

  it('sets one failure bit per filter: terms by id overlap, range per (facet, unit) key, metric ranges none', () => {
    const doc = render(structuredDocSql(planOf(filteredBrowse), sql`true`));
    // The value the scope never allocated has no id; the unknown (facet, unit) key passes no path.
    expect(doc.params.slice(0, 4)).toEqual(['color', ...SCOPE_PARAMS, '{4}']);
    expect(doc.sql).toContain(' as r1, 0 as r3 from (');
    const query = render(structuredPathsSql(planOf(filteredBrowse), PAGE_MODE));
    expect(query.sql).toContain(
      '(case when d.t0 = 0 then 1 else 0 end) | (case when d.r1 = 0 then 2 else 0 end) | (case when d.r3 = 0 then 8 else 0 end) as fails from doc d where not d.needs_members',
    );
    expect(query.sql).toContain(
      'coalesce(m.value_ids && $5::integer[], false) end))) then 1 else 0 end) | (case when not (d.r1 = 2 or (d.r1 = 1 and exists (select 1 from (select n.v from unnest(m.num_ids, m.num_values) n(i, v) where n.i = $6::integer union all ',
    );
    expect(query.sql).toContain(
      'select n.v from "core"."search_structured_value_segments" s cross join lateral unnest(s.key_ids, s.num_values) n(i, v) where m.values_segmented and s.entry_id = m.entry_id and s.value_level = 2 and s.member_ordinal = m.ordinal and s.value_kind = 3 and s.facet_key = $7::text and s.tenant_id = $8::uuid and s.scope_id = $9::bigint and n.i = $10::integer) n where true and n.v >= $11::numeric and n.v < $12::numeric))) then 2 else 0 end) | (case when not (d.r3 = 2 or (d.r3 = 1 and false)) then 8 else 0 end) as fails',
    );
    expect(query.params).toEqual([
      'color',
      ...SCOPE_PARAMS,
      '{4}',
      '{4}',
      9,
      'width',
      ...SCOPE_PARAMS,
      9,
      '60.5',
      '120',
      ...SCOPE_PARAMS,
    ]);
    expect(query.sql.startsWith('select q.*, true as live from (')).toBe(true);
  });

  it('binds a strict code to the member of the path and a broad code to the entry', () => {
    const strict = planOf({ ...browseQuery, codes: { compatibility: 'strict', prefixes: [], probes: ['TR-001'] } });
    const strictPaths = render(structuredPathsSql(strict, PAGE_MODE)).sql;
    expect(strictPaths).toContain(
      'exists (select 1 from code c where c.entry_id = m.entry_id and c.cur and (c.member_ordinal is null or c.member_ordinal = m.ordinal)) as code_current, exists (select 1 from code c where c.entry_id = m.entry_id and c.hist and (c.member_ordinal is null or c.member_ordinal = m.ordinal)) as code_historical',
    );
    // A virtual path takes the product-level codes only: a member-level code makes the entry take member paths.
    expect(strictPaths).toContain(
      'd.pc as code_current, d.ph as code_historical, false as code_prefix, 0 as fails from doc d where not d.needs_members',
    );
    // With prefix lookup a path also holds by a code a probe starts, under the same compatibility.
    const prefixed = planOf({
      ...browseQuery,
      codes: { compatibility: 'strict', prefixes: [{ from: 'tr-0', to: 'tr-1' }], probes: ['TR-0'] },
    });
    const prefixedPaths = render(structuredPathsSql(prefixed, PAGE_MODE)).sql;
    expect(prefixedPaths).toContain('d.pp as code_prefix, 0 as fails from doc d where not d.needs_members');
    expect(prefixedPaths).toContain(
      'exists (select 1 from code c where c.entry_id = m.entry_id and c.pre and (c.member_ordinal is null or c.member_ordinal = m.ordinal)) as code_prefix',
    );
    expect(prefixedPaths).toContain(
      '(q.text_tier is not null or q.code_current or q.code_historical or q.code_prefix)',
    );
    expect(render(structuredDocSql(strict, sql`true`)).sql.startsWith('select r0.*, (r0.mc) as needs_members')).toBe(
      true,
    );
    const broad = planOf({ ...browseQuery, codes: { compatibility: 'broad', prefixes: [], probes: ['TR-001'] } });
    const broadPaths = render(structuredPathsSql(broad, PAGE_MODE)).sql;
    expect(broadPaths.split('d.ac as code_current, d.ah as code_historical').length).toBe(3);
    expect(broadPaths).not.toContain('c.member_ordinal = m.ordinal');
  });

  it('takes member paths only for an entry whose members the request can tell apart', () => {
    const needs = (compiled: CompiledStructuredQuery): string =>
      /^select r0\.\*, (?<needs>.*?) as needs_members from/u.exec(
        render(structuredDocSql(planOf(compiled), sql`true`)).sql,
      )?.groups?.['needs'] ?? expect.fail('doc decides member paths');
    expect(needs(browseQuery)).toBe('false');
    // Member text matters only while the document alone does not reach the best level.
    expect(needs(textQuery)).toBe('((r0.has_member_text and not (r0.l0 and r0.l1)))');
    // A filter or metric of a key the entry's summary marks varying (state 1) needs its members.
    expect(needs(filteredBrowse)).toBe('(r0.t0 = 1 or r0.r1 = 1 or r0.r3 = 1 or r0.qm0 = 1)');
    // The read of the page rows always evaluates every entry on its member paths.
    const details = render(structuredPathsSql(planOf(textQuery), DETAILS_MODE)).sql;
    expect(details).not.toContain('where not d.needs_members');
    expect(details).not.toContain('d.needs_members');
    expect(details).toContain('array[b.b0, b.b1, b.b2]::boolean[] as bits');
  });

  it('aggregates matched paths per entry: a metric is known only when every selected path knows it', () => {
    const compiled: CompiledStructuredQuery = {
      ...browseQuery,
      filters: [
        {
          kind: 'metric-range',
          max: { inclusive: true, value: '500' },
          members: 'matching',
          metric: 'price',
          metricIndex: 0,
        },
        {
          kind: 'metric-range',
          members: 'all',
          metric: 'stock',
          metricIndex: 2,
          min: { inclusive: false, value: '0' },
        },
      ],
    };
    const agg = render(structuredAggSql(planOf(compiled)));
    expect(agg.sql).toBe(
      'select p.entry_id, count(*) filter (where p.live and p.fails = 0) as matched_count, min(p.text_tier) filter (where p.live and p.fails = 0) as text_tier, coalesce(bool_or(p.code_current) filter (where p.live and p.fails = 0), false) as current_code, coalesce(bool_or(p.code_historical) filter (where p.live and p.fails = 0), false) as historical_code, case when bool_and(p.metrics[1] is not null) filter (where p.live and p.fails = 0) then min(p.metrics[1]) filter (where p.live and p.fails = 0) end as u0, case when bool_and(p.metrics[3] is not null) then min(p.metrics[3]) end as u2 from paths p group by p.entry_id',
    );
    // No per-entry array of members is built before the page limit.
    expect(agg.sql).not.toContain('array_agg');
    expect(agg.params).toEqual([]);
    const result = render(structuredResultSql(planOf(compiled)));
    expect(result.sql).toBe(
      'select a.* from agg a where a.matched_count > 0 and ((a.u0 is not null and a.u0 <= $1::numeric) and (a.u2 is not null and a.u2 > $2::numeric))',
    );
    expect(result.params).toEqual(['500', '0']);
  });
});

type RangeCountRequest = Extract<ResolvedCountRequest, { readonly kind: 'range' }>;
const rangeCount = (facet: string, unitKey: string, filterIndex: number | null): RangeCountRequest => ({
  facet,
  facetUnit: structuredFacetUnitKey(facet, unitKey),
  filterIndex,
  kind: 'range',
  unit: unitKey,
});
const rangeFilter = (facet: string, unitKey: string): ResolvedFilter => ({
  facet,
  facetUnit: structuredFacetUnitKey(facet, unitKey),
  kind: 'range',
  min: { inclusive: true, value: '5' },
  unit: unitKey,
});
/** The scalar expression of a grouped unbucketed range count read from relation `relation`. */
const groupedExpression = (relation: string, column: number) =>
  `(select jsonb_build_object('buckets', null::jsonb, 'max', trim_scale(max(e.hi${column}))::text, 'min', trim_scale(min(e.lo${column}))::text) from ${relation} e join agg a on a.entry_id = e.entry_id where (true and true))`;
const pathScans = (statement: string): number => statement.split('from paths p ').length - 1;
/** Value lookups of one key: every incidence read names the key id as a parameter. */
const lookupsOf = (query: { readonly params: readonly unknown[]; readonly sql: string }, keyId: number): number =>
  paramsAt(query, /n\.i = \$(?<param>\d+)::integer/gu).filter((id) => id === keyId).length;

describe('prospective counts', () => {
  const filtered: CompiledStructuredQuery = {
    ...browseQuery,
    counts: [
      { facet: 'color', filterIndex: 0, kind: 'terms', limit: 20 },
      {
        facet: 'brand',
        filterIndex: null,
        kind: 'terms',
        limit: 5,
        valueKeys: [BRAND, structuredValueKey('brand', 'Zara')],
      },
    ],
    filters: [
      { facet: 'color', kind: 'terms', valueKeys: [RED] },
      { facet: 'size', kind: 'terms', valueKeys: [SIZE_XL] },
    ],
  };

  it('counts all requested term facets in one pass, ignoring only the own filter of each facet', () => {
    const [req, lf, tv, tc] = structuredTermsCountRelations(planOf(filtered)).map(({ body, name }) => ({
      name,
      query: render(body),
    }));
    expect([req?.name, lf?.name, tv?.name, tc?.name]).toEqual(['req', 'lf', 'tv', 'tc']);
    expect(req?.query.sql).toBe(
      'select k.key_id, f.ci, f.own_bit, k.value_key from (values ($1::text, 0, 1, null::text[]), ($2::text, 1, 0, $3::text[])) f(facet_key, ci, own_bit, listed) join "core"."search_structured_keys" k on k.tenant_id = $4::uuid and k.scope_id = $5::bigint and k.kind = 2 and k.facet_key = f.facet_key and (f.listed is null or k.value_key = any(f.listed))',
    );
    expect(req?.query.params).toEqual(['color', 'brand', `{"O'Neil","Zara"}`, ...SCOPE_PARAMS]);
    expect(lf?.query).toEqual({
      params: ['{1}'],
      sql: 'select p.entry_id, bool_or(p.fails = 0) as matched, bit_or(p.fails) as lifted from paths p where p.live and (p.fails = 0 or p.fails = any($1::integer[])) group by p.entry_id',
    });
    expect(tv?.query.sql).toContain(
      'with product_values as materialized (select v.key_id, l.matched, l.lifted, l.entry_id from lf l',
    );
    expect(tv?.query.sql).toContain('from lf l join doc d on d.entry_id = l.entry_id cross join lateral (');
    expect(tv?.query.sql).toContain('own_values as materialized (');
    expect(tv?.query.sql).toContain(
      'select v.key_id, r.own_bit, v.entry_id from product_values v join req r on r.key_id = v.key_id where v.matched or (v.lifted & r.own_bit) <> 0 union all ',
    );
    expect(tv?.query.sql).toContain(
      'join req r on r.key_id = v.key_id where (v.fails & ~r.own_bit) = 0) x group by x.key_id, x.own_bit, x.entry_id',
    );
    expect(tc?.query).toEqual({
      params: [],
      sql: 'select a.key_id, count(*) filter (where (true)) as hyp, count(*) filter (where a.own_bit <> 0 and a.matched_count > 0 and true) as carried from (select key_id, own_bit, max(matched_count) over w as matched_count from (select entry_id, key_id, own_bit, null as matched_count from tv union all select entry_id, null, null, matched_count from agg) tv window w as (partition by entry_id)) a where a.key_id is not null group by a.key_id',
    });
    expect(structuredTermsCountRelations(planOf(browseQuery))).toEqual([]);
  });

  it('counts distinct carriers directly when no selection or metric needs real membership', () => {
    const compiled = { ...browseQuery, counts: filtered.counts.slice(1) };
    const [tv, tc] = structuredTermsCountRelations(planOf(compiled))
      .slice(2)
      .map(({ body }) => render(body));
    expect(tv?.sql).toContain('group by x.key_id, x.own_bit, x.entry_id');
    expect(tc?.sql).toBe('select key_id, count(*) as hyp, 0::bigint as carried from tv group by key_id');
  });

  it('keeps the per-bit fold for a single requested own bit', () => {
    const [, lf, tv] = structuredTermsCountRelations(planOf({ ...filtered, counts: filtered.counts.slice(0, 1) })).map(
      ({ body }) => render(body),
    );
    expect(lf).toEqual({
      params: ['{1}'],
      sql: 'select p.entry_id, b.own_bit from paths p cross join unnest($1::integer[]) b(own_bit) where p.live and (p.fails & ~b.own_bit) = 0 group by p.entry_id, b.own_bit',
    });
    expect(tv?.sql).toContain('join req r on r.key_id = v.key_id and r.own_bit = v.own_bit union all ');
  });

  it('keeps the per-bit fold even when the metric filter covers all members', () => {
    const compiled: CompiledStructuredQuery = {
      ...filtered,
      filters: [
        ...filtered.filters,
        {
          kind: 'metric-range',
          max: { inclusive: true, value: '500' },
          members: 'all',
          metric: 'price',
          metricIndex: 0,
        },
      ],
    };
    const [, lf] = structuredTermsCountRelations(planOf(compiled)).map(({ body }) => render(body));
    expect(lf?.params).toEqual(['{1,0}']);
    expect(lf?.sql).toContain('from paths p cross join unnest($1::integer[]) b(own_bit)');
  });

  it('adds the kept members under an own filter; lists keep request order, discovery sorts by count', () => {
    const [color, brand] = structuredCountExpressions(planOf(filtered)).map(render);
    expect(color?.sql).toBe(
      `(select coalesce(jsonb_agg(jsonb_build_array(x.value_key, x.n) order by x.n desc, x.value_key collate "C"), '[]'::jsonb) from (select r.value_key, coalesce(tc.hyp, 0) + (select n from size) - coalesce(tc.carried, 0) as n from req r join tc on tc.key_id = r.key_id where r.ci = 0 and coalesce(tc.hyp, 0) + (select n from size) - coalesce(tc.carried, 0) > 0 order by n desc, r.value_key collate "C" limit $1::integer) x)`,
    );
    expect(color?.params).toEqual([20]);
    expect(brand?.sql).toBe(
      `(select coalesce(jsonb_agg(jsonb_build_array(l.value_key, coalesce(tc.hyp, 0)) order by l.ord), '[]'::jsonb) from unnest($1::text[]) with ordinality l(value_key, ord) left join req r on r.ci = 1 and r.value_key = l.value_key left join tc on tc.key_id = r.key_id where l.ord <= $2::integer)`,
    );
    expect(brand?.params).toEqual([`{"O'Neil","Zara"}`, 5]);
  });

  it('recomputes a matching-scope metric over the hypothetical selection of every value', () => {
    const compiled: CompiledStructuredQuery = {
      ...filtered,
      filters: [
        ...filtered.filters,
        {
          kind: 'metric-range',
          max: { inclusive: true, value: '500' },
          members: 'matching',
          metric: 'price',
          metricIndex: 0,
        },
      ],
    };
    const [, lf, tv, tc] = structuredTermsCountRelations(planOf(compiled)).map(({ body }) => render(body));
    expect(lf?.sql).toContain(
      'select p.entry_id, b.own_bit, bool_and(p.metrics[1] is not null) as k0, min(p.metrics[1]) as m0 from paths p',
    );
    expect(tv?.sql).toContain('select x.key_id, x.own_bit, x.entry_id, bool_and(x.k0) as k0, min(x.m0) as m0 from (');
    expect(tc?.sql).toContain(
      'count(*) filter (where (true and (case when a.own_bit <> 0 and a.matched_count > 0 then a.u0 is not null and a.k0 and (least(a.m0, a.u0) is not null and least(a.m0, a.u0) <= $1::numeric) else a.k0 and (a.m0 is not null and a.m0 <= $2::numeric) end))) as hyp',
    );
    expect(tc?.sql).toContain(
      'count(*) filter (where a.own_bit <> 0 and a.matched_count > 0 and ((a.u0 is not null and a.u0 <= $3::numeric))) as carried',
    );
    expect(tc?.sql).toContain('max(u0) over w as u0');
    expect(tc?.sql).toContain('from tv union all select entry_id, null, null, null, null, matched_count, u0 from agg');
    expect(tc?.params).toEqual(['500', '500', '500']);
  });

  it('lifts the own range filter for the extremes and replaces it by each bucket for the bucket counts', () => {
    const compiled: CompiledStructuredQuery = {
      ...browseQuery,
      counts: [
        { buckets: ['60', '120'], facet: 'width', facetUnit: WIDTH_CM, filterIndex: 1, kind: 'range', unit: 'cm' },
      ],
      filters: [
        { facet: 'color', kind: 'terms', valueKeys: [RED] },
        { facet: 'width', facetUnit: WIDTH_CM, kind: 'range', max: { inclusive: true, value: '90' }, unit: 'cm' },
      ],
    };
    const [range] = structuredCountExpressions(planOf(compiled)).map(render);
    const statement = range?.sql ?? expect.fail('one range count');
    expect(
      statement.startsWith(
        "(select jsonb_build_object('buckets', (select jsonb_agg(coalesce(c.n, 0) order by g.bucket) from generate_series(0, 2) g(bucket) left join (select e.bucket, count(*) as n from (select b.bucket, p.entry_id from paths p join doc d on d.entry_id = p.entry_id cross join lateral (select distinct width_bucket(z.v, $1::numeric[]) as bucket from (",
      ),
    ).toBe(true);
    // Both the buckets and the extremes read the paths with the own range filter (bit 2) lifted.
    expect(statement.split('where p.live and (p.fails & ~2) = 0 group by').length).toBe(3);
    expect(statement).toContain(
      "'max', trim_scale(max(e.hi))::text, 'min', trim_scale(min(e.lo))::text) from (select p.entry_id, min(n.lo) as lo, max(n.hi) as hi from paths p",
    );
    // Every value of the (facet, unit) key is read by its key id: entry values, uniform values and member values.
    expect(range?.params[0]).toBe('{60,120}');
    expect(paramsAt(range ?? expect.fail('one range count'), /n\.i = \$(?<param>\d+)::integer/gu)).toEqual(
      Array.from({ length: 10 }, () => 9),
    );
  });

  describe('range counts that share an own filter bit', () => {
    const LENGTH_CM = structuredFacetUnitKey('length', 'cm');
    const LENGTH_MM = structuredFacetUnitKey('length', 'mm');
    const WEIGHT_KG = structuredFacetUnitKey('weight', 'kg');
    const WEIGHT_G = structuredFacetUnitKey('weight', 'g');
    const keyIds = new Map([
      [LENGTH_CM, 21],
      [LENGTH_MM, 22],
      [WEIGHT_KG, 23],
      [WEIGHT_G, 24],
    ]);
    const planWith = (counts: CompiledStructuredQuery['counts'], filters: readonly ResolvedFilter[]) =>
      planOf({ ...browseQuery, counts, filters }, { numberKeyIds: keyIds });
    /**
     * The page statement of the counts against the statement each count makes alone: the counts
     * rendered alone are the per-count pass every range count had before groups existed.
     */
    const compare = (counts: readonly RangeCountRequest[], filters: readonly ResolvedFilter[]) => {
      const together = render(structuredPageStatement(planWith(counts, filters)));
      const none = render(structuredPageStatement(planWith([], filters)));
      const alone = counts.map((count) => render(structuredPageStatement(planWith([count], filters))));
      const scansOf = (query: typeof none) => pathScans(query.sql) - pathScans(none.sql);
      const keyLookups = (query: typeof none, keyId: number) => lookupsOf(query, keyId) - lookupsOf(none, keyId);
      return {
        // Value lookups per key by the counts: together, and summed over the counts alone.
        lookups: [...keyIds.values()].map((keyId) => [
          keyLookups(together, keyId),
          alone.reduce((sum, query) => sum + keyLookups(query, keyId), 0),
        ]),
        // Scans of `paths` by the counts: together, and summed over the counts alone.
        scans: [scansOf(together), alone.reduce((sum, query) => sum + scansOf(query), 0)],
      };
    };
    const relationNames = (counts: readonly RangeCountRequest[], filters: readonly ResolvedFilter[]) =>
      structuredRangeCountRelations(planWith(counts, filters)).map(({ name }) => name);
    const expressions = (counts: readonly RangeCountRequest[], filters: readonly ResolvedFilter[]) =>
      structuredCountExpressions(planWith(counts, filters)).map((expression) => render(expression).sql);
    const aloneExpression = (count: RangeCountRequest, filters: readonly ResolvedFilter[]) =>
      expressions([count], filters)[0];

    it('reads every range count of an unfiltered listing from one pass with one lateral per key', () => {
      const counts = [
        rangeCount('length', 'cm', null),
        rangeCount('length', 'mm', null),
        rangeCount('weight', 'kg', null),
        rangeCount('weight', 'g', null),
      ];
      const filters = [{ facet: 'color', kind: 'terms', valueKeys: [RED] } as const];
      expect(relationNames(counts, filters)).toEqual(['rv0']);
      const [group] = structuredRangeCountRelations(planWith(counts, filters)).map(({ body }) => render(body).sql);
      const body = group ?? expect.fail('one group');
      expect(pathScans(body)).toBe(1);
      expect(body.split('left join lateral (select min(z.v) as lo, max(z.v) as hi from (').length - 1).toBe(4);
      expect(body).toContain(
        'select p.entry_id, min(n0.lo) as lo0, max(n0.hi) as hi0, min(n1.lo) as lo1, max(n1.hi) as hi1, min(n2.lo) as lo2, max(n2.hi) as hi2, min(n3.lo) as lo3, max(n3.hi) as hi3 from paths p join doc d on d.entry_id = p.entry_id left join lateral',
      );
      expect(body.endsWith(') n3 on true where p.live and p.fails = 0 group by p.entry_id')).toBe(true);
      expect(expressions(counts, filters)).toEqual(
        [0, 1, 2, 3].map(
          (column) =>
            `(select jsonb_build_object('buckets', null::jsonb, 'max', trim_scale(max(e.hi${column}))::text, 'min', trim_scale(min(e.lo${column}))::text) from rv0 e join agg a on a.entry_id = e.entry_id where (true and true))`,
        ),
      );
      // One scan of paths instead of four, and every key looked up exactly as often as alone.
      expect(compare(counts, filters)).toEqual({ lookups: [...keyIds.values()].map(() => [5, 5]), scans: [1, 4] });
    });

    it('keeps the own pass of each count when one range facet is filtered and the other is not', () => {
      const counts = [rangeCount('length', 'cm', 0), rangeCount('weight', 'kg', null)];
      const filters = [rangeFilter('length', 'cm')];
      expect(relationNames(counts, filters)).toEqual([]);
      expect(expressions(counts, filters)).toEqual(counts.map((count) => aloneExpression(count, filters)));
      expect(compare(counts, filters)).toEqual({
        lookups: [
          [5, 5],
          [0, 0],
          [5, 5],
          [0, 0],
        ],
        scans: [2, 2],
      });
    });

    it('keeps the own pass of a filtered facet while counts lifting the same filter share one pass', () => {
      const filters = [rangeFilter('length', 'cm'), rangeFilter('weight', 'kg')];
      const single = [rangeCount('length', 'cm', 0), rangeCount('weight', 'kg', 1)];
      expect(relationNames(single, filters)).toEqual([]);
      expect(expressions(single, filters)).toEqual(single.map((count) => aloneExpression(count, filters)));
      expect(compare(single, filters).scans).toEqual([2, 2]);
      // Both units of each filtered facet lift that facet's filter, so cm and mm share one pass
      // and kg and g share another, each key read once.
      const both = [
        rangeCount('length', 'cm', 0),
        rangeCount('length', 'mm', 0),
        rangeCount('weight', 'kg', 1),
        rangeCount('weight', 'g', 1),
      ];
      expect(relationNames(both, filters)).toEqual(['rv0', 'rv1']);
      expect(expressions(both, filters)).toEqual([
        groupedExpression('rv0', 0),
        groupedExpression('rv0', 1),
        groupedExpression('rv1', 0),
        groupedExpression('rv1', 1),
      ]);
      expect(compare(both, filters)).toEqual({ lookups: [...keyIds.values()].map(() => [5, 5]), scans: [2, 4] });
    });

    it('shares one pass between two units of one facet, filtered or not', () => {
      const units = [rangeCount('length', 'cm', null), rangeCount('length', 'mm', null)];
      expect(relationNames(units, [])).toEqual(['rv0']);
      expect(compare(units, [])).toEqual({
        lookups: [
          [5, 5],
          [5, 5],
          [0, 0],
          [0, 0],
        ],
        scans: [1, 2],
      });
      const filters = [rangeFilter('length', 'cm')];
      // Both counts lifting filter 0 share one pass, one lateral per distinct unit.
      const bothLift = [rangeCount('length', 'cm', 0), rangeCount('length', 'mm', 0)];
      expect(relationNames(bothLift, filters)).toEqual(['rv0']);
      expect(compare(bothLift, filters)).toEqual({
        lookups: [
          [5, 5],
          [5, 5],
          [0, 0],
          [0, 0],
        ],
        scans: [1, 2],
      });
    });

    it('keeps bucketed counts on their own pass and carries the folds of a matching metric filter', () => {
      const bucketed = { ...rangeCount('length', 'cm', null), buckets: ['50'] };
      const counts = [rangeCount('length', 'mm', null), bucketed, rangeCount('weight', 'kg', null)];
      const filters: readonly ResolvedFilter[] = [
        {
          kind: 'metric-range',
          max: { inclusive: true, value: '500' },
          members: 'matching',
          metric: 'price',
          metricIndex: 0,
        },
      ];
      expect(relationNames(counts, filters)).toEqual(['rv0']);
      const [group] = structuredRangeCountRelations(planWith(counts, filters)).map(({ body }) => render(body).sql);
      // The folds aggregate the same one row per lifted path as the per-count pass.
      expect(group).toContain(
        'max(n1.hi) as hi1, bool_and(p.metrics[1] is not null) as k0, min(p.metrics[1]) as m0 from paths p',
      );
      const [lengthMm, lengthCm, weightKg] = expressions(counts, filters);
      expect(lengthCm).toBe(aloneExpression(bucketed, filters));
      expect(lengthMm).toContain(
        'from rv0 e join agg a on a.entry_id = e.entry_id where (true and (e.k0 and (e.m0 is not null and e.m0 <= $1::numeric))))',
      );
      expect(weightKg).toContain(
        'from rv0 e join agg a on a.entry_id = e.entry_id where (true and (e.k0 and (e.m0 is not null and e.m0 <= $1::numeric))))',
      );
      // The same unit counted twice is looked up once.
      const twice = [rangeCount('weight', 'kg', null), rangeCount('weight', 'kg', null)];
      expect(compare(twice, [])).toEqual({
        lookups: [
          [0, 0],
          [0, 0],
          [5, 10],
          [0, 0],
        ],
        scans: [1, 2],
      });
    });
  });

  it('counts a metric over the members left once its own filter is lifted', () => {
    const compiled: CompiledStructuredQuery = {
      ...browseQuery,
      counts: [{ filterIndex: 0, kind: 'metric-range', members: 'matching', metric: 'price', metricIndex: 0 }],
      filters: [
        {
          kind: 'metric-range',
          max: { inclusive: true, value: '500' },
          members: 'matching',
          metric: 'price',
          metricIndex: 0,
        },
        {
          kind: 'metric-range',
          members: 'all',
          metric: 'stock',
          metricIndex: 2,
          min: { inclusive: false, value: '0' },
        },
      ],
    };
    const [metric] = structuredCountExpressions(planOf(compiled)).map(render);
    expect(metric?.sql).toBe(
      "(select jsonb_build_object('buckets', null::jsonb, 'max', trim_scale(max(a.u0))::text, 'min', trim_scale(min(a.u0))::text) from agg a where a.matched_count > 0 and ((a.u2 is not null and a.u2 > $1::numeric)) and a.u0 is not null)",
    );
    expect(metric?.params).toEqual(['0']);
  });
});

const metricOrder = (direction: 'asc' | 'desc'): ResolvedOrder => ({
  direction,
  kind: 'metric',
  members: 'matching',
  metric: 'price',
  metricIndex: 0,
});

describe('ordering and keyset', () => {
  it('orders relevance by protected tier, pin, negated score, title and identity in "C"', () => {
    expect(render(structuredOrderBySql(relevance, 'q', false)).sql).toBe(
      'q.k1, q.k2, q.k3, q.k4 collate "C", q.k5 collate "C"',
    );
    // A staff entry is identified by (resource, unit): the unit key is the last tie-break.
    expect(render(structuredOrderBySql(relevance, 'q', true)).sql).toBe(
      'q.k1, q.k2, q.k3, q.k4 collate "C", q.k5 collate "C", q.k6 collate "C"',
    );
    // The seek compares with the anchor row of this read, never with values a client sent.
    const keyset = render(structuredKeysetSql(relevance, 'q', 'a', false));
    expect(keyset).toEqual({
      params: [],
      sql: '((q.k1, q.k2, q.k3, q.k4 collate "C") > (a.k1, a.k2, a.k3, a.k4 collate "C") or ((q.k1, q.k2, q.k3, q.k4 collate "C") = (a.k1, a.k2, a.k3, a.k4 collate "C") and q.k5 collate "C" > a.k5 collate "C"))',
    });
    expect(render(structuredKeysetSql(relevance, 'q', 'a', true)).sql).toContain(
      'and (q.k5 collate "C", q.k6 collate "C") > (a.k5 collate "C", a.k6 collate "C")))',
    );
  });

  it('keeps unknown metrics last in both directions', () => {
    expect(render(structuredOrderBySql(metricOrder('asc'), 'q', false)).sql).toBe('q.k1, q.k3, q.k5 collate "C"');
    expect(render(structuredOrderBySql(metricOrder('desc'), 'q', false)).sql).toBe('q.k1, q.k3 desc, q.k5 collate "C"');
    // A known anchor (k1 = 0) is followed by greater metrics, then its ties, then every unknown;
    // an unknown anchor only by the unknowns after it.
    expect(render(structuredKeysetSql(metricOrder('asc'), 'q', 'a', false)).sql).toBe(
      '(q.k1 > a.k1 or (q.k1 = a.k1 and (a.k1 = 0 and q.k3 > a.k3 or ((a.k1 = 1 or q.k3 = a.k3) and q.k5 collate "C" > a.k5 collate "C"))))',
    );
    expect(render(structuredKeysetSql(metricOrder('desc'), 'q', 'a', false)).sql).toBe(
      '(q.k1 > a.k1 or (q.k1 = a.k1 and (a.k1 = 0 and q.k3 < a.k3 or ((a.k1 = 1 or q.k3 = a.k3) and q.k5 collate "C" > a.k5 collate "C"))))',
    );
    const ranked = render(structuredRankedSql(planOf({ ...browseQuery, order: metricOrder('asc') }))).sql;
    expect(ranked).toContain("''::text as k4");
    expect(ranked).not.toContain('d.title_sort as k4');
    expect(ranked).toContain('(case when r.u0 is null then 1 else 0 end) as k1, 0 as k2, r.u0 as k3');
    expect(render(structuredRankedSql(planOf({ ...browseQuery, order: relevance }))).sql).toContain(
      'd.title_sort as k4',
    );
  });

  it('orders names by folded key and title in the direction and the identity always ascending', () => {
    expect(render(structuredOrderBySql({ direction: 'desc', kind: 'name' }, 'q', false)).sql).toBe(
      'q.k3 collate "C" desc, q.k4 collate "C" desc, q.k5 collate "C"',
    );
    expect(render(structuredKeysetSql({ direction: 'asc', kind: 'name' }, 'q', 'a', false)).sql).toBe(
      '(q.k3 collate "C" > a.k3 collate "C" or (q.k3 collate "C" = a.k3 collate "C" and (q.k4 collate "C" > a.k4 collate "C" or (q.k4 collate "C" = a.k4 collate "C" and q.k5 collate "C" > a.k5 collate "C"))))',
    );
    expect(render(structuredKeysetSql({ direction: 'desc', kind: 'name' }, 'q', 'a', false)).sql).toBe(
      '(q.k3 collate "C" < a.k3 collate "C" or (q.k3 collate "C" = a.k3 collate "C" and (q.k4 collate "C" < a.k4 collate "C" or (q.k4 collate "C" = a.k4 collate "C" and q.k5 collate "C" > a.k5 collate "C"))))',
    );
  });

  it('shares identical tier scores but counts each occurrence of a repeated token', () => {
    const direct = scoreOf(TRIKO);
    const expanded = scoreOf(CERVENY);
    const compiled: CompiledStructuredQuery = {
      ...textQuery,
      scoreQueries: [
        [direct, expanded, expanded],
        [direct, direct, direct],
      ],
      tierFormulas: [...tierFormulas, { formula: leaf(2), mechanism: 'synonym' }],
    };
    const ranked = render(structuredRankedSql(planOf(compiled)));
    expect(ranked.sql).toContain('when r.text_tier in (0) then 2 * (case when ');
    expect(ranked.sql).toContain('when r.text_tier in (1, 2) then (case when ');
    expect(ranked.sql.match(/ then w\.a /gu)).toHaveLength(3);
    expect(ranked.sql).toContain('case r.text_tier when 0 then 2 when 1 then 3 when 2 then 4 end');
  });

  it('ranks by tier base, field score and clamped adjustment; the protected tier ignores pins and adjustments', () => {
    const order: ResolvedOrder = {
      ...relevance,
      adjustments: [
        { amount: 250_000, kind: 'boost', selector: { kind: 'term', valueKey: BRAND } },
        { amount: 40, kind: 'bury', selector: { kind: 'resources', resourceIds: ['product-9'] } },
        { kind: 'pin', order: 2, resourceId: 'product-7' },
      ],
      priorities: ['direct', 'exact_title', 'morphology', 'historical_code', 'synonym', 'typo'],
    };
    const compiled: CompiledStructuredQuery = {
      ...textQuery,
      codes: { compatibility: 'strict', prefixes: [], probes: ['TR-001'] },
      order,
    };
    expect(structuredTierPriorities(compiled)).toEqual(order.priorities);
    const ranked = render(structuredRankedSql(planOf(compiled)));
    // A title the caller may not see forms no exact-title tier.
    expect(ranked.sql).toContain(
      'least(case when not d.hidden_title and d.title_key = $1::text then 1 end, case when r.historical_code then 3 end, case r.text_tier when 0 then 0 when 1 then 2 end) as tier_pos',
    );
    // The field score reads the short vector, inline or on its segments, in one pass for every slot,
    // level and weight class; the class weights are bound once.
    expect(ranked.sql).toContain(
      '(case when r.text_tier in (0) then (case when (1 = any(ts.held)) then w.a when (2 = any(ts.held)) then w.b when (3 = any(ts.held)) then w.c else w.d end) + ',
    );
    expect(ranked.sql).toContain(
      'cross join (select $9::integer as a, $10::integer as b, $11::integer as c, $12::integer as d) w cross join lateral (select coalesce(array_agg(p.ordinal), \'{}\'::integer[]) as held from (select v.stored, v.stored as view, null::tsvector as positionless from (select v.stored || \'\'::tsvector as stored, v.segment from (select s.lexemes as stored, true as segment from "core"."search_structured_text_segments" s where e.segmented and s.entry_id = e.entry_id and s.vector_kind = 2 and s.member_ordinal = 0 union all select e.lex_short, false where not e.segmented) v offset 0) v offset 0) v',
    );
    expect(ranked.sql).toContain(
      'greatest(-1000000, least(1000000, (case when r.s0 then $2::integer else 0 end) + (case when d.resource_id = any($3::text[]) then $4::integer else 0 end))) as adjustment, coalesce(case d.resource_id when $5::text then $6::integer end, 32767) as pin',
    );
    expect(ranked.sql).toContain(
      '(case when x.current_code then 0 else 1 end) as k1, (case when x.current_code then 32767 else x.pin end) as k2, -(case when x.current_code then x.score else coalesce((5 - x.tier_pos) * 100000, 0) + x.score + x.adjustment end) as k3 from (',
    );
    // One score query per slot, level and weight class, each probed once on the short vector.
    expect(ranked.params).toEqual([
      'triko cervene',
      250_000,
      '{"product-9"}',
      -40,
      'product-7',
      2,
      ...SCOPE_PARAMS,
      100,
      60,
      30,
      10,
      String.raw`{"'t:triko':A","'t:triko':AB","'t:triko':ABC","'t:cervene':A","'t:cervene':AB","'t:cervene':ABC","'m:1a':A","'m:1a':AB","'m:1a':ABC"}`,
    ]);
    // The boosted value is read on matched paths only.
    expect(render(structuredAggSql(planOf(compiled))).sql).toContain(
      'coalesce(bool_or(p.s0) filter (where p.live and p.fails = 0), false) as s0',
    );
  });
});

/** The distinct leaf indexes a pattern's `leaf` group names in a statement, ascending. */
const numbered = (statement: string, pattern: RegExp): readonly number[] =>
  [...new Set(Array.from(statement.matchAll(pattern), (match) => Number(match.groups?.['leaf'])))].toSorted(
    (left, right) => left - right,
  );

/** Names of the relations of a page statement, in statement order. */
const relations = (plan: StructuredSqlPlan): readonly string[] =>
  structuredPageRelations(plan).map(
    (relation) => /^(?<name>\w+) as \(/u.exec(render(relation).sql)?.groups?.['name'] ?? expect.fail('named relation'),
  );

/** The end of a page statement without total or counts: the page rows joined to their index rows. */
const HYDRATED_PAGE =
  'from page h join "core"."search_index_entries" i on i.tenant_id = $n::uuid and i.search_index_entry_id = h.entry_id and i.structured_scope_id = $n::bigint) as hits, null::integer as anchored, null::integer as total';

/** The columns an insert statement names that its Drizzle table does not declare. */
const undeclaredColumns = (table: PgTable, statement: SQL): readonly string[] => {
  const declared = new Set(Object.values(getTableColumns(table)).map(({ name }) => name));
  const inserted = /^insert into \S+ (?:as \w+ )?\((?<columns>[^)]+)\)/u.exec(render(statement).sql);
  const columns = inserted?.groups?.['columns']?.split(', ') ?? expect.fail('statement names its columns');
  return columns.filter((name) => !declared.has(name));
};

describe('page statement', () => {
  const compiled: CompiledStructuredQuery = {
    ...textQuery,
    codes: { compatibility: 'strict', prefixes: [], probes: ['TR-001'] },
    counts: [{ facet: 'color', filterIndex: 0, kind: 'terms', limit: 20 }],
    filters: [{ facet: 'color', kind: 'terms', valueKeys: [RED] }],
  };
  /** A pin, boosts by a facet value (one unallocated) and a bury by Product. */
  const boosted: CompiledStructuredQuery = {
    ...compiled,
    order: {
      ...relevance,
      adjustments: [
        { kind: 'pin', order: 0, resourceId: 'product-7' },
        { amount: 500, kind: 'boost', selector: { kind: 'term', valueKey: BRAND } },
        { amount: 40, kind: 'bury', selector: { kind: 'resources', resourceIds: ['product-9'] } },
        { amount: 70, kind: 'boost', selector: { kind: 'term', valueKey: structuredValueKey('brand', 'unknown') } },
      ],
    },
  };
  const shopperWindow = windowOf({ total: true });

  it('returns hits, total and counts from one statement over one candidate set', () => {
    const plan = planOf(compiled, { window: windowOf({ after: cursor(anchorRowId), total: true }) });
    expect(relations(plan)).toEqual([
      'code',
      'cand',
      'doc',
      'paths',
      'agg',
      'result',
      'size',
      'req',
      'lf',
      'tv',
      'tc',
      'ranked',
      'anchor',
      'page',
    ]);
    const query = render(structuredPageStatement(plan));
    expect(query.sql.startsWith('with code as (select k.entry_id, k.member_ordinal')).toBe(true);
    // Only the two count incidence streams are fenced before the dictionary join.
    expect(
      query.sql
        .matchAll(/\b(?<name>\w+) as materialized/gu)
        .map(({ groups }) => groups?.['name'])
        .toArray(),
    ).toEqual(['product_values', 'own_values']);
    // The anchor is the row handle, resolved in this read; the page seeks the rows after it.
    expect(unnumbered(query.sql)).toContain(
      'anchor as (select q.* from ranked q where q.entry_id = $n::uuid), page as (select q.* from ranked q join anchor a on ((q.k1, q.k2, q.k3, q.k4 collate "C") > (a.k1, a.k2, a.k3, a.k4 collate "C") or ',
    );
    expect(query.sql).toContain('order by q.k1, q.k2, q.k3, q.k4 collate "C", q.k5 collate "C" limit ');
    expect(query.params).toContain(anchorRowId);
    expect(query.sql).toContain(
      "'pinned', (h.k1 = 1 and h.k2 <> 32767), 'protected', (h.k1 = 0), 'textLevel', h.text_tier, 'tierPosition', h.tier_pos) order by h.k1, h.k2, h.k3, h.k4 collate \"C\", h.k5 collate \"C\"), '[]'::jsonb) from page h join ",
    );
    // An anchor this read does not hold is reported, the total and counts are over the whole result.
    expect(query.sql).toContain(
      ' as hits, (select count(*) from anchor)::integer as anchored, (select n from size) as total, (select coalesce(jsonb_agg(',
    );
    // The population is counted once, however many columns read its size: the total and the
    // lifted terms count both read `size` instead of counting `result` one more time each.
    expect([...query.sql.matchAll(/count\(\*\)[^)]* from result/gu)]).toHaveLength(1);
    expect(query.sql).toContain('size as (select count(*)::integer as n from result)');
    // Three readers of that one count: the total, the lifted count's value and its `> 0` filter.
    expect([...query.sql.matchAll(/select n from size/gu)]).toHaveLength(3);
    expect(query.sql.endsWith(' as c0')).toBe(true);
    // Members, codes and occurrences of the page rows are read by the details statement only; the
    // only arrays built are the ordinals of the text probes that hold.
    expect(query.sql).not.toContain('search_structured_occurrences');
    expect(query.sql.replaceAll('array_agg(p.ordinal)', '')).not.toContain('array_agg');
    // Page size 24 reads 25 rows.
    expect(query.params).toContain(25);
  });

  it('browses the whole scope without a candidate relation, a tier or a total', () => {
    const plan = planOf(browseQuery);
    expect(relations(plan)).toEqual(['doc', 'paths', 'agg', 'result', 'ranked', 'page']);
    const query = render(structuredPageStatement(plan));
    expect(query.sql).toContain('null::integer as tier_pos');
    expect(query.sql).toContain(
      '0 as k1, 0 as k2, d.title_key as k3 from result r join doc d on d.entry_id = r.entry_id',
    );
    expect(query.sql).toContain("'pinned', false, 'protected', false");
    // The hit document comes from the index row of the page rows only.
    expect(unnumbered(query.sql).endsWith(HYDRATED_PAGE)).toBe(true);
    expect(query.params.slice(-2)).toEqual(SCOPE_PARAMS);
  });

  it('returns the index row of every hit, and reads the evidence path of the page rows only', () => {
    const query = render(structuredPageStatement(planOf(textQuery)));
    expect(query.sql).toContain(
      "jsonb_agg(jsonb_build_object('document', jsonb_build_object('bodyText', i.body_text, 'facetsJson', i.facets_json, 'legalEntityId', i.legal_entity_id, 'projectionVersion', i.projection_version::text, 'sourceModuleKey', i.source_module_key, 'sourceResourceId', i.source_resource_id, 'sourceResourceType', i.source_resource_type, 'tenantId', i.tenant_id, 'title', i.title, 'writerModuleKey', i.writer_module_key), 'entryId', h.entry_id",
    );
    // The hydration join belongs to the returned page only.
    expect(query.sql.split('"core"."search_index_entries"').length).toBe(2);
    // Every leaf a tier formula reads is a leaf bit the paths define from the document bit.
    const leafIndexes = textQuery.leaves.map((_, index) => index);
    expect(numbered(query.sql, / as b(?<leaf>\d+)\b/gu)).toEqual(leafIndexes);
    expect(numbered(query.sql, /\bb\.b(?<leaf>\d+)\b/gu)).toEqual(leafIndexes);
    expect(numbered(query.sql, /\(d\.l(?<leaf>\d+) or \(\d+ = any\(tm\.held\)\)\)/gu)).toEqual(leafIndexes);

    const details = render(structuredPageDetailsStatement(planOf(textQuery), [anchorRowId]));
    // Only the named page rows, every one on its member paths with the leaf bits of each path.
    expect(unnumbered(details.sql)).toContain(
      'unnest($n::uuid[]) p(entry_id) cross join lateral (select e.* from "core"."search_structured_entries" e where e.entry_id = p.entry_id and e.tenant_id = $n::uuid and e.scope_id = $n::bigint offset 0)',
    );
    expect(details.params).toContain(`{"${anchorRowId}"}`);
    expect(details.sql).toContain('array[b.b0, b.b1, b.b2]::boolean[] as bits');
    // The evidence path: the lowest-ordinal matched path at the best lexical level.
    expect(details.sql).toContain(
      'left join lateral (select p.ordinal, p.bits from paths p where p.entry_id = d.entry_id and p.live and p.fails = 0 and p.text_tier is not null order by p.text_tier, p.ordinal limit 1) ev on true',
    );
    // Only lexemes that are leaf operands are returned, the scope prefix `17|` cut from document
    // lexemes (from character 4) and none from member lexemes (from character 1).
    expect(details.params).toContain('{"t:triko","t:cervene","m:1a"}');
    expect(new Set(paramsAt(details, /substr\(u\.lexeme, \$(?<param>\d+)::integer\)/gu))).toEqual(new Set([4, 1]));
  });

  it('pins the shopper statements with boosts and buries without Explain attribution', () => {
    const shopper = planOf(boosted, { window: shopperWindow });
    // The page digest includes the terms membership window; the details statement is unchanged.
    expect([
      digest(structuredPageStatement(shopper)),
      digest(structuredPageDetailsStatement(shopper, [anchorRowId])),
    ]).toEqual([
      'cac565f754dae07dc7c227cae6588a23766f80c59ed5b98704a9eb7372547414',
      '27ad01b66a5de0637709877dd599575d2c23489bcb320bf1012d6308b7e6f88d',
    ]);
  });

  it('runs a shopper read with boosts unchanged; only an explanation adds the attribution to the details', () => {
    const shopper = planOf(boosted, { window: shopperWindow });
    const explanation = planOf(boosted, {
      window: { ...shopperWindow, include: { ...shopperWindow.include, adjustments: true } },
    });
    // The page statement, which ranks with the boosts, is the same text with the same parameters.
    expect(render(structuredPageStatement(explanation))).toEqual(render(structuredPageStatement(shopper)));
    const shopperDetails = render(structuredPageDetailsStatement(shopper, [anchorRowId]));
    const explanationDetails = render(structuredPageDetailsStatement(explanation, [anchorRowId]));
    expect(shopperDetails.sql).not.toContain("'adjustments'");
    // A term selector holds on a matched path of the row, a resource one on the row, an unallocated value never; the
    // pin is not an adjustment of the score.
    const attribution =
      "'adjustments', to_jsonb(array_remove(array[case when exists (select 1 from paths p where p.entry_id = d.entry_id and p.live and p.fails = 0 and p.s0) then 1 end, case when d.resource_id = any($n::text[]) then 2 end, case when exists (select 1 from paths p where p.entry_id = d.entry_id and p.live and p.fails = 0 and false) then 3 end]::integer[], null)), ";
    expect(unnumbered(explanationDetails.sql)).toContain(`jsonb_build_object(${attribution}'codePrefix', `);
    // Without the attribution and its one parameter the explanation's details are the shopper's.
    expect(unnumbered(explanationDetails.sql).replace(attribution, '')).toBe(unnumbered(shopperDetails.sql));
    expect(explanationDetails.params.filter((param) => param !== '{"product-9"}')).toEqual(shopperDetails.params);
    expect(explanationDetails.params.length).toBe(shopperDetails.params.length + 1);
  });

  it('names every count column of the row by the index of its request', () => {
    const counted: CompiledStructuredQuery = {
      ...compiled,
      counts: [
        { facet: 'color', filterIndex: 0, kind: 'terms', limit: 20 },
        { buckets: ['50'], facet: 'width', facetUnit: WIDTH_CM, filterIndex: null, kind: 'range', unit: 'cm' },
      ],
    };
    const query = render(structuredPageStatement(planOf(counted)));
    expect(query.sql).toContain(`) as ${structuredCountColumn(0)}, (select jsonb_build_object('buckets', `);
    expect(query.sql.endsWith(` as ${structuredCountColumn(1)}`)).toBe(true);
    // The row a driver returns for that statement: each count is read under its own column.
    const row: StructuredPageRow = {
      anchored: null,
      c0: [
        ['red', 3],
        ['blue', 1],
      ],
      c1: { buckets: [2, 1], max: '60.5', min: '40' },
      hits: [],
      total: null,
    };
    expect(row[structuredCountColumn(0)]).toEqual([
      ['red', 3],
      ['blue', 1],
    ]);
    expect(row[structuredCountColumn(1)]).toEqual({ buckets: [2, 1], max: '60.5', min: '40' });
    expect(row[structuredCountColumn(2)]).toBeUndefined();
  });

  it('reads an ascending name browse straight from the order index of the scope', () => {
    const plan = planOf(browseQuery, { window: windowOf({ matchedMembers: 0 }) });
    expect(structuredIsNameBrowse(plan)).toBe(true);
    expect(relations(plan)).toEqual(['page']);
    const query = render(structuredPageStatement(plan));
    expect(
      query.sql.startsWith(
        'with page as (select e.entry_id, null::integer as text_tier, 0 as k1, 0 as k2, e.title_key as k3, e.title_sort as k4, e.resource_id as k5, null::text as k6, null::integer as tier_pos, null::numeric as metric, 0 as hidden, e.title_sort as title, null::text as module_key, null::text as resource_type, null::text as source_revision from "core"."search_structured_entries" e where e.tenant_id = $1::uuid and e.scope_id = $2::bigint and e.unit_id is null order by left(e.title_key, 128) collate "C", e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C" limit $3::integer)',
      ),
    ).toBe(true);
    expect(unnumbered(query.sql).endsWith(HYDRATED_PAGE)).toBe(true);
    expect(query.sql).not.toContain('search_structured_members');
    expect(query.sql).not.toContain('group by');
    expect(query.params).toEqual([...SCOPE_PARAMS, 25, ...SCOPE_PARAMS]);

    const next = planOf(browseQuery, { window: windowOf({ after: cursor(anchorRowId), matchedMembers: 0 }) });
    expect(relations(next)).toEqual(['anchor', 'page']);
    const continued = render(structuredPageStatement(next));
    // The anchor is the entry of the row handle in the scope; the seek takes its indexed prefix,
    // derived in PostgreSQL, and then its complete name order.
    expect(continued.sql).toContain(
      'with anchor as (select left(e.title_key, 128) collate "C" as k0, e.title_key as k3, e.title_sort as k4, e.resource_id as k5 from "core"."search_structured_entries" e where e.tenant_id = $1::uuid and e.scope_id = $2::bigint and e.unit_id is null and e.entry_id = $3::uuid)',
    );
    expect(continued.sql).toContain(
      'where e.tenant_id = $4::uuid and e.scope_id = $5::bigint and e.unit_id is null and left(e.title_key, 128) collate "C" >= (select a.k0 from anchor a) and (left(e.title_key, 128) collate "C", e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C") > (select a.k0, a.k3 collate "C", a.k4 collate "C", a.k5 collate "C" from anchor a) order by left(e.title_key, 128) collate "C", e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C" limit $6::integer)',
    );
    expect(continued.params.slice(0, 6)).toEqual([...SCOPE_PARAMS, anchorRowId, ...SCOPE_PARAMS, 25]);
  });

  it('keeps the path evaluation for every browse the order index cannot answer alone', () => {
    const lean = windowOf({ matchedMembers: 0 });
    const browses: readonly StructuredSqlPlan[] = [
      planOf(browseQuery),
      planOf(browseQuery, { window: windowOf({ matchedMembers: 0, total: true }) }),
      planOf({ ...browseQuery, order: { direction: 'desc', kind: 'name' } }, { window: lean }),
      planOf({ ...browseQuery, filters: [{ facet: 'color', kind: 'terms', valueKeys: [RED] }] }, { window: lean }),
      planOf(
        { ...browseQuery, counts: [{ facet: 'color', filterIndex: null, kind: 'terms', limit: 20 }] },
        { window: lean },
      ),
      planOf({ ...browseQuery, codes: { compatibility: 'broad', prefixes: [], probes: ['TR-001'] } }, { window: lean }),
      planOf(withoutText(TRIKO), { window: lean }),
      planOf(textQuery, { window: lean }),
    ];
    expect(browses.map(structuredIsNameBrowse)).toEqual(browses.map(() => false));
    expect(browses.map((plan) => relations(plan).includes('paths'))).toEqual(browses.map(() => true));
  });

  it('reports the order metric as canonical decimal text and orders an unknown metric last', () => {
    const order: ResolvedOrder = { direction: 'desc', kind: 'metric', members: 'all', metric: 'price', metricIndex: 1 };
    const query = render(structuredPageStatement(planOf({ ...browseQuery, order })));
    expect(query.sql).toContain('case when bool_and(p.metrics[2] is not null) then min(p.metrics[2]) end as u1');
    expect(query.sql).toContain(
      'r.u1 as metric, (case when r.u1 is null then 1 else 0 end) as k1, 0 as k2, r.u1 as k3',
    );
    expect(query.sql).toContain("'metric', trim_scale(h.metric)::text");
  });

  it('never writes request text into the statement', () => {
    const hostile = "x'); drop table core.tenants; --";
    const injected: CompiledStructuredQuery = {
      ...compiled,
      codes: { compatibility: 'broad', prefixes: [], probes: [hostile] },
      counts: [
        {
          facet: hostile,
          filterIndex: null,
          kind: 'terms',
          limit: 5,
          valueKeys: [structuredValueKey(hostile, hostile)],
        },
      ],
      leaves: [lexeme(`t:${hostile}`)],
      order: {
        ...relevance,
        adjustments: [
          { kind: 'pin', order: 0, resourceId: hostile },
          { amount: 5, kind: 'boost', selector: { kind: 'resources', resourceIds: [hostile] } },
        ],
      },
      prefilter: lexeme(`t:${hostile}`),
      queryKey: hostile,
      scoreQueries: [[scoreOf(lexeme(`t:${hostile}`))]],
      tierFormulas: [{ formula: leaf(0), mechanism: 'direct' }],
    };
    const plan = planOf(injected, { window: windowOf({ after: cursor(anchorRowId) }) });
    const statements = [structuredPageStatement(plan), structuredPageDetailsStatement(plan, [anchorRowId])].map(render);
    for (const query of statements) {
      expect(query.sql).not.toContain('drop table');
      expect(query.sql).not.toContain('triko');
    }
    const [page] = statements;
    const params = (page?.params ?? []).map(String);
    // Prefilter, probes, leaf, count facet and listed value, query key, score queries, pin and boosted resource.
    expect(params).toContain(`'17|t:${hostile.replaceAll("'", "''")}'`);
    expect(params).toContain(`{"${hostile}"}`);
    expect(params).toContain(hostile);
    expect(params.filter((param) => param.includes('drop table')).length).toBeGreaterThanOrEqual(10);
  });
});

describe('writes', () => {
  const profile: CoreSearchStructuredProfileInput = {
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 2,
    language: 'cs',
    metrics: ['price'],
    roles: [{ key: 'title', typo: true, weightClass: 'A' }],
  };

  it('creates the scope once per generation with the profile and its fingerprint', () => {
    const insert = render(structuredScopeInsertStatement(unit, 'gen-2', profile));
    expect(insert.sql).toBe(
      'insert into "core"."search_structured_scopes" (tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key, generation_key, profile_fingerprint, profile_json) values ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::jsonb) on conflict (tenant_id, source_module_key, source_resource_type, writer_module_key, projection_key, slice_key, generation_key) do nothing',
    );
    expect(insert.params).toEqual([
      ...UNIT_PARAMS,
      'gen-2',
      coreSearchStructuredProfileFingerprint(profile),
      coreSearchStableJson(profile),
    ]);
    const select = render(structuredScopeStatement(unit, 'gen-2'));
    expect(select.sql).toBe(
      'select s.scope_id::text as scope_id, s.profile_fingerprint, s.profile_json, s.next_key_id from "core"."search_structured_scopes" s where s.tenant_id = $1::uuid and s.source_module_key = $2::text and s.source_resource_type = $3::text and s.writer_module_key = $4::text and s.projection_key = $5::text and s.slice_key = $6::text and s.generation_key = $7::text',
    );
    expect(select.params).toEqual([...UNIT_PARAMS, 'gen-2']);
  });

  it('allocates ids from the scope counter and inserts dictionary keys as one columnar batch', () => {
    const allocate = render(structuredAllocateIdsStatement(scope, 3));
    expect(allocate.sql).toBe(
      'update "core"."search_structured_scopes" s set next_key_id = s.next_key_id + $1::integer where s.tenant_id = $2::uuid and s.scope_id = $3::bigint returning s.next_key_id - $4::integer as first_id',
    );
    expect(allocate.params).toEqual([3, ...SCOPE_PARAMS, 3]);
    const keys = render(
      structuredKeysInsertStatement(scope, [
        { facetKey: 'color', keyId: 4, kind: 2, unitKey: '', valueKey: 'red' },
        { facetKey: 'width', keyId: 9, kind: 3, unitKey: 'cm', valueKey: '' },
      ]),
    );
    expect(keys.sql).toBe(
      'insert into "core"."search_structured_keys" (tenant_id, scope_id, key_id, kind, facet_key, value_key, unit_key) select $1::uuid, $2::bigint, x.key_id, x.kind, x.facet_key, x.value_key, x.unit_key from unnest($3::integer[], $4::smallint[], $5::text[], $6::text[], $7::text[]) x(key_id, kind, facet_key, value_key, unit_key)',
    );
    expect(keys.params).toEqual([...SCOPE_PARAMS, '{4,9}', '{2,3}', '{"color","width"}', '{"red",""}', '{"","cm"}']);
  });

  it('adds documents to existing typo terms and applies the frequency diff of a changed entry', () => {
    const upsert = render(
      structuredTypoTermsUpsertStatement(scope, [
        { deleteKeys: [11n, -12n], documents: 2, term: 'triko', termId: 30 },
        { deleteKeys: [13n], documents: 1, term: 'cervene', termId: 31 },
      ]),
    );
    expect(upsert.sql).toBe(
      'insert into "core"."search_structured_typo_terms" as t (tenant_id, scope_id, term_id, term, doc_frequency, delete_keys) select $1::uuid, $2::bigint, x.term_id, x.term, x.documents, x.delete_keys::bigint[] from unnest($3::integer[], $4::text[], $5::integer[], $6::text[]) x(term_id, term, documents, delete_keys) on conflict (tenant_id, scope_id, term) do update set doc_frequency = t.doc_frequency + excluded.doc_frequency returning t.term_id, t.term',
    );
    expect(upsert.params).toEqual([...SCOPE_PARAMS, '{30,31}', '{"triko","cervene"}', '{2,1}', '{"{11,-12}","{13}"}']);
    const diff = render(structuredTypoFrequencyStatement(scope, { added: [31], removed: [30, 32] }));
    expect(diff.sql).toBe(
      'update "core"."search_structured_typo_terms" t set doc_frequency = t.doc_frequency + x.delta from (select a.term_id, 1 as delta from unnest($1::integer[]) a(term_id) union all select r.term_id, -1 as delta from unnest($2::integer[]) r(term_id)) x where t.tenant_id = $3::uuid and t.scope_id = $4::bigint and t.term_id = x.term_id',
    );
    expect(diff.params).toEqual(['{31}', '{30,32}', ...SCOPE_PARAMS]);
  });

  /*
   * "Triko červené" by O'Neil with two variants: M (no own text) and XL "prodloužené". The
   * builder already put the facet markers into the full vector; the store adds the scope prefix.
   */
  const document: StructuredIndexDocument = {
    codes: [
      { kind: 'sku', ordinal: 1, state: 'current', target: 'variant', value: 'TR-001-XL' },
      { kind: 'ean', ordinal: null, state: 'historical', target: 'product', value: '8590000000017' },
    ],
    fingerprint: 'a'.repeat(64),
    full: new Map([
      ['f:4', []],
      ['t:cervene', [{ position: 2, weight: 'A' }]],
      ["t:o'neil", [{ position: 4, weight: 'B' }]],
      ['t:triko', [{ position: 1, weight: 'A' }]],
      ['u:prodlouzene', []],
    ]),
    hasMemberText: true,
    hit: Schema.decodeSync(CoreSearchProjectionHitSchema)({
      archived: false,
      facets: [],
      metadata: [],
      ref: { moduleId: 'test.catalog', resourceId: 'product-7', resourceType: 'test.catalog.product', tenantId },
      title: 'Triko červené',
    }),
    members: [
      {
        key: 'variant-m',
        lexemes: null,
        metrics: ['249.9'],
        numbers: [],
        ordinal: 0,
        ownValueKeys: [],
        roleSpans: [],
        valueKeys: [RED],
      },
      {
        key: 'variant-xl',
        lexemes: new Map([['t:prodlouzene', [{ position: 1, weight: 'C' }]]]),
        metrics: [null],
        numbers: [{ facetUnit: WIDTH_CM, value: '60.5' }],
        ordinal: 1,
        ownValueKeys: [SIZE_XL],
        roleSpans: [{ from: 1, role: 'variant-label', to: 1 }],
        valueKeys: [RED, SIZE_XL],
      },
    ],
    productMetrics: [null],
    productValueKeys: [RED],
    requiredResourceIds: [],
    resourceId: 'product-7',
    roleSpans: [
      { from: 1, role: 'title', to: 2 },
      { from: 4, role: 'brand', to: 4 },
    ],
    short: new Map([
      ['t:cervene', [{ position: 2, weight: 'A' }]],
      ['t:triko', [{ position: 1, weight: 'A' }]],
      ['u:prodlouzene', [{ position: 1, weight: 'C' }]],
    ]),
    titleKey: 'triko cervene',
    titleSort: 'Triko červené',
    typoTerms: ['cervene', 'triko'],
  };
  /** The structured content the document was built from: the codes in document order, no fact sources. */
  const structured = Schema.decodeSync(CoreSearchStructuredDocumentSchema)({
    codes: [
      { kind: 'sku', member: 'variant-xl', state: 'current', target: 'variant', value: 'TR-001-XL' },
      { kind: 'ean', state: 'historical', target: 'product', value: '8590000000017' },
    ],
    facets: [{ facet: 'color', values: [{ kind: 'term', value: 'red' }] }],
    fields: [
      { role: 'title', text: 'Triko červené' },
      { role: 'brand', text: "O'Neil" },
    ],
    members: [
      {
        facets: [],
        fields: [],
        key: 'variant-m',
        metrics: [{ key: 'price', value: { kind: 'known', value: '249.9' } }],
      },
      {
        facets: [
          { facet: 'size', values: [{ kind: 'term', value: 'XL' }] },
          { facet: 'width', values: [{ kind: 'number', unit: 'cm', value: '60.5' }] },
        ],
        fields: [{ role: 'variant-label', text: 'prodloužené' }],
        key: 'variant-xl',
        metrics: [{ key: 'price', value: { kind: 'unknown' } }],
      },
    ],
    metrics: [],
  });
  /** Brand and category share weight class B. */
  const profileRoles = [
    { key: 'title', typo: false, weightClass: 'A' },
    { key: 'brand', typo: false, weightClass: 'B' },
    { key: 'category', typo: false, weightClass: 'B' },
    { key: 'variant-label', typo: false, weightClass: 'C' },
  ] as const;
  const roles = profileRoles.map(({ key }) => key);
  const inputs = {
    entryId,
    entryOrdinal: 7,
    numberKeyIds: new Map([[WIDTH_CM, 9]]),
    profile: { metrics: ['price'], roles: profileRoles },
    structured,
    termKeyIds: new Map([
      [RED, 4],
      [SIZE_XL, 6],
    ]),
  };
  const rowsOf = (of: StructuredIndexDocument = document) =>
    Result.getOrThrow(structuredDocumentRows({ document: of, ...inputs }));
  const typoTermIds = [31, 30];

  it('turns a built index document into rows: ids instead of keys, null as unknown, codes in document order', () => {
    const rows = rowsOf();
    expect(rows.entry).toEqual({
      entryId,
      entryOrdinal: 7,
      hasMemberText: true,
      lexFull: document.full,
      lexShort: document.short,
      memberCount: 2,
      productMetrics: [null],
      productNumIds: [],
      productNumValues: [],
      productValueIds: [4],
      requiredResourceIds: [],
      resourceId: 'product-7',
      roleSpans: [0, 1, 2, 1, 4, 4],
      segmented: false,
      structuredFingerprint: 'a'.repeat(64),
      titleKey: 'triko cervene',
      titleSort: 'Triko červené',
      typoTerms: ['cervene', 'triko'],
      valuesSegmented: false,
    });
    expect(rows.members).toEqual([
      {
        entryId,
        lexemes: null,
        memberKey: 'variant-m',
        metrics: ['249.9'],
        numIds: [],
        numValues: [],
        ordinal: 0,
        roleSpans: [],
        segmented: false,
        valueIds: [],
        valuesSegmented: false,
      },
      {
        entryId,
        lexemes: document.members[1]?.lexemes,
        memberKey: 'variant-xl',
        metrics: [null],
        numIds: [9],
        numValues: ['60.5'],
        ordinal: 1,
        roleSpans: [3, 1, 1],
        segmented: false,
        valueIds: [6],
        valuesSegmented: false,
      },
    ]);
    expect(rows.codes).toEqual([
      {
        codeKind: 'sku',
        codeOrdinal: 0,
        codeValue: 'TR-001-XL',
        entryId,
        memberOrdinal: 1,
        state: 'current',
        target: 'variant',
      },
      {
        codeKind: 'ean',
        codeOrdinal: 1,
        codeValue: '8590000000017',
        entryId,
        memberOrdinal: null,
        state: 'historical',
        target: 'product',
      },
    ]);
    // A document without fact sources has no occurrence, and an inline one no segment.
    // Inline values: only the common value of the uniform color summary is a (level-3) segment.
    expect([rows.occurrences, rows.textSegments]).toEqual([[], []]);
    expect(rows.valueSegments.map(({ facetKey, valueLevel }) => [valueLevel, facetKey])).toEqual([[3, 'color']]);
  });

  it('refuses a document whose keys are not fully allocated', () => {
    const missing = structuredDocumentRows({ document, ...inputs, termKeyIds: new Map([[RED, 4]]) });
    expect(Result.isFailure(missing) ? missing.failure.reason : null).toContain('without an allocated id');
    const numberless = structuredDocumentRows({ document, ...inputs, numberKeyIds: new Map() });
    expect(Result.isFailure(numberless) ? numberless.failure.reason : null).toContain('without an allocated id');
  });

  it('keeps two roles of one weight class apart: the stored spans name the role a lexeme matched in', () => {
    // Brand and category are both weight B: "O'Neil" at position 4 leaves the same vector entry in either role.
    const asCategory: StructuredIndexDocument = {
      ...document,
      roleSpans: [
        { from: 1, role: 'title', to: 2 },
        { from: 4, role: 'category', to: 4 },
      ],
    };
    const branded = rowsOf();
    const categorized = rowsOf(asCategory);
    expect(categorized.entry.lexFull).toBe(branded.entry.lexFull);
    expect(categorized.entry.lexShort).toBe(branded.entry.lexShort);
    expect(branded.entry.roleSpans).toEqual([0, 1, 2, 1, 4, 4]);
    expect(categorized.entry.roleSpans).toEqual([0, 1, 2, 2, 4, 4]);

    // The roles of a leaf are those whose span of the vector satisfies it, as in the evaluator.
    const rolesOf = (probe: TsQueryNode, triples: readonly number[]): readonly string[] =>
      (structuredRoleSpansOf(triples, roles) ?? expect.fail('stored spans decode')).flatMap(({ from, role, to }) => {
        const within = new Map(
          Array.from(
            document.full,
            ([text, positions]) =>
              [text, positions.filter(({ position }) => position >= from && position <= to)] as const,
          ).filter(([, positions]) => positions.length > 0),
        );
        return evaluateTsQuery(probe, within) ? [role] : [];
      });
    const oneil = lexeme("t:o'neil");
    expect(rolesOf(oneil, branded.entry.roleSpans)).toEqual(['brand']);
    expect(rolesOf(oneil, categorized.entry.roleSpans)).toEqual(['category']);
    expect(rolesOf(TRIKO, categorized.entry.roleSpans)).toEqual(['title']);

    expect(structuredRoleSpansOf(branded.entry.roleSpans, roles)).toEqual(document.roleSpans);
    expect(structuredRoleSpanTriples([{ from: 1, role: 'undeclared', to: 1 }], roles)).toBeUndefined();
    expect(structuredRoleSpansOf([0, 1], roles)).toBeUndefined();
    expect(structuredRoleSpansOf([9, 1, 1], roles)).toBeUndefined();
    const undeclared = structuredDocumentRows({
      document,
      ...inputs,
      profile: { metrics: ['price'], roles: [{ key: 'title', typo: false, weightClass: 'A' }] },
    });
    expect(Result.isFailure(undeclared) ? undeclared.failure.reason : null).toContain(
      'role the profile does not declare',
    );
  });

  it('writes only columns the Drizzle tables declare', () => {
    const rows = rowsOf();
    expect({
      codes: undeclaredColumns(searchStructuredCodes, structuredCodesInsertStatement(scope, rows.codes)),
      entries: undeclaredColumns(
        searchStructuredEntries,
        structuredEntriesInsertStatement(scope, [{ ...rows.entry, typoTermIds }]),
      ),
      keys: undeclaredColumns(searchStructuredKeys, structuredKeysInsertStatement(scope, [])),
      members: undeclaredColumns(searchStructuredMembers, structuredMembersInsertStatement(scope, rows.members)),
      scopes: undeclaredColumns(searchStructuredScopes, structuredScopeInsertStatement(unit, 'gen-1', profile)),
      typoTerms: undeclaredColumns(searchStructuredTypoTerms, structuredTypoTermsUpsertStatement(scope, [])),
    }).toEqual({ codes: [], entries: [], keys: [], members: [], scopes: [], typoTerms: [] });
  });

  it('inserts entries, members and codes of a page with one array parameter per column', () => {
    const rows = rowsOf();
    const entries = render(structuredEntriesInsertStatement(scope, [{ ...rows.entry, typoTermIds }]));
    expect(
      entries.sql.startsWith('insert into "core"."search_structured_entries" (entry_id, tenant_id, scope_id, '),
    ).toBe(true);
    // The inline full vector takes the scope prefix at insert; the short vector does not.
    expect(entries.params).toEqual([
      ...SCOPE_PARAMS,
      `{${entryId}}`,
      '{"product-7"}',
      '{7}',
      '{2}',
      '{"Triko červené"}',
      '{"triko cervene"}',
      '{false}',
      `{"'t:cervene':2A 't:triko':1A 'u:prodlouzene':1C"}`,
      '{false}',
      `{"'17|f:4' '17|t:cervene':2A '17|t:o''neil':4B '17|t:triko':1A '17|u:prodlouzene'"}`,
      '{false}',
      '{"{0,1,2,1,4,4}"}',
      '{true}',
      '{"{4}"}',
      '{"{}"}',
      '{"{}"}',
      '{false}',
      '{"{NULL}"}',
      '{"{31,30}"}',
      `{"${'a'.repeat(64)}"}`,
      '{"{}"}',
    ]);
    // A group document's required resource ids are one text array per entry, stored as null when there are none.
    expect(entries.sql).toContain("nullif(x.required_resource_ids::text[], '{}')");
    const requiring = render(
      structuredEntriesInsertStatement(scope, [{ ...rows.entry, requiredResourceIds: ['p-1', 'p"2'], typoTermIds }]),
    );
    expect(requiring.params.at(-1)).toBe(String.raw`{"{\"p-1\",\"p\\\"2\"}"}`);

    const members = render(structuredMembersInsertStatement(scope, rows.members));
    expect(members.params).toEqual([
      ...SCOPE_PARAMS,
      `{${entryId},${entryId}}`,
      '{0,1}',
      '{"variant-m","variant-xl"}',
      '{false,false}',
      '{false,false}',
      `{"","'t:prodlouzene':1C"}`,
      '{true,false}',
      '{"{}","{3,1,1}"}',
      '{"{}","{6}"}',
      '{"{}","{9}"}',
      '{"{}","{60.5}"}',
      '{false,false}',
      '{"{249.9}","{NULL}"}',
    ]);

    const codes = render(structuredCodesInsertStatement(scope, rows.codes));
    expect(codes.params).toEqual([
      ...SCOPE_PARAMS,
      `{${entryId},${entryId}}`,
      '{0,1}',
      '{"sku","ean"}',
      '{"TR-001-XL","8590000000017"}',
      '{"current","historical"}',
      '{1,NULL}',
      '{"variant","product"}',
    ]);
  });

  it('removes one entry for an applied change and returns its typo term ids for the frequency diff', () => {
    const query = render(structuredEntryDeleteStatement(scope, entryId));
    expect(query.sql).toBe(
      'delete from "core"."search_structured_entries" e where e.tenant_id = $1::uuid and e.scope_id = $2::bigint and e.entry_id = $3::uuid returning e.typo_term_ids',
    );
    expect(query.params).toEqual([...SCOPE_PARAMS, entryId]);
  });

  it('summarizes every key from the effective values of every path, independently of how they are stored', () => {
    const rows = rowsOf();
    // Both variants inherit red; only XL has size XL and a width; the price is known on M only.
    expect(rows.summaries).toEqual([
      { entryId, key: 'color', kind: 'terms', metric: null, state: 'uniform', valueCount: 1 },
      { entryId, key: 'size', kind: 'terms', metric: null, state: 'varying', valueCount: 0 },
      { entryId, key: 'width/cm', kind: 'number', metric: null, state: 'varying', valueCount: 0 },
      { entryId, key: 'price', kind: 'metric', metric: null, state: 'varying', valueCount: 0 },
    ]);
    // The common value of the uniform facet is a level-3 segment under its summary key.
    expect(rows.valueSegments.filter(({ valueLevel }) => valueLevel === 3)).toEqual([
      {
        entryId,
        facetKey: 'color',
        firstSlot: 0,
        keyIds: [4],
        memberOrdinal: 0,
        numValues: null,
        valueKind: 2,
        valueLevel: 3,
      },
    ]);
  });

  it('summarizes the virtual member of a memberless entry, an unknown metric and many common values', () => {
    const colors = Array.from({ length: 70 }, (_, index) =>
      structuredValueKey('color', `c${index.toString().padStart(2, '0')}`),
    );
    const weight = structuredFacetUnitKey('weight', 'kg/m²');
    const virtual: StructuredIndexDocument = {
      ...document,
      hasMemberText: false,
      members: [
        {
          key: null,
          lexemes: null,
          metrics: [null],
          numbers: [
            { facetUnit: weight, value: '0.5' },
            { facetUnit: weight, value: '2' },
          ],
          ordinal: 0,
          ownValueKeys: [],
          roleSpans: [],
          valueKeys: colors,
        },
      ],
      productValueKeys: colors,
    };
    const rows = Result.getOrThrow(
      structuredDocumentRows({
        ...inputs,
        document: virtual,
        numberKeyIds: new Map([[weight, 12]]),
        termKeyIds: new Map(colors.map((key, index) => [key, 100 + index])),
      }),
    );
    expect(rows.summaries).toEqual([
      { entryId, key: 'color', kind: 'terms', metric: null, state: 'uniform', valueCount: 70 },
      { entryId, key: 'weight/kg/m²', kind: 'number', metric: null, state: 'uniform', valueCount: 2 },
      // Unknown on every path: a uniform unknown, never a zero.
      { entryId, key: 'price', kind: 'metric', metric: null, state: 'uniform', valueCount: 0 },
    ]);
    const common = rows.valueSegments.filter(({ valueLevel }) => valueLevel === 3);
    expect(common.map(({ facetKey, firstSlot, keyIds }) => [facetKey, firstSlot, keyIds.length])).toEqual([
      ['color', 0, 64],
      ['color', 64, 6],
      ['weight/kg/m²', 0, 2],
    ]);
    expect(common.at(-1)?.numValues).toEqual(['0.5', '2']);
    // Two paths with a known equal metric are uniform with that value; an absent key has no summary.
    const known = Result.getOrThrow(
      structuredDocumentRows({
        ...inputs,
        document: {
          ...document,
          members: [
            { ...virtual.members[0], key: 'a', metrics: ['10'], numbers: [], ordinal: 0, valueKeys: [] },
            { ...virtual.members[0], key: 'b', metrics: ['10'], numbers: [], ordinal: 1, valueKeys: [] },
          ],
          productValueKeys: [],
        },
      }),
    );
    expect(known.summaries).toEqual([
      { entryId, key: 'price', kind: 'metric', metric: '10', state: 'uniform', valueCount: 0 },
    ]);
    // A common value without a dictionary id is not described.
    const missing = structuredDocumentRows({ ...inputs, document: virtual, numberKeyIds: new Map() });
    expect(Result.isFailure(missing)).toBe(true);
  });

  it('writes the summaries of a page before their level-3 segments, metric as a nullable decimal', () => {
    const rows = rowsOf();
    const insert = render(structuredValueSummariesInsertStatement(scope, rows.summaries));
    expect(insert.sql).toBe(
      'insert into "core"."search_structured_value_summaries" (entry_id, summary_kind, summary_key, tenant_id, scope_id, state, value_count, metric_value) select x.entry_id, x.summary_kind, x.summary_key, $1::uuid, $2::bigint, x.state, x.value_count, case when x.metric_null then null else x.metric_value::numeric end from unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::integer[], $8::text[], $9::boolean[]) x(entry_id, summary_kind, summary_key, state, value_count, metric_value, metric_null)',
    );
    expect(
      undeclaredColumns(searchStructuredValueSummaries, structuredValueSummariesInsertStatement(scope, rows.summaries)),
    ).toEqual([]);
    const staff = structuredStaffEntryJson({
      columns: Schema.decodeSync(CoreSearchStaffEntryWriteColumnsSchema)({
        listAccess: { recordKey: 'r-1', teamIds: [] },
        unit: { moduleId: 'test.catalog', resourceType: 'test.catalog.product', writerModuleKey: 'test.discovery' },
      }),
      fingerprint: 'b'.repeat(64),
      rows,
      scopeId: '43',
      typoTerms: [],
    });
    expect(staff.summaries).toEqual(
      rows.summaries.map(({ key, kind, metric, state, valueCount }) => ({
        key,
        kind,
        metric,
        state,
        value_count: valueCount,
      })),
    );
  });
});

/** The step of a table in the retirement order. */
const position = (table: (typeof STRUCTURED_RETIRE_TABLES)[number]) => STRUCTURED_RETIRE_TABLES.indexOf(table);

describe('retirement', () => {
  it('retires dead staff epochs by the ledger key and rediscovers the scopes that still hold one', () => {
    const epochs = render(structuredRetireStaffEpochsStatement(scope, 100));
    // Only epochs outside the serving and building ones, read as ranges of the ledger key.
    expect(epochs.sql).toContain(
      'v.unit_epoch < least(u.serving_epoch, coalesce(u.building_epoch, u.serving_epoch)) or (v.unit_epoch > least(',
    );
    expect(epochs.sql).not.toContain('v.unit_epoch <> u.serving_epoch');
    expect(epochs.params).toEqual([...SCOPE_PARAMS, ...SCOPE_PARAMS, 100]);
    const pending = render(structuredStaffRetirableScopesStatement(tenantId));
    expect(pending.sql).toContain(
      's.corpus_kind = $2::text and exists (select 1 from "core"."search_structured_units" u where u.tenant_id = s.tenant_id',
    );
    expect(pending.params).toEqual([tenantId, 'staff']);
  });

  it('retires every child table of an entry, segments before their parent rows', () => {
    expect(position('value-segments')).toBeLessThan(position('value-summaries'));
    expect(position('keyed-set-segments')).toBeLessThan(position('keyed-sets'));
    expect(position('occurrences')).toBeLessThan(position('codes'));
    expect(
      STRUCTURED_RETIRE_TABLES.filter(
        (table) => table !== 'entries' && table !== 'keys' && table !== 'typo-terms',
      ).every((table) => position(table) < position('entries')),
    ).toBe(true);
    expect(STRUCTURED_RETIRE_TABLES).toContain('member-postings');
    // Every structured table with a cascade from an entry is a retirement step.
    const retired = new Set(
      STRUCTURED_RETIRE_TABLES.map(
        (table) =>
          /delete from "core"\."(?<table>\w+)" t/u.exec(render(structuredRetireTableStatement(table, scope, 1)).sql)
            ?.groups?.['table'],
      ),
    );
    expect(
      [
        'search_structured_value_summaries',
        'search_structured_keyed_sets',
        'search_structured_keyed_set_segments',
        'search_structured_member_postings',
      ].every((table) => retired.has(table)),
    ).toBe(true);
  });

  it('deletes children before parents, each step bounded by ctid and reporting its row count', () => {
    const tables = STRUCTURED_RETIRE_TABLES.map((table) =>
      render(structuredRetireTableStatement(table, scope, 10_000)),
    );
    expect(
      tables
        .map(({ sql: statement }) => /delete from "core"\."(?<table>\w+)" t/u.exec(statement)?.groups?.['table'])
        .at(-1),
    ).toBe('search_structured_entries');
    expect(tables[0]?.sql).toBe(
      'with removed as (delete from "core"."search_structured_occurrences" t where t.tenant_id = $1::uuid and t.scope_id = $2::bigint and t.ctid = any(array(select v.ctid from "core"."search_structured_occurrences" v where v.tenant_id = $3::uuid and v.scope_id = $4::bigint limit $5::integer)) returning 1) select count(*)::integer as deleted from removed',
    );
    expect(tables[0]?.params).toEqual([...SCOPE_PARAMS, ...SCOPE_PARAMS, 10_000]);
  });

  it('deletes the index rows of one generation in bounded batches and the scope only when unreferenced', () => {
    const entries = render(structuredRetireIndexEntriesStatement(unit, 'gen-1', 500));
    expect(entries.sql).toBe(
      'with removed as (delete from "core"."search_index_entries" t where t.tenant_id = $1::uuid and t.source_module_key = $2::text and t.source_resource_type = $3::text and t.writer_module_key = $4::text and t.projection_key = $5::text and t.slice_key = $6::text and t.generation_key = $7::text and t.ctid = any(array(select v.ctid from "core"."search_index_entries" v where v.tenant_id = $8::uuid and v.source_module_key = $9::text and v.source_resource_type = $10::text and v.writer_module_key = $11::text and v.projection_key = $12::text and v.slice_key = $13::text and v.generation_key = $14::text limit $15::integer)) returning 1) select count(*)::integer as deleted from removed',
    );
    expect(entries.params).toEqual([...UNIT_PARAMS, 'gen-1', ...UNIT_PARAMS, 'gen-1', 500]);
    const removed = render(structuredRetireScopeStatement(scope));
    // The scope goes only when no index row and no row of any retired table still names it.
    const referencing = Array.from(
      removed.sql.matchAll(/not exists \(select 1 from "core"\."(?<table>\w+)" \w where /gu),
      (match) => match.groups?.['table'],
    );
    const retired = STRUCTURED_RETIRE_TABLES.map(
      (table) =>
        /delete from "core"\."(?<table>\w+)" t/u.exec(render(structuredRetireTableStatement(table, scope, 1)).sql)
          ?.groups?.['table'],
    );
    expect(referencing).toEqual(['search_index_entries', ...retired]);
    expect(removed.params).toEqual(SCOPE_PARAMS);
  });
});

/*
 * The statement grammar gate: every production builder, rendered by Drizzle exactly as the driver
 * receives it, parsed by the PostgreSQL 18 parser. A statement PostgreSQL cannot parse, or a bound
 * text parameter it cannot represent (U+0000), fails here without a database.
 */
describe('statement grammar', () => {
  const REGISTRATION = 'e'.repeat(64);
  const staffVisibility: StructuredSqlVisibility = {
    units: [
      {
        hiddenTitle: true,
        hiddenWeightClasses: ['C'],
        legalEntityIds: ['40000000-0000-4000-8000-000000000004'],
        predicate: { groups: [] },
        registrationFingerprint: REGISTRATION,
        tenantWide: true,
        unit: { moduleId: 'test.catalog', resourceType: 'test.catalog.product', writerModuleKey: 'test.discovery' },
        unitKey: 'unit-1',
      },
    ],
  };
  const WEIGHT_KG = structuredFacetUnitKey('weight', 'kg/m²');
  const PHRASE: TsQueryNode = { items: [TRIKO, CERVENE], kind: 'phrase' };
  const EXCEPT: TsQueryNode = {
    excluded: [{ kind: 'lexeme', prefix: true, text: 'u:cer' }],
    item: { kind: 'lexeme', prefix: false, text: 't:cervene' },
    kind: 'except',
  };
  const PREFIX: TsQueryNode = { kind: 'lexeme', prefix: true, text: 't:tri' };
  const positional: CompiledStructuredQuery = {
    ...textQuery,
    leaves: [PHRASE, EXCEPT, PREFIX],
    prefilter: { items: [TRIKO, CERVENE], kind: 'and' },
    tierFormulas: [
      { formula: leaf(0), mechanism: 'direct' },
      { formula: { items: [leaf(1), leaf(2)], kind: 'or' }, mechanism: 'synonym' },
    ],
  };
  const filtersAndCounts: CompiledStructuredQuery = {
    ...filteredBrowse,
    counts: [
      { facet: 'color', filterIndex: 0, kind: 'terms', limit: 20 },
      { facet: 'brand', filterIndex: null, kind: 'terms', limit: 5, valueKeys: [BRAND] },
      { buckets: ['50', '100'], facet: 'width', facetUnit: WIDTH_CM, filterIndex: 1, kind: 'range', unit: 'cm' },
      { facet: 'weight', facetUnit: WEIGHT_KG, filterIndex: null, kind: 'range', unit: 'kg/m²' },
      { buckets: ['100'], filterIndex: 2, kind: 'metric-range', members: 'matching', metric: 'price', metricIndex: 0 },
    ],
  };
  /** Two units of the filtered width facet share one lifted pass; the unfiltered weight unit has a pass of its own under a matching metric fold. */
  const sharedRanges: CompiledStructuredQuery = {
    ...filteredBrowse,
    counts: [
      { facet: 'weight', facetUnit: WEIGHT_KG, filterIndex: null, kind: 'range', unit: 'kg/m²' },
      { facet: 'width', facetUnit: WIDTH_CM, filterIndex: 1, kind: 'range', unit: 'cm' },
      {
        facet: 'width',
        facetUnit: structuredFacetUnitKey('width', 'mm'),
        filterIndex: 1,
        kind: 'range',
        unit: 'mm',
      },
    ],
  };
  const orders: readonly ResolvedOrder[] = [
    {
      ...relevance,
      adjustments: [
        { amount: 10, kind: 'boost', selector: { kind: 'term', valueKey: BRAND } },
        { amount: 5, kind: 'bury', selector: { kind: 'resources', resourceIds: ['product-9'] } },
        { kind: 'pin', order: 1, resourceId: 'product-7' },
      ],
    },
    { direction: 'asc', kind: 'metric', members: 'all', metric: 'price', metricIndex: 0 },
    { direction: 'desc', kind: 'metric', members: 'matching', metric: 'price', metricIndex: 0 },
    { direction: 'asc', kind: 'name' },
    { direction: 'desc', kind: 'name' },
  ];
  const requestCases: readonly (readonly [string, CompiledStructuredQuery])[] = [
    ['text', textQuery],
    ['phrase and exclusion', positional],
    ['strict code', { ...textQuery, codes: { compatibility: 'strict', prefixes: [], probes: ['TR-001'] } }],
    ['broad code browse', { ...browseQuery, codes: { compatibility: 'broad', prefixes: [], probes: ['TR-001'] } }],
    ['filters and counts', filtersAndCounts],
    ['shared range counts', sharedRanges],
    ['filtered text', { ...positional, counts: filtersAndCounts.counts, filters: filtersAndCounts.filters }],
    ['browse', browseQuery],
    ...orders.map((order): readonly [string, CompiledStructuredQuery] => [
      `order ${order.kind}`,
      { ...filtersAndCounts, order },
    ]),
    ...orders.map((order): readonly [string, CompiledStructuredQuery] => [
      `text order ${order.kind}`,
      { ...positional, order },
    ]),
  ];
  const plans = requestCases.flatMap(([name, compiled]) =>
    [false, true].flatMap((staff) =>
      [undefined, anchorRowId].map((after): readonly [string, StructuredSqlPlan] => {
        const window =
          after === undefined ? windowOf({ total: true }) : windowOf({ after: cursor(after), total: true });
        const base = planOf(compiled, {
          numberKeyIds: new Map([
            [WIDTH_CM, 9],
            [WEIGHT_KG, 12],
          ]),
          window,
        });
        return [
          `${name}, ${staff ? 'staff' : 'public'}${after === undefined ? '' : ', continued'}`,
          staff ? { ...base, visibility: staffVisibility } : base,
        ];
      }),
    ),
  );
  const document: StructuredIndexDocument = {
    codes: [],
    fingerprint: 'a'.repeat(64),
    full: new Map([
      ['f:4', []],
      ['t:triko', [{ position: 1, weight: 'A' }]],
      ['u:dlouhe', []],
    ]),
    hasMemberText: true,
    hit: Schema.decodeSync(CoreSearchProjectionHitSchema)({
      archived: false,
      facets: [],
      metadata: [],
      ref: { moduleId: 'test.catalog', resourceId: 'product-7', resourceType: 'test.catalog.product', tenantId },
      title: 'Triko',
    }),
    members: [
      {
        key: 'variant-m',
        lexemes: new Map([['t:dlouhe', [{ position: 1, weight: 'A' }]]]),
        metrics: ['10'],
        numbers: [{ facetUnit: WIDTH_CM, value: '60.5' }],
        ordinal: 0,
        ownValueKeys: [SIZE_XL],
        roleSpans: [{ from: 1, role: 'title', to: 1 }],
        valueKeys: [RED, SIZE_XL],
      },
    ],
    productMetrics: [null],
    productValueKeys: [RED],
    requiredResourceIds: [],
    resourceId: 'product-7',
    roleSpans: [{ from: 1, role: 'title', to: 1 }],
    short: new Map([
      ['t:triko', [{ position: 1, weight: 'A' }]],
      ['u:dlouhe', [{ position: 1, weight: 'A' }]],
    ]),
    titleKey: 'triko',
    titleSort: 'Triko',
    typoTerms: ['triko'],
  };
  const rows = Result.getOrThrow(
    structuredDocumentRows({
      document,
      entryId,
      entryOrdinal: 7,
      numberKeyIds: new Map([[WIDTH_CM, 9]]),
      profile: { metrics: ['price'], roles: [{ key: 'title', typo: true, weightClass: 'A' }] },
      structured: Schema.decodeSync(CoreSearchStructuredDocumentSchema)({
        codes: [],
        facets: [],
        fields: [],
        members: [],
        metrics: [],
      }),
      termKeyIds: new Map([
        [RED, 4],
        [SIZE_XL, 6],
      ]),
    }),
  );
  const approvedScope = { ...scope, approvedEntryIds: [entryId, entryId] };
  const approvedPlan = planOf(
    { ...textQuery, codes: { compatibility: 'strict', prefixes: [{ from: 'tr-0', to: 'tr-1' }], probes: ['TR-0'] } },
    { scope: approvedScope },
  );
  const markers = structuredStaffVisibleKeysStatement({ scope: approvedScope }, [4], () => lexeme('f:4'));
  const lookup = structuredTypoLookupStatement(approvedScope, [1n]);
  it('drives constrained page, details and code probes from distinct approved entries only', () => {
    const page = render(structuredPageStatement(approvedPlan));
    expect(page.sql).not.toContain('structured_candidates');
    expect(page.sql).not.toContain('structured_segment_candidates');
    expect(page.sql).toContain('k.entry_id = any(');
    expect(page.params.filter((value) => value === `{"${entryId}"}`)).toHaveLength(2);
    const details = render(structuredPageDetailsStatement(approvedPlan, [anchorRowId]));
    expect(details.params).not.toContain(`{"${anchorRowId}"}`);
    expect(details.params.filter((value) => value === '{}')).toHaveLength(2);
    const empty = planOf(browseQuery, {
      scope: { ...scope, approvedEntryIds: [] },
      window: windowOf({ matchedMembers: 0 }),
    });
    expect(structuredIsNameBrowse(empty)).toBe(false);
    expect(render(structuredPageStatement(empty)).params).toContain('{}');
  });
  it('looks for a visible marker without deduplicating the candidate streams', () => {
    const visible = render(
      structuredStaffVisibleKeysStatement({ scope, visibility: staffVisibility }, [4], () => lexeme('f:4')),
    );
    expect(visible.sql).toContain(
      'where exists (select 1 from (select c.entry_id from core.search_structured_candidates(',
    );
    expect(visible.sql).toContain('union all select c.entry_id from core.search_structured_segment_candidates(');
    expect(visible.sql).toContain('where exists (select 1 from "core"."search_structured_entries" e');
  });
  it('checks approved inline and segmented markers and computes local typo frequencies', () => {
    const marker = render(markers);
    expect(marker.sql).not.toContain('_candidates(');
    expect(marker.sql).toContain('e.lex_full');
    expect(marker.sql).toContain('s.lexemes');
    const typo = render(lookup);
    expect(typo.sql).toContain('unnest(e.typo_term_ids)');
    expect(typo.sql).toContain('count(distinct e.entry_id)');
    expect(typo.sql).toContain('t.delete_keys &&');
    expect(typo.sql).not.toContain('t.doc_frequency');
    for (const statement of [marker, typo]) {
      expect(statement.params).toContain(`{"${entryId}"}`);
    }
  });
  const statements: readonly (readonly [string, SQL])[] = [
    ...plans.flatMap(([name, plan]): (readonly [string, SQL])[] => [
      [`page: ${name}`, structuredPageStatement(plan)],
      [`details: ${name}`, structuredPageDetailsStatement(plan, [entryId, anchorRowId])],
    ]),
    ['staff typo discovery', structuredStaffTypoTermsStatement(scope, [1n, -2n])],
    [
      'staff typo visible frequency',
      structuredStaffTypoFrequencyStatement({ scope, visibility: staffVisibility }, ['triko', "o'neil"], [0]),
    ],
    ['approved markers', markers],
    ['approved typo lookup', lookup],
    ['approved page', structuredPageStatement(approvedPlan)],
    ['approved details', structuredPageDetailsStatement(approvedPlan, [anchorRowId])],
    ['public typo lookup', structuredTypoLookupStatement(scope, [1n])],
    ['public resource coverage', structuredPublicResourcesStatement(scope, ['item,1', "o'neil"], ["o'neil"])],
    [
      'staff visible keys',
      structuredStaffVisibleKeysStatement({ scope, visibility: staffVisibility }, [4, 5], (keyId) =>
        lexeme(`f:${keyId.toString(36)}`),
      ),
    ],
    ['entries insert', structuredEntriesInsertStatement(scope, [{ ...rows.entry, typoTermIds: [1] }])],
    ['members insert', structuredMembersInsertStatement(scope, rows.members)],
    ['summaries insert', structuredValueSummariesInsertStatement(scope, rows.summaries)],
    ['value segments insert', structuredValueSegmentsInsertStatement(scope, rows.valueSegments)],
    [
      'text segments insert',
      structuredTextSegmentsInsertStatement(scope, [
        { basePosition: 0, entryId, memberOrdinal: 0, segmentOrdinal: 0, vector: document.short, vectorKind: 2 },
      ]),
    ],
    ['staff epoch retirement', structuredRetireStaffEpochsStatement(scope, 10)],
    ['staff retirement rediscovery', structuredStaffRetirableScopesStatement(tenantId)],
    ['scope retirement', structuredRetireScopeStatement(scope)],
    ...STRUCTURED_RETIRE_TABLES.map((table): readonly [string, SQL] => [
      `retire ${table}`,
      structuredRetireTableStatement(table, scope, 10),
    ]),
  ];

  it.effect('parses every statement of the matrix with the PostgreSQL parser', () =>
    Effect.gen(function* parseEverything() {
      yield* Effect.promise(() => loadModule());
      const unparsable = statements.flatMap(([name, statement]) => {
        const { sql: text } = render(statement);
        return Result.isFailure(Result.try(() => parseSync(text))) ? [name] : [];
      });
      expect(unparsable).toEqual([]);
      expect(statements.length).toBeGreaterThan(100);
    }),
  );

  it('binds no text parameter PostgreSQL cannot hold, and names numeric summaries by facet and unit', () => {
    const params = statements.flatMap(([, statement]) => render(statement).params);
    expect(params.filter((param) => String(param).includes('\u0000'))).toEqual([]);
    // The range count of a unit holding '/' and non-ASCII text binds the summary key unchanged.
    expect(params).toContain(structuredNumberSummaryKey('weight', 'kg/m²'));
    expect(structuredNumberSummaryKey('weight', 'kg/m²')).toBe('weight/kg/m²');
    // An unallocated numeric key is never bound as its in-memory pair key.
    expect(params).not.toContain(WEIGHT_KG);
  });

  it('combines direct and related staff candidates without deduplication for membership checks', () => {
    const page = render(structuredPageStatement({ ...planOf(textQuery), visibility: staffVisibility })).sql;
    expect(page).toContain('from cand0 c union all select s.entry_id');
    expect(page).toContain('e.entry_id in (select c.entry_id from cand c)');
  });

  it('admits a staff entry only from a unit registered under the registration its decision names', () => {
    const staffPlans = plans.filter(([name]) => name.includes('staff'));
    const typo = render(structuredStaffTypoFrequencyStatement({ scope, visibility: staffVisibility }, ['triko'], [0]));
    const visibilityStatements = [...staffPlans.map(([, plan]) => render(structuredPageStatement(plan))), typo];
    // Every staff population binds the decision's registration next to the unit identity.
    expect(
      visibilityStatements.every(
        ({ params, sql: text }) => text.includes('u.registration_fingerprint = $') && params.includes(REGISTRATION),
      ),
    ).toBe(true);
    expect(render(structuredStaffUnitsStatement(scope)).sql).toContain('u.registration_fingerprint');
  });

  const ownerUnits = staffVisibility.units.map((grant) => ({
    ...grant,
    hiddenTitle: false,
    hiddenWeightClasses: [],
    owner: { principalId: anchorRowId, sqlFunction: 'test.visible_records' },
    unit: { ...grant.unit, resourceType: 'test.catalog.owner_product' },
    unitKey: 'unit-2',
  }));

  it('checks owners only at admission and skips weight probes even with title-only restrictions', () => {
    const visibility = { units: ownerUnits };
    const plan = { ...planOf(textQuery), visibility };
    const page = render(structuredPageStatement(plan)).sql;
    expect(page).toContain('0 as hidden');
    expect(page.match(/"test"\."visible_records"/gu)).toHaveLength(1);
    expect(page).not.toContain('d.hidden & 15');
    const titleOnly = { units: ownerUnits.map((grant) => ({ ...grant, hiddenTitle: true })) };
    const titlePage = render(structuredPageStatement({ ...plan, visibility: titleOnly })).sql;
    expect(titlePage).toContain('then 16 else 0 end');
    expect(titlePage).toContain('x.hidden & 16');
    for (const text of [page, titlePage, render(structuredPageDetailsStatement(plan, [anchorRowId])).sql]) {
      expect(text).not.toContain('array_remove(array[case when');
    }
    const typo = render(structuredStaffTypoFrequencyStatement({ scope, visibility: titleOnly }, ['triko'], [0])).sql;
    expect(typo.match(/"test"\."visible_records"/gu)).toHaveLength(1);
    expect(typo).toContain('v.typo_term_ids @> array[r.term_id]');
    expect(typo).not.toContain('ts_filter');
    expect(typo).not.toContain('role_spans');
  });

  it('retains both admissions but only the nonzero mask and its weight probes in a mixed population', () => {
    const visibility = { units: [...ownerUnits, ...staffVisibility.units] };
    const page = render(structuredPageStatement({ ...planOf(textQuery), visibility })).sql;
    const typo = render(structuredStaffTypoFrequencyStatement({ scope, visibility }, ['triko'], [0])).sql;
    for (const text of [page, typo]) {
      expect(text.match(/"test"\."visible_records"/gu)).toHaveLength(1);
      expect(text.match(/u\.registration_fingerprint = /gu)).toHaveLength(3);
      expect(text).toContain('then 20 else 0 end');
      expect(text).toContain('ts_filter');
    }
    expect(typo).toContain('v.hidden & 15 = 0');
    expect(typo).toContain('m.role_spans');
  });

  it('discovers staff typo terms without reading an entry and counts only the named verified terms', () => {
    const discovery = render(structuredStaffTypoTermsStatement(scope, [1n]));
    expect(discovery.sql).not.toContain('search_structured_entries');
    expect(discovery.sql).not.toContain('doc_frequency');
    const frequency = render(
      structuredStaffTypoFrequencyStatement({ scope, visibility: staffVisibility }, ['triko'], [0]),
    );
    // The count starts from the named terms, never from a delete-key lookup.
    expect(frequency.sql).not.toContain('search_structured_typo_lookup');
    expect(frequency.params).toContain('{"triko"}');
  });

  it('evaluates a phrase on real segment positions, probing the positionless lexemes of one segment at a time', () => {
    const [, phrase] = plans.find(([name]) => name === 'phrase and exclusion, public') ?? expect.fail('phrase plan');
    const page = render(structuredPageStatement(phrase));
    // No vector of the positionless lexemes of a whole logical vector is ever assembled.
    expect(page.sql).not.toContain('array_to_tsvector');
    expect(page.sql).not.toContain('|| (select');
    // The exclusion of a member-level prefix probes the stripped lexemes of a full-vector segment only.
    expect(page.sql.split('ts_delete(').length).toBe(2);
    expect(page.sql).toContain(
      `(case when v.segment then ts_delete(v.stored, tsvector_to_array(ts_filter(v.stored, '{a,b,c,d}'::"char"[]))) end) as positionless`,
    );
    expect(page.sql).toMatch(/unnest\(\$\d+::tsquery\[\], '\{[01,]*2[0-2,]*\}'::integer\[\]\)/u);
  });

  it('seeks a name browse on the indexed title prefix and resolves equal prefixes by the complete tuple', () => {
    const browse = planOf(browseQuery, { window: windowOf({ after: cursor(anchorRowId), matchedMembers: 0 }) });
    expect(structuredIsNameBrowse(browse)).toBe(true);
    const page = render(structuredPageStatement(browse));
    expect(page.sql).toContain(
      'and left(e.title_key, 128) collate "C" >= (select a.k0 from anchor a) and (left(e.title_key, 128) collate "C", e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C") > (select a.k0, a.k3 collate "C", a.k4 collate "C", a.k5 collate "C" from anchor a) order by left(e.title_key, 128) collate "C", e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C" limit',
    );
    expect(page.sql).toContain('select left(e.title_key, 128) collate "C" as k0, e.title_key as k3');
  });
});
