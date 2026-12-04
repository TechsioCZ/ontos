import { getTableColumns } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  searchStructuredCodes,
  searchStructuredEntries,
  searchStructuredKeys,
  searchStructuredMembers,
  searchStructuredScopes,
  searchStructuredTypoTerms,
} from '../../src/db/schema.ts';
import { CoreSearchProjectionHitSchema } from '../../src/search/projection.ts';
import {
  CoreSearchStructuredCursorSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '../../src/search/structured/contracts.ts';
import type {
  CoreSearchStructuredCursorInput,
  CoreSearchStructuredProfileInput,
} from '../../src/search/structured/contracts.ts';
import type { StructuredPageWindow } from '../../src/search/structured/evaluate.ts';
import { structuredFacetUnitKey, structuredValueKey } from '../../src/search/structured/model.ts';
import type {
  CompiledStructuredQuery,
  LeafFormula,
  ResolvedOrder,
  StructuredIndexDocument,
  TsQueryNode,
} from '../../src/search/structured/model.ts';
import {
  STRUCTURED_KEY_KIND_TERM,
  structuredCandidatesSql,
  structuredCodeProbesSql,
  structuredKeyLookupStatement,
  structuredMemberLevelFacetsStatement,
  structuredTextArrayLiteral,
  structuredTypoLookupStatement,
} from '../../src/search/structured/sql/candidates.ts';
import type { StructuredSqlPlan } from '../../src/search/structured/sql/candidates.ts';
import {
  structuredCountColumn,
  structuredCountExpressions,
  structuredTermsCountRelations,
} from '../../src/search/structured/sql/counts.ts';
import {
  structuredKeysetSql,
  structuredIsNameBrowse,
  structuredOrderBySql,
  structuredPageStatement,
  structuredRankedSql,
  structuredTierPriorities,
} from '../../src/search/structured/sql/order.ts';
import type { StructuredPageRow } from '../../src/search/structured/sql/order.ts';
import {
  structuredAggSql,
  structuredDocSql,
  structuredFastPath,
  structuredPathsSql,
  structuredResultSql,
} from '../../src/search/structured/sql/paths.ts';
import {
  STRUCTURED_RETIRE_TABLES,
  structuredRetirableGenerationsStatement,
  structuredRetirableScopesStatement,
  structuredRetireIndexEntriesStatement,
  structuredRetireScopeStatement,
  structuredRetireTableStatement,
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
  structuredTypoFrequencyStatement,
  structuredTypoTermsUpsertStatement,
} from '../../src/search/structured/sql/write.ts';
import { evaluateTsQuery } from '../../src/search/structured/tsquery.ts';

const dialect = new PgDialect();
const render = (statement: SQL) => dialect.sqlToQuery(statement);

const tenantId = '10000000-0000-4000-8000-000000000001';
const entryId = '20000000-0000-4000-8000-000000000002';
/** Scope 43 is `17` in base 36: every full-vector lexeme carries the prefix `17|`. */
const scope = { scopeId: '43', tenantId };
const SCOPE_PARAMS = [tenantId, '43'];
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
  memberLevelFacets: new Set(['size']),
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

const cursor = (key: CoreSearchStructuredCursorInput['key']): CoreSearchStructuredCursorInput => ({
  activeRevision: '3',
  fingerprint: 'f'.repeat(64),
  invalidationRevision: '1',
  key,
  scopeId: '43',
  version: 1,
});

describe('candidates and lookups', () => {
  it('reads text candidates through the definer routine with the scope-prefixed prefilter as one parameter', () => {
    const query = render(structuredCandidatesSql(planOf(textQuery)) ?? expect.fail('text read has candidates'));
    expect(query.sql).toBe(
      'select c.entry_id from core.search_structured_candidates($1::uuid, $2::bigint, $3::tsquery) c',
    );
    expect(query.params).toEqual([...SCOPE_PARAMS, "'17|t:triko' & ( '17|t:cervene' | '17|m:1a' )"]);
  });

  it('unites the probed codes and skips the routine when the prefilter is constantly false', () => {
    const codes = { compatibility: 'strict', probes: ['TR-001'] } as const;
    const withCodes = render(
      structuredCandidatesSql(planOf({ ...textQuery, codes })) ?? expect.fail('code read has candidates'),
    );
    expect(withCodes.sql).toBe(
      'select c.entry_id from core.search_structured_candidates($1::uuid, $2::bigint, $3::tsquery) c union select k.entry_id from code k',
    );
    const unmatched = planOf(textQuery, { prefilter: { kind: 'false' } });
    expect(render(structuredCandidatesSql(unmatched) ?? expect.fail('text read has candidates'))).toEqual({
      params: [],
      sql: 'select null::uuid as entry_id where false',
    });
    expect(structuredCandidatesSql(planOf(browseQuery))).toBeUndefined();
  });

  it('groups the probed codes per entry and member, the probes bound as one array', () => {
    const query = render(structuredCodeProbesSql(scope, ['TR-001', 'a"b']));
    expect(query.sql).toBe(
      'select k.entry_id, k.member_ordinal, bool_or(k.state = \'current\') as cur, bool_or(k.state = \'historical\') as hist from "core"."search_structured_codes" k where k.tenant_id = $1::uuid and k.scope_id = $2::bigint and k.code_value = any($3::text[]) group by k.entry_id, k.member_ordinal',
    );
    expect(query.params).toEqual([...SCOPE_PARAMS, String.raw`{"TR-001","a\"b"}`]);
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

  it('resolves dictionary keys and member-level facets inside the scope', () => {
    const lookup = render(
      structuredKeyLookupStatement(scope, STRUCTURED_KEY_KIND_TERM, [
        { facetKey: 'color', unitKey: '', valueKey: 'red' },
        { facetKey: 'brand', unitKey: '', valueKey: "O'Neil" },
      ]),
    );
    expect(lookup.sql).toBe(
      'select k.key_id, k.facet_key, k.value_key, k.unit_key, k.member_level from unnest($1::text[], $2::text[], $3::text[]) r(facet_key, value_key, unit_key) join "core"."search_structured_keys" k on k.tenant_id = $4::uuid and k.scope_id = $5::bigint and k.kind = 2 and k.facet_key = r.facet_key and k.value_key = r.value_key and k.unit_key = r.unit_key',
    );
    expect(lookup.params).toEqual(['{"color","brand"}', `{"red","O'Neil"}`, '{"",""}', ...SCOPE_PARAMS]);
    const facets = render(structuredMemberLevelFacetsStatement(scope, ['color', 'size']));
    expect(facets.sql).toBe(
      'select distinct k.facet_key from "core"."search_structured_keys" k where k.tenant_id = $1::uuid and k.scope_id = $2::bigint and k.kind = 2 and k.facet_key = any($3::text[]) and k.member_level',
    );
    expect(facets.params).toEqual([...SCOPE_PARAMS, '{"color","size"}']);
  });
});

describe('document leaves and member paths', () => {
  it('evaluates every leaf on the short vector first and on the prefixed full vector on a miss', () => {
    const query = render(structuredDocSql(planOf({ ...textQuery, leaves: [TRIKO] }), true));
    expect(query.sql).toBe(
      'select e.entry_id, e.resource_id, e.title_sort, e.title_key, e.has_member_text, e.product_value_ids, e.product_metrics, (e.lex_short @@ $1::tsquery or e.lex_full @@ $2::tsquery) as l0 from "core"."search_structured_entries" e where e.tenant_id = $3::uuid and e.scope_id = $4::bigint and e.entry_id in (select c.entry_id from cand c)',
    );
    expect(query.params).toEqual(["'t:triko'", "'17|t:triko'", ...SCOPE_PARAMS]);
    expect(render(structuredDocSql(planOf(browseQuery), false)).sql).toBe(
      'select e.entry_id, e.resource_id, e.title_sort, e.title_key, e.has_member_text, e.product_value_ids, e.product_metrics from "core"."search_structured_entries" e where e.tenant_id = $1::uuid and e.scope_id = $2::bigint',
    );
  });

  it('takes a leaf from the document or from the one member, and the tier from the first level that holds', () => {
    const query = render(structuredPathsSql(planOf(textQuery)));
    expect(query.sql).toBe(
      'select q.*, (q.text_tier is not null or q.code_current or q.code_historical) as live from (select m.entry_id, m.ordinal, m.member_key, m.value_ids, m.num_ids, m.num_values, m.metrics, case when (b.b0 and b.b1) then 0 when (b.b0 and (b.b1 or b.b2)) then 1 end as text_tier, false as code_current, false as code_historical, 0 as fails from "core"."search_structured_members" m join doc d on d.entry_id = m.entry_id cross join lateral (select (d.l0 or coalesce(m.lexemes @@ $1::tsquery, false)) as b0, (d.l1 or coalesce(m.lexemes @@ $2::tsquery, false)) as b1, (d.l2 or coalesce(m.lexemes @@ $3::tsquery, false)) as b2) b where m.tenant_id = $4::uuid and m.scope_id = $5::bigint) q',
    );
    expect(query.params).toEqual(["'t:triko'", "'t:cervene'", "'m:1a'", ...SCOPE_PARAMS]);
  });

  it('sets one failure bit per filter: terms by id overlap, range per (facet, unit) key, metric ranges none', () => {
    const compiled: CompiledStructuredQuery = {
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
    const query = render(structuredPathsSql(planOf(compiled)));
    expect(query.sql).toContain(
      '(case when not (m.value_ids && $1::integer[]) then 1 else 0 end) | (case when not exists (select 1 from unnest(m.num_ids, m.num_values) x(i, v) where x.i = $2::integer and x.v >= $3::numeric and x.v < $4::numeric) then 2 else 0 end) | (case when not exists (select 1 from unnest(m.num_ids, m.num_values) x(i, v) where x.i = $5::integer) then 8 else 0 end) as fails',
    );
    // The value the scope never allocated has no id; the unknown (facet, unit) key matches no row.
    expect(query.params).toEqual(['{4}', 9, '60.5', '120', 0, ...SCOPE_PARAMS]);
    expect(query.sql).toContain('select q.*, true as live from (');
  });

  it('binds a strict code to the member of the path and a broad code to the entry', () => {
    const strict = planOf({ ...browseQuery, codes: { compatibility: 'strict', probes: ['TR-001'] } });
    expect(render(structuredPathsSql(strict)).sql).toContain(
      'exists (select 1 from code c where c.entry_id = m.entry_id and c.cur and (c.member_ordinal is null or c.member_ordinal = m.ordinal)) as code_current, exists (select 1 from code c where c.entry_id = m.entry_id and c.hist and (c.member_ordinal is null or c.member_ordinal = m.ordinal)) as code_historical',
    );
    const broad = planOf({ ...browseQuery, codes: { compatibility: 'broad', probes: ['TR-001'] } });
    expect(render(structuredPathsSql(broad)).sql).toContain(
      'exists (select 1 from code c where c.entry_id = m.entry_id and c.cur) as code_current, exists (select 1 from code c where c.entry_id = m.entry_id and c.hist) as code_historical',
    );
  });

  it('evaluates member-less entries on their document row only when nothing can tell members apart', () => {
    const productLevel: CompiledStructuredQuery = {
      ...textQuery,
      filters: [{ facet: 'color', kind: 'terms', valueKeys: [RED] }],
    };
    const fast = planOf(productLevel, { window: windowOf({ matchedMembers: 0 }) });
    expect(structuredFastPath(fast)).toBe(true);
    const query = render(structuredPathsSql(fast));
    expect(query.sql).toContain(
      'where m.tenant_id = $5::uuid and m.scope_id = $6::bigint and d.has_member_text union all ',
    );
    expect(query.sql).toContain(
      "union all select d.entry_id, 0 as ordinal, null::text as member_key, d.product_value_ids as value_ids, '{}'::integer[] as num_ids, '{}'::numeric[] as num_values, d.product_metrics as metrics, case when (d.l0 and d.l1) then 0 when (d.l0 and (d.l1 or d.l2)) then 1 end as text_tier, false as code_current, false as code_historical, (case when not (d.product_value_ids && $7::integer[]) then 1 else 0 end) as fails from doc d where not d.has_member_text) q",
    );

    const memberFilter = { ...textQuery, filters: [{ facet: 'size', kind: 'terms', valueKeys: [SIZE_XL] }] } as const;
    const metricOrder = {
      ...productLevel,
      order: { direction: 'asc', kind: 'metric', members: 'matching', metric: 'price', metricIndex: 0 },
    } as const;
    const rangeFilter = {
      ...productLevel,
      filters: [{ facet: 'width', facetUnit: WIDTH_CM, kind: 'range', unit: 'cm' }],
    } as const;
    const strictCodes = { ...productLevel, codes: { compatibility: 'strict', probes: ['TR-001'] } } as const;
    const sizeCount = {
      ...productLevel,
      counts: [{ facet: 'size', filterIndex: null, kind: 'terms', limit: 10 }],
    } as const;
    const noMembers = { window: windowOf({ matchedMembers: 0 }) };
    expect(structuredFastPath(planOf(productLevel))).toBe(false);
    expect(structuredFastPath(planOf(memberFilter, noMembers))).toBe(false);
    expect(structuredFastPath(planOf(metricOrder, noMembers))).toBe(false);
    expect(structuredFastPath(planOf(rangeFilter, noMembers))).toBe(false);
    expect(structuredFastPath(planOf(strictCodes, noMembers))).toBe(false);
    expect(structuredFastPath(planOf(sizeCount, noMembers))).toBe(false);
    expect(render(structuredPathsSql(planOf(memberFilter, noMembers))).sql).not.toContain('union all');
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
      'select p.entry_id, count(*) filter (where p.live and p.fails = 0) as matched_count, min(p.text_tier) filter (where p.live and p.fails = 0) as text_tier, coalesce(bool_or(p.code_current) filter (where p.live and p.fails = 0), false) as current_code, coalesce(bool_or(p.code_historical) filter (where p.live and p.fails = 0), false) as historical_code, array_agg(p.member_key order by p.ordinal) filter (where p.live and p.fails = 0 and p.member_key is not null) as matched_members, array_agg(p.ordinal order by p.ordinal) filter (where p.live and p.fails = 0) as matched_ordinals, (array_agg(p.ordinal order by p.text_tier, p.ordinal) filter (where p.live and p.fails = 0 and p.text_tier is not null))[1] as evidence_ordinal, case when bool_and(p.metrics[1] is not null) filter (where p.live and p.fails = 0) then min(p.metrics[1]) filter (where p.live and p.fails = 0) end as u0, case when bool_and(p.metrics[3] is not null) then min(p.metrics[3]) end as u2 from paths p group by p.entry_id',
    );
    expect(agg.params).toEqual([]);
    const result = render(structuredResultSql(planOf(compiled)));
    expect(result.sql).toBe(
      'select a.* from agg a where a.matched_count > 0 and ((a.u0 is not null and a.u0 <= $1::numeric) and (a.u2 is not null and a.u2 > $2::numeric))',
    );
    expect(result.params).toEqual(['500', '0']);
  });
});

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
    const [req, tv, tc] = structuredTermsCountRelations(planOf(filtered)).map(({ body, name }) => ({
      name,
      query: render(body),
    }));
    expect([req?.name, tv?.name, tc?.name]).toEqual(['req', 'tv', 'tc']);
    expect(req?.query.sql).toBe(
      'select k.key_id, f.ci, f.own_bit, k.value_key from (values ($1::text, 0, 1, null::text[]), ($2::text, 1, 0, $3::text[])) f(facet_key, ci, own_bit, listed) join "core"."search_structured_keys" k on k.tenant_id = $4::uuid and k.scope_id = $5::bigint and k.kind = 2 and k.facet_key = f.facet_key and (f.listed is null or k.value_key = any(f.listed))',
    );
    expect(req?.query.params).toEqual(['color', 'brand', `{"O'Neil","Zara"}`, ...SCOPE_PARAMS]);
    expect(tv?.query).toEqual({
      params: [],
      sql: 'select v.key_id, r.own_bit, p.entry_id from paths p cross join lateral unnest(p.value_ids) v(key_id) join req r on r.key_id = v.key_id where p.live and (p.fails & ~r.own_bit) = 0 group by v.key_id, r.own_bit, p.entry_id',
    });
    expect(tc?.query).toEqual({
      params: [],
      sql: 'select tv.key_id, count(*) filter (where (true)) as hyp, count(*) filter (where tv.own_bit <> 0 and a.matched_count > 0 and true) as carried from tv join agg a on a.entry_id = tv.entry_id group by tv.key_id',
    });
    expect(structuredTermsCountRelations(planOf(browseQuery))).toEqual([]);
  });

  it('adds the kept members under an own filter; lists keep request order, discovery sorts by count', () => {
    const [color, brand] = structuredCountExpressions(planOf(filtered)).map(render);
    expect(color?.sql).toBe(
      `(select coalesce(jsonb_agg(jsonb_build_array(x.value_key, x.n) order by x.n desc, x.value_key collate "C"), '[]'::jsonb) from (select r.value_key, coalesce(tc.hyp, 0) + (select count(*) from result) - coalesce(tc.carried, 0) as n from req r join tc on tc.key_id = r.key_id where r.ci = 0 and coalesce(tc.hyp, 0) + (select count(*) from result) - coalesce(tc.carried, 0) > 0 order by n desc, r.value_key collate "C" limit $1::integer) x)`,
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
    const [, tv, tc] = structuredTermsCountRelations(planOf(compiled)).map(({ body }) => render(body));
    expect(tv?.sql).toContain(
      'select v.key_id, r.own_bit, p.entry_id, bool_and(p.metrics[1] is not null) as k0, min(p.metrics[1]) as m0 from paths p',
    );
    expect(tc?.sql).toContain(
      'count(*) filter (where (true and (case when tv.own_bit <> 0 and a.matched_count > 0 then a.u0 is not null and tv.k0 and (least(tv.m0, a.u0) is not null and least(tv.m0, a.u0) <= $1::numeric) else tv.k0 and (tv.m0 is not null and tv.m0 <= $2::numeric) end))) as hyp',
    );
    expect(tc?.sql).toContain(
      'count(*) filter (where tv.own_bit <> 0 and a.matched_count > 0 and ((a.u0 is not null and a.u0 <= $3::numeric))) as carried',
    );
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
    expect(range?.sql).toBe(
      "(select jsonb_build_object('buckets', (select jsonb_agg(coalesce(c.n, 0) order by g.bucket) from generate_series(0, 2) g(bucket) left join (select e.bucket, count(*) as n from (select b.bucket, p.entry_id from paths p cross join lateral (select distinct width_bucket(x.v, $1::numeric[]) as bucket from unnest(p.num_ids, p.num_values) x(i, v) where x.i = $2::integer) b where p.live and (p.fails & ~2) = 0 group by b.bucket, p.entry_id) e join agg a on a.entry_id = e.entry_id where (true and true) group by e.bucket) c on c.bucket = g.bucket), 'max', trim_scale(max(e.hi))::text, 'min', trim_scale(min(e.lo))::text) from (select p.entry_id, min(n.lo) as lo, max(n.hi) as hi from paths p left join lateral (select min(x.v) as lo, max(x.v) as hi from unnest(p.num_ids, p.num_values) x(i, v) where x.i = $3::integer) n on true where p.live and (p.fails & ~2) = 0 group by p.entry_id) e join agg a on a.entry_id = e.entry_id where (true and true))",
    );
    expect(range?.params).toEqual(['{60,120}', 9, 9]);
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
  const tail = { k4: "Triko 'červené'", k5: 'product-7' };

  it('orders relevance by protected tier, pin, negated score, title and resource in "C"', () => {
    expect(render(structuredOrderBySql(relevance, 'q')).sql).toBe(
      'q.k1, q.k2, q.k3, q.k4 collate "C", q.k5 collate "C"',
    );
    const keyset = render(structuredKeysetSql(relevance, 'q', { k1: 1, k2: 32_767, k3: '-300160', ...tail }));
    expect(keyset.sql).toBe(
      '(q.k1, q.k2, q.k3, q.k4 collate "C", q.k5 collate "C") > ($1::integer, $2::integer, $3::integer, $4::text collate "C", $5::text collate "C")',
    );
    expect(keyset.params).toEqual([1, 32_767, '-300160', "Triko 'červené'", 'product-7']);
  });

  it('keeps unknown metrics last in both directions', () => {
    expect(render(structuredOrderBySql(metricOrder('asc'), 'q')).sql).toBe('q.k1, q.k3, q.k5 collate "C"');
    expect(render(structuredOrderBySql(metricOrder('desc'), 'q')).sql).toBe('q.k1, q.k3 desc, q.k5 collate "C"');
    const ascending = render(
      structuredKeysetSql(metricOrder('asc'), 'q', { k1: 0, k2: 0, k3: '249.9', k4: '', k5: tail.k5 }),
    );
    expect(ascending.sql).toBe(
      '(q.k1 = 1 or q.k3 > $1::numeric or (q.k3 = $2::numeric and q.k5 collate "C" > $3::text collate "C"))',
    );
    expect(ascending.params).toEqual(['249.9', '249.9', 'product-7']);
    const descending = render(
      structuredKeysetSql(metricOrder('desc'), 'q', { k1: 0, k2: 0, k3: '249.9', k4: '', k5: tail.k5 }),
    );
    expect(descending.sql).toBe(
      '(q.k1 = 1 or q.k3 < $1::numeric or (q.k3 = $2::numeric and q.k5 collate "C" > $3::text collate "C"))',
    );
    expect(descending.params).toEqual(['249.9', '249.9', 'product-7']);
    const unknown = render(
      structuredKeysetSql(metricOrder('desc'), 'q', { k1: 1, k2: 0, k3: '', k4: '', k5: tail.k5 }),
    );
    expect(unknown.sql).toBe('q.k1 = 1 and q.k5 collate "C" > $1::text collate "C"');
    expect(unknown.params).toEqual(['product-7']);
    const ranked = render(structuredRankedSql(planOf({ ...browseQuery, order: metricOrder('asc') }))).sql;
    expect(ranked).toContain("''::text as k4");
    expect(ranked).not.toContain('d.title_sort as k4');
    expect(render(structuredRankedSql(planOf({ ...browseQuery, order: relevance }))).sql).toContain(
      'd.title_sort as k4',
    );
  });

  it('orders names by folded key and title in the direction and the resource always ascending', () => {
    const key = { k1: 0, k2: 0, k3: 'triko cervene', ...tail };
    expect(render(structuredOrderBySql({ direction: 'desc', kind: 'name' }, 'q')).sql).toBe(
      'q.k3 collate "C" desc, q.k4 collate "C" desc, q.k5 collate "C"',
    );
    const ascending = render(structuredKeysetSql({ direction: 'asc', kind: 'name' }, 'q', key));
    expect(ascending.sql).toBe(
      '(q.k3 collate "C", q.k4 collate "C", q.k5 collate "C") > ($1::text collate "C", $2::text collate "C", $3::text collate "C")',
    );
    expect(ascending.params).toEqual(['triko cervene', "Triko 'červené'", 'product-7']);
    const descending = render(structuredKeysetSql({ direction: 'desc', kind: 'name' }, 'q', key));
    expect(descending.sql).toBe(
      '(q.k3 collate "C" < $1::text collate "C" or (q.k3 collate "C" = $2::text collate "C" and (q.k4 collate "C" < $3::text collate "C" or (q.k4 collate "C" = $4::text collate "C" and q.k5 collate "C" > $5::text collate "C"))))',
    );
    expect(descending.params).toEqual([
      'triko cervene',
      'triko cervene',
      "Triko 'červené'",
      "Triko 'červené'",
      'product-7',
    ]);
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
      codes: { compatibility: 'strict', probes: ['TR-001'] },
      order,
    };
    expect(structuredTierPriorities(compiled)).toEqual(order.priorities);
    const ranked = render(structuredRankedSql(planOf(compiled)));
    expect(ranked.sql).toContain(
      'least(case when d.title_key = $1::text then 1 end, case when r.historical_code then 3 end, case r.text_tier when 0 then 0 when 1 then 2 end) as tier_pos',
    );
    expect(ranked.sql).toContain(
      '(case r.text_tier when 0 then (case when e.lex_short @@ $2::tsquery then $3::integer when e.lex_short @@ $4::tsquery then $5::integer when e.lex_short @@ $6::tsquery then $7::integer else $8::integer end) + (case when e.lex_short @@ $9::tsquery then',
    );
    expect(ranked.sql).toContain(
      'greatest(-1000000, least(1000000, (case when r.s0 then $30::integer else 0 end) + (case when d.resource_id = any($31::text[]) then $32::integer else 0 end))) as adjustment, coalesce(case d.resource_id when $33::text then $34::integer end, 32767) as pin',
    );
    expect(ranked.sql).toContain(
      '(case when x.current_code then 0 else 1 end) as k1, (case when x.current_code then 32767 else x.pin end) as k2, -(case when x.current_code then x.score else coalesce((5 - x.tier_pos) * 100000, 0) + x.score + x.adjustment end) as k3 from (',
    );
    expect(ranked.params.slice(0, 8)).toEqual([
      'triko cervene',
      "'t:triko':A",
      100,
      "'t:triko':AB",
      60,
      "'t:triko':ABC",
      30,
      10,
    ]);
    expect(ranked.params.slice(29, 34)).toEqual([250_000, '{"product-9"}', -40, 'product-7', 2]);
    // The boosted value is read on matched paths only.
    expect(render(structuredAggSql(planOf(compiled))).sql).toContain(
      'coalesce(bool_or(p.value_ids @> $1::integer[]) filter (where p.live and p.fails = 0), false) as s0',
    );
  });
});

/** Names of the materialized relations of a statement, in statement order. */
const relations = (statement: string): readonly string[] =>
  statement
    .split(' as materialized (')
    .slice(0, -1)
    .map((part) => part.slice(part.lastIndexOf(' ') + 1));

/** The end of a page statement without total or counts: the page rows joined to their index rows. */
const HYDRATED_PAGE =
  'from page h join "core"."search_index_entries" i on i.tenant_id = $n::uuid and i.search_index_entry_id = h.entry_id and i.structured_scope_id = $n::bigint) as hits, null::integer as total';
/** A statement with its parameter numbers blanked, to compare a part whose position varies. */
const unnumbered = (statement: string): string => statement.replaceAll(/\$\d+/gu, '$n');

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
    codes: { compatibility: 'strict', probes: ['TR-001'] },
    counts: [{ facet: 'color', filterIndex: 0, kind: 'terms', limit: 20 }],
    filters: [{ facet: 'color', kind: 'terms', valueKeys: [RED] }],
  };

  it('returns hits, total and counts from one statement over one candidate set', () => {
    const after = cursor({ k1: 1, k2: 32_767, k3: '-300160', k4: "Triko 'červené'", k5: 'product-7' });
    const query = render(structuredPageStatement(planOf(compiled, { window: windowOf({ after, total: true }) })));
    expect(relations(query.sql)).toEqual([
      'code',
      'cand',
      'doc',
      'paths',
      'agg',
      'result',
      'req',
      'tv',
      'tc',
      'ranked',
      'page',
    ]);
    expect(query.sql.startsWith('with code as materialized (select k.entry_id, k.member_ordinal')).toBe(true);
    expect(query.sql).toContain(
      'page as materialized (select q.* from ranked q where (q.k1, q.k2, q.k3, q.k4 collate "C", q.k5 collate "C") > (',
    );
    expect(query.sql).toContain('order by q.k1, q.k2, q.k3, q.k4 collate "C", q.k5 collate "C" limit ');
    expect(query.sql).toContain(
      "'k3', h.k3::text, 'k4', h.k4, 'k5', h.k5, 'matchedMembers', coalesce(to_jsonb(h.matched_members[1:",
    );
    expect(query.sql).toContain('and (k.member_ordinal is null or k.member_ordinal = any(h.matched_ordinals))');
    expect(unnumbered(query.sql)).toContain(
      `order by h.k1, h.k2, h.k3, h.k4 collate "C", h.k5 collate "C"), '[]'::jsonb) from page h join "core"."search_index_entries" i on i.tenant_id = $n::uuid and i.search_index_entry_id = h.entry_id and i.structured_scope_id = $n::bigint join doc d on d.entry_id = h.entry_id join "core"."search_structured_entries" e on e.tenant_id = $n::uuid and e.scope_id = $n::bigint and e.entry_id = h.entry_id left join "core"."search_structured_members" m on m.tenant_id = $n::uuid and m.scope_id = $n::bigint and m.entry_id = h.entry_id and m.ordinal = h.evidence_ordinal) as hits, (select count(*) from result)::integer as total, (select coalesce(jsonb_agg(`,
    );
    expect(query.sql.endsWith(' as c0')).toBe(true);
    // Page size 24 reads 25 rows; at most three matched members are returned.
    expect(query.params).toContain(25);
    expect(query.params).toContain(3);
  });

  it('browses the whole scope without a candidate relation, a tier or a total', () => {
    const query = render(structuredPageStatement(planOf(browseQuery)));
    expect(relations(query.sql)).toEqual(['doc', 'paths', 'agg', 'result', 'ranked', 'page']);
    expect(query.sql).toContain('null::integer as tier_pos');
    expect(query.sql).toContain(
      '0 as k1, 0 as k2, d.title_key as k3 from result r join doc d on d.entry_id = r.entry_id',
    );
    expect(query.sql).toContain("'codes', null::jsonb");
    expect(query.sql).toContain("'evidence', null::jsonb");
    // The hit document comes from the index row of the page rows only; no evidence rows are read.
    expect(unnumbered(query.sql).endsWith(HYDRATED_PAGE)).toBe(true);
    expect(query.params.slice(-2)).toEqual(SCOPE_PARAMS);
  });

  it('returns the index row of every hit and the evidence inputs of its evidence path', () => {
    const query = render(structuredPageStatement(planOf(textQuery)));
    expect(unnumbered(query.sql)).toContain(
      "'document', jsonb_build_object('bodyText', i.body_text, 'facetsJson', i.facets_json, 'legalEntityId', i.legal_entity_id, 'projectionVersion', i.projection_version::text, 'sourceModuleKey', i.source_module_key, 'sourceResourceId', i.source_resource_id, 'sourceResourceType', i.source_resource_type, 'tenantId', i.tenant_id, 'title', i.title, 'writerModuleKey', i.writer_module_key), 'entryId', h.entry_id, 'evidence', case when h.evidence_ordinal is not null then jsonb_build_object('document', (select coalesce(jsonb_agg(jsonb_build_array(substr(u.lexeme, $n::integer), u.positions, u.weights) order by u.lexeme collate \"C\"), '[]'::jsonb) from unnest(e.lex_full) u where u.positions is not null), 'documentSpans', to_jsonb(e.role_spans), 'leafBits', to_jsonb(array[(d.l0 or coalesce(m.lexemes @@ $n::tsquery, false)), (d.l1 or coalesce(m.lexemes @@ $n::tsquery, false)), (d.l2 or coalesce(m.lexemes @@ $n::tsquery, false))]::boolean[]), 'member', (select coalesce(jsonb_agg(jsonb_build_array(substr(u.lexeme, $n::integer), u.positions, u.weights) order by u.lexeme collate \"C\"), '[]'::jsonb) from unnest(m.lexemes) u where u.positions is not null), 'memberSpans', coalesce(to_jsonb(m.role_spans), '[]'::jsonb)) end, 'evidenceOrdinal', h.evidence_ordinal,",
    );
    // The scope prefix `17|` is cut from the document lexemes; a member vector has no prefix.
    expect(query.params.slice(-12)).toEqual([
      4,
      "'t:triko'",
      "'t:cervene'",
      "'m:1a'",
      1,
      3,
      ...SCOPE_PARAMS,
      ...SCOPE_PARAMS,
      ...SCOPE_PARAMS,
    ]);
    // The hydration join belongs to the returned page only.
    expect(query.sql.split('"core"."search_index_entries"').length).toBe(2);
    // Every leaf a tier formula reads is a leaf bit `paths` defines, and the hydrated bits are those same leaves.
    const numbered = (pattern: RegExp): readonly number[] =>
      [...new Set(Array.from(query.sql.matchAll(pattern), (match) => Number(match.groups?.['leaf'])))].toSorted(
        (left, right) => left - right,
      );
    const leafIndexes = textQuery.leaves.map((_, index) => index);
    expect(numbered(/ as b(?<leaf>\d+)\b/gu)).toEqual(leafIndexes);
    expect(numbered(/\bb\.b(?<leaf>\d+)\b/gu)).toEqual(leafIndexes);
    expect(numbered(/\(d\.l(?<leaf>\d+) or coalesce\(m\.lexemes @@ \$\d+::tsquery, false\)\)[,\]]/gu)).toEqual(
      leafIndexes,
    );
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
    const query = render(structuredPageStatement(plan));
    expect(relations(query.sql)).toEqual(['page']);
    expect(
      query.sql.startsWith(
        'with page as materialized (select e.entry_id, null::integer as text_tier, null::integer as evidence_ordinal, null::text[] as matched_members, 0 as k1, 0 as k2, e.title_key as k3, e.title_sort as k4, e.resource_id as k5, null::integer as tier_pos, null::numeric as metric from "core"."search_structured_entries" e where e.tenant_id = $1::uuid and e.scope_id = $2::bigint order by e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C" limit $3::integer) select (select coalesce(jsonb_agg(jsonb_build_object(',
      ),
    ).toBe(true);
    expect(unnumbered(query.sql).endsWith(HYDRATED_PAGE)).toBe(true);
    expect(query.sql).not.toContain('search_structured_members');
    expect(query.sql).not.toContain('group by');
    expect(query.params).toEqual([...SCOPE_PARAMS, 25, 0, ...SCOPE_PARAMS]);

    const after = cursor({ k1: 0, k2: 0, k3: 'triko cervene', k4: "Triko 'červené'", k5: 'product-7' });
    const next = render(
      structuredPageStatement(planOf(browseQuery, { window: windowOf({ after, matchedMembers: 0 }) })),
    );
    expect(next.sql).toContain(
      'where e.tenant_id = $1::uuid and e.scope_id = $2::bigint and (e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C") > ($3::text collate "C", $4::text collate "C", $5::text collate "C") order by e.title_key collate "C", e.title_sort collate "C", e.resource_id collate "C" limit $6::integer)',
    );
    expect(next.params.slice(0, 6)).toEqual([...SCOPE_PARAMS, 'triko cervene', "Triko 'červené'", 'product-7', 25]);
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
      planOf({ ...browseQuery, codes: { compatibility: 'broad', probes: ['TR-001'] } }, { window: lean }),
      planOf(withoutText(TRIKO), { window: lean }),
      planOf(textQuery, { window: lean }),
    ];
    expect(browses.map(structuredIsNameBrowse)).toEqual(browses.map(() => false));
    expect(browses.map((plan) => relations(render(structuredPageStatement(plan)).sql).includes('paths'))).toEqual(
      browses.map(() => true),
    );
  });

  it('reports the order metric as canonical decimal text and the cursor part empty when unknown', () => {
    const order: ResolvedOrder = { direction: 'desc', kind: 'metric', members: 'all', metric: 'price', metricIndex: 1 };
    const query = render(structuredPageStatement(planOf({ ...browseQuery, order })));
    expect(query.sql).toContain('case when bool_and(p.metrics[2] is not null) then min(p.metrics[2]) end as u1');
    expect(query.sql).toContain(
      'r.u1 as metric, (case when r.u1 is null then 1 else 0 end) as k1, 0 as k2, r.u1 as k3',
    );
    expect(query.sql).toContain("'k3', coalesce(trim_scale(h.k3)::text, '')");
    expect(query.sql).toContain("'metric', trim_scale(h.metric)::text");
  });

  it('never writes request text into the statement', () => {
    const hostile = "x'); drop table core.tenants; --";
    const injected: CompiledStructuredQuery = {
      ...compiled,
      codes: { compatibility: 'broad', probes: [hostile] },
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
    const after = cursor({ k1: 1, k2: 32_767, k3: '-5', k4: hostile, k5: hostile });
    const query = render(structuredPageStatement(planOf(injected, { window: windowOf({ after }) })));
    expect(query.sql).not.toContain('drop table');
    expect(query.sql).not.toContain('triko');
    // Prefilter, probes (twice), leaf (three vectors and the evidence bit), count facet and listed
    // values (three), query key, score queries (three), pin, boosted resource and both cursor texts.
    expect(query.params.filter((param) => String(param).includes('drop table')).length).toBe(18);
  });
});

describe('writes', () => {
  const profile: CoreSearchStructuredProfileInput = {
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 1,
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
        { facetKey: 'color', keyId: 4, kind: 2, memberLevel: false, unitKey: '', valueKey: 'red' },
        { facetKey: 'width', keyId: 9, kind: 3, memberLevel: true, unitKey: 'cm', valueKey: '' },
      ]),
    );
    expect(keys.sql).toBe(
      'insert into "core"."search_structured_keys" (tenant_id, scope_id, key_id, kind, facet_key, value_key, unit_key, member_level) select $1::uuid, $2::bigint, x.key_id, x.kind, x.facet_key, x.value_key, x.unit_key, x.member_level from unnest($3::integer[], $4::smallint[], $5::text[], $6::text[], $7::text[], $8::boolean[]) x(key_id, kind, facet_key, value_key, unit_key, member_level)',
    );
    expect(keys.params).toEqual([
      ...SCOPE_PARAMS,
      '{4,9}',
      '{2,3}',
      '{"color","width"}',
      '{"red",""}',
      '{"","cm"}',
      '{false,true}',
    ]);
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
  const ids = {
    entryId,
    numberKeyIds: new Map([[WIDTH_CM, 9]]),
    roles: ['title', 'brand', 'category', 'variant-label'],
    scopeId: scope.scopeId,
    termKeyIds: new Map([
      [RED, 4],
      [SIZE_XL, 6],
    ]),
    typoTermIds: new Map([
      ['triko', 30],
      ['cervene', 31],
    ]),
  };

  it('turns a built index document into rows: prefixed full vector, ids instead of keys, null as unknown', () => {
    const rows = Result.getOrThrow(structuredDocumentRows({ document, ...ids }));
    expect(rows.entry).toEqual({
      entryId,
      hasMemberText: true,
      lexFull: "'17|f:4' '17|t:cervene':2A '17|t:o''neil':4B '17|t:triko':1A '17|u:prodlouzene'",
      lexShort: "'t:cervene':2A 't:triko':1A 'u:prodlouzene':1C",
      productMetrics: [null],
      productValueIds: [4],
      resourceId: 'product-7',
      roleSpans: [0, 1, 2, 1, 4, 4],
      structuredFingerprint: 'a'.repeat(64),
      titleKey: 'triko cervene',
      titleSort: 'Triko červené',
      typoTermIds: [31, 30],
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
        valueIds: [4],
      },
      {
        entryId,
        lexemes: "'t:prodlouzene':1C",
        memberKey: 'variant-xl',
        metrics: [null],
        numIds: [9],
        numValues: ['60.5'],
        ordinal: 1,
        roleSpans: [3, 1, 1],
        valueIds: [4, 6],
      },
    ]);
    expect(rows.codes).toEqual([
      { codeKind: 'sku', codeValue: 'TR-001-XL', entryId, memberOrdinal: 1, state: 'current', target: 'variant' },
      {
        codeKind: 'ean',
        codeValue: '8590000000017',
        entryId,
        memberOrdinal: null,
        state: 'historical',
        target: 'product',
      },
    ]);
  });

  it('refuses a document whose keys or typo terms are not fully allocated', () => {
    const missing = structuredDocumentRows({ document, ...ids, termKeyIds: new Map([[RED, 4]]) });
    expect(Result.isFailure(missing) ? missing.failure.reason : null).toContain('without an allocated id');
    const untermed = structuredDocumentRows({ document, ...ids, typoTermIds: new Map([['triko', 30]]) });
    expect(Result.isFailure(untermed)).toBe(true);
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
    const branded = Result.getOrThrow(structuredDocumentRows({ document, ...ids }));
    const categorized = Result.getOrThrow(structuredDocumentRows({ document: asCategory, ...ids }));
    expect(categorized.entry.lexFull).toBe(branded.entry.lexFull);
    expect(categorized.entry.lexShort).toBe(branded.entry.lexShort);
    expect(branded.entry.roleSpans).toEqual([0, 1, 2, 1, 4, 4]);
    expect(categorized.entry.roleSpans).toEqual([0, 1, 2, 2, 4, 4]);

    // The roles of a leaf are those whose span of the vector satisfies it, as in the evaluator.
    const rolesOf = (probe: TsQueryNode, triples: readonly number[]): readonly string[] =>
      (structuredRoleSpansOf(triples, ids.roles) ?? expect.fail('stored spans decode')).flatMap(
        ({ from, role, to }) => {
          const within = new Map(
            Array.from(
              document.full,
              ([text, positions]) =>
                [text, positions.filter(({ position }) => position >= from && position <= to)] as const,
            ).filter(([, positions]) => positions.length > 0),
          );
          return evaluateTsQuery(probe, within) ? [role] : [];
        },
      );
    const oneil = lexeme("t:o'neil");
    expect(rolesOf(oneil, branded.entry.roleSpans)).toEqual(['brand']);
    expect(rolesOf(oneil, categorized.entry.roleSpans)).toEqual(['category']);
    expect(rolesOf(TRIKO, categorized.entry.roleSpans)).toEqual(['title']);

    expect(structuredRoleSpansOf(branded.entry.roleSpans, ids.roles)).toEqual(document.roleSpans);
    expect(structuredRoleSpanTriples([{ from: 1, role: 'undeclared', to: 1 }], ids.roles)).toBeUndefined();
    expect(structuredRoleSpansOf([0, 1], ids.roles)).toBeUndefined();
    expect(structuredRoleSpansOf([9, 1, 1], ids.roles)).toBeUndefined();
    const undeclared = structuredDocumentRows({ document, ...ids, roles: ['title'] });
    expect(Result.isFailure(undeclared) ? undeclared.failure.reason : null).toContain(
      'role the profile does not declare',
    );
  });

  it('writes only columns the Drizzle tables declare', () => {
    const rows = Result.getOrThrow(structuredDocumentRows({ document, ...ids }));
    expect({
      codes: undeclaredColumns(searchStructuredCodes, structuredCodesInsertStatement(scope, rows.codes)),
      entries: undeclaredColumns(searchStructuredEntries, structuredEntriesInsertStatement(scope, [rows.entry])),
      keys: undeclaredColumns(searchStructuredKeys, structuredKeysInsertStatement(scope, [])),
      members: undeclaredColumns(searchStructuredMembers, structuredMembersInsertStatement(scope, rows.members)),
      scopes: undeclaredColumns(searchStructuredScopes, structuredScopeInsertStatement(unit, 'gen-1', profile)),
      typoTerms: undeclaredColumns(searchStructuredTypoTerms, structuredTypoTermsUpsertStatement(scope, [])),
    }).toEqual({ codes: [], entries: [], keys: [], members: [], scopes: [], typoTerms: [] });
  });

  it('inserts entries, members and codes of a page with one array parameter per column', () => {
    const rows = Result.getOrThrow(structuredDocumentRows({ document, ...ids }));
    const entries = render(structuredEntriesInsertStatement(scope, [rows.entry]));
    expect(entries.sql).toBe(
      'insert into "core"."search_structured_entries" (entry_id, tenant_id, scope_id, resource_id, title_sort, title_key, lex_short, lex_full, has_member_text, product_value_ids, product_metrics, typo_term_ids, structured_fingerprint, role_spans) select x.entry_id, $1::uuid, $2::bigint, x.resource_id, x.title_sort, x.title_key, x.lex_short::tsvector, x.lex_full::tsvector, x.has_member_text, x.product_value_ids::integer[], x.product_metrics::numeric[], x.typo_term_ids::integer[], x.structured_fingerprint, x.role_spans::integer[] from unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::boolean[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[]) x(entry_id, resource_id, title_sort, title_key, lex_short, lex_full, has_member_text, product_value_ids, product_metrics, typo_term_ids, structured_fingerprint, role_spans)',
    );
    expect(entries.params).toEqual([
      ...SCOPE_PARAMS,
      `{${entryId}}`,
      '{"product-7"}',
      '{"Triko červené"}',
      '{"triko cervene"}',
      `{"'t:cervene':2A 't:triko':1A 'u:prodlouzene':1C"}`,
      `{"'17|f:4' '17|t:cervene':2A '17|t:o''neil':4B '17|t:triko':1A '17|u:prodlouzene'"}`,
      '{true}',
      '{"{4}"}',
      '{"{NULL}"}',
      '{"{31,30}"}',
      `{"${'a'.repeat(64)}"}`,
      '{"{0,1,2,1,4,4}"}',
    ]);

    const members = render(structuredMembersInsertStatement(scope, rows.members));
    expect(members.sql).toBe(
      'insert into "core"."search_structured_members" (entry_id, ordinal, tenant_id, scope_id, member_key, lexemes, value_ids, num_ids, num_values, metrics, role_spans) select x.entry_id, x.ordinal, $1::uuid, $2::bigint, case when x.member_key_null then null else x.member_key end, case when x.lexemes_null then null else x.lexemes::tsvector end, x.value_ids::integer[], x.num_ids::integer[], x.num_values::numeric[], x.metrics::numeric[], x.role_spans::integer[] from unnest($3::uuid[], $4::integer[], $5::text[], $6::boolean[], $7::text[], $8::boolean[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[]) x(entry_id, ordinal, member_key, member_key_null, lexemes, lexemes_null, value_ids, num_ids, num_values, metrics, role_spans)',
    );
    expect(members.params).toEqual([
      ...SCOPE_PARAMS,
      `{${entryId},${entryId}}`,
      '{0,1}',
      '{"variant-m","variant-xl"}',
      '{false,false}',
      `{"","'t:prodlouzene':1C"}`,
      '{true,false}',
      '{"{4}","{4,6}"}',
      '{"{}","{9}"}',
      '{"{}","{60.5}"}',
      '{"{249.9}","{NULL}"}',
      '{"{}","{3,1,1}"}',
    ]);

    const codes = render(structuredCodesInsertStatement(scope, rows.codes));
    expect(codes.sql).toBe(
      'insert into "core"."search_structured_codes" (entry_id, tenant_id, scope_id, code_kind, code_value, state, member_ordinal, target) select x.entry_id, $1::uuid, $2::bigint, x.code_kind, x.code_value, x.state, x.member_ordinal, x.target from unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::integer[], $8::text[]) x(entry_id, code_kind, code_value, state, member_ordinal, target)',
    );
    expect(codes.params).toEqual([
      ...SCOPE_PARAMS,
      `{${entryId},${entryId}}`,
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
});

describe('retirement', () => {
  it('lists the generations and scopes of the unit outside the kept generations', () => {
    const generations = render(structuredRetirableGenerationsStatement(unit, ['gen-3', 'gen-4']));
    expect(generations.sql).toBe(
      'select distinct i.generation_key collate "C" as generation_key from "core"."search_index_entries" i where i.tenant_id = $1::uuid and i.source_module_key = $2::text and i.source_resource_type = $3::text and i.writer_module_key = $4::text and i.projection_key = $5::text and i.slice_key = $6::text and i.generation_key <> all($7::text[]) order by 1',
    );
    expect(generations.params).toEqual([...UNIT_PARAMS, '{"gen-3","gen-4"}']);
    const scopes = render(structuredRetirableScopesStatement(unit, ['gen-3']));
    expect(scopes.sql).toBe(
      'select s.scope_id::text as scope_id, s.generation_key from "core"."search_structured_scopes" s where s.tenant_id = $1::uuid and s.source_module_key = $2::text and s.source_resource_type = $3::text and s.writer_module_key = $4::text and s.projection_key = $5::text and s.slice_key = $6::text and s.generation_key <> all($7::text[]) order by s.scope_id',
    );
  });

  it('deletes children before parents, each step bounded by ctid and reporting its row count', () => {
    expect(STRUCTURED_RETIRE_TABLES).toEqual(['codes', 'members', 'typo-terms', 'keys', 'entries']);
    const tables = STRUCTURED_RETIRE_TABLES.map((table) =>
      render(structuredRetireTableStatement(table, scope, 10_000)),
    );
    expect(tables.map(({ sql }) => /delete from "core"\."(?<table>\w+)" t/u.exec(sql)?.groups?.['table'])).toEqual([
      'search_structured_codes',
      'search_structured_members',
      'search_structured_typo_terms',
      'search_structured_keys',
      'search_structured_entries',
    ]);
    expect(tables[0]?.sql).toBe(
      'with removed as (delete from "core"."search_structured_codes" t where t.tenant_id = $1::uuid and t.scope_id = $2::bigint and t.ctid = any(array(select v.ctid from "core"."search_structured_codes" v where v.tenant_id = $3::uuid and v.scope_id = $4::bigint limit $5::integer)) returning 1) select count(*)::integer as deleted from removed',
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
    expect(removed.sql).toBe(
      'with removed as (delete from "core"."search_structured_scopes" t where t.tenant_id = $1::uuid and t.scope_id = $2::bigint and not exists (select 1 from "core"."search_index_entries" i where i.tenant_id = t.tenant_id and i.source_module_key = t.source_module_key and i.source_resource_type = t.source_resource_type and i.writer_module_key = t.writer_module_key and i.projection_key = t.projection_key and i.slice_key = t.slice_key and i.generation_key = t.generation_key and i.structured_scope_id = t.scope_id) and not exists (select 1 from "core"."search_structured_codes" c where c.tenant_id = t.tenant_id and c.scope_id = t.scope_id) and not exists (select 1 from "core"."search_structured_members" c where c.tenant_id = t.tenant_id and c.scope_id = t.scope_id) and not exists (select 1 from "core"."search_structured_typo_terms" c where c.tenant_id = t.tenant_id and c.scope_id = t.scope_id) and not exists (select 1 from "core"."search_structured_keys" c where c.tenant_id = t.tenant_id and c.scope_id = t.scope_id) and not exists (select 1 from "core"."search_structured_entries" c where c.tenant_id = t.tenant_id and c.scope_id = t.scope_id) returning 1) select count(*)::integer as deleted from removed',
    );
    expect(removed.params).toEqual(SCOPE_PARAMS);
  });
});
