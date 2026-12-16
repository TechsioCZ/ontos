import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';

import { structuredFacetUnitKey, structuredValueKey } from '../../src/search/structured/model.ts';
import type { CompiledStructuredQuery, ResolvedOrder, TsQueryNode } from '../../src/search/structured/model.ts';
import type { StructuredSqlPlan, StructuredSqlVisibility } from '../../src/search/structured/sql/candidates.ts';
import { structuredAggSql, structuredDocSql } from '../../src/search/structured/sql/paths.ts';

/*
 * Deterministic SQL path expansion checks: one statement is built and its SQL structure is
 * counted, with no database timing or execution. A staff entry takes its related leaf bits in one
 * set-based pass instead of a lateral scan of the population per referencing row; a text-less
 * browse reads facet summaries once per key kind, skips the full-vector marker probe where no
 * marker facet varies, and aggregates a rankless codeless browse with one filtered count.
 */

const dialect = new PgDialect();
const render = (statement: SQL) => dialect.sqlToQuery(statement);
const tenantId = '10000000-0000-4000-8000-000000000001';
const scope = { scopeId: '43', tenantId };
const category = structuredValueKey('category', 'shirts');
const brand = structuredValueKey('brand', 'brand-1');
const sizes = ['XS', 'S', 'M', 'L', 'XL'].map((size) => structuredValueKey('size', size));
const widthCm = structuredFacetUnitKey('width', 'cm');
const depthCm = structuredFacetUnitKey('depth', 'cm');

const lexeme = (text: string): TsQueryNode => ({ kind: 'lexeme', prefix: false, text });
const TRIKO = lexeme('t:triko');
const relevance: ResolvedOrder = {
  adjustments: [],
  classWeights: { A: 1000, B: 400, C: 100, D: 10 },
  kind: 'relevance',
  priorities: ['exact_title', 'historical_code', 'direct', 'morphology', 'synonym', 'typo'],
};

const planOf = (compiled: CompiledStructuredQuery, overrides: Partial<StructuredSqlPlan> = {}): StructuredSqlPlan => ({
  compiled,
  exactTitle: true,
  numberKeyIds: new Map([
    [widthCm, 9],
    [depthCm, 12],
  ]),
  prefilter: compiled.prefilter,
  scope,
  termKeyIds: new Map([[category, 2], [brand, 20], ...sizes.map((valueKey, index) => [valueKey, 10 + index] as const)]),
  window: { include: { matchedMembers: 0, total: true }, pageSize: 24 },
  ...overrides,
});

const withoutText = (prefilter?: TsQueryNode): CompiledStructuredQuery => ({
  counts: [],
  edges: [],
  filters: [],
  fingerprint: 'f'.repeat(64),
  leaves: [],
  order: { direction: 'asc', kind: 'name' },
  prefilter,
  queryKey: null,
  scoreQueries: [],
  tierFormulas: [],
});
const browse = withoutText();

const listing: CompiledStructuredQuery = {
  ...browse,
  counts: [
    { facet: 'category', filterIndex: 0, kind: 'terms', limit: 50 },
    { facet: 'brand', filterIndex: null, kind: 'terms', limit: 50 },
    { facet: 'size', filterIndex: null, kind: 'terms', limit: 50 },
  ],
  filters: [{ facet: 'category', kind: 'terms', valueKeys: [category] }],
};

const metricBrowse: CompiledStructuredQuery = {
  ...browse,
  filters: [
    {
      kind: 'metric-range',
      max: { inclusive: true, value: '500' },
      members: 'matching',
      metric: 'price',
      metricIndex: 0,
    },
  ],
};

const numberBrowse: CompiledStructuredQuery = {
  ...browse,
  filters: [
    { facet: 'width', facetUnit: widthCm, kind: 'range', max: { inclusive: true, value: '120' }, unit: 'cm' },
    { facet: 'depth', facetUnit: depthCm, kind: 'range', min: { inclusive: true, value: '10' }, unit: 'cm' },
  ],
};

const staffVisibility: StructuredSqlVisibility = {
  units: [
    {
      hiddenTitle: true,
      hiddenWeightClasses: ['C'],
      legalEntityIds: ['40000000-0000-4000-8000-000000000004'],
      predicate: { groups: [] },
      registrationFingerprint: 'e'.repeat(64),
      tenantWide: true,
      unit: { moduleId: 'test.catalog', resourceType: 'test.catalog.product', writerModuleKey: 'test.discovery' },
      unitKey: 'unit-1',
    },
  ],
};

const staffText: CompiledStructuredQuery = {
  codes: { compatibility: 'strict', prefixes: [], probes: ['TR-001'] },
  counts: [],
  edges: [],
  filters: [],
  fingerprint: 'f'.repeat(64),
  leaves: [TRIKO],
  order: relevance,
  prefilter: TRIKO,
  queryKey: 'triko',
  scoreQueries: [[[TRIKO, TRIKO, TRIKO]]],
  tierFormulas: [{ formula: { index: 0, kind: 'leaf' }, mechanism: 'direct' }],
};

describe('paths amplification', () => {
  it('joins related staff leaf bits set-wise instead of scanning the population per row', () => {
    const doc = render(structuredDocSql(planOf(staffText, { visibility: staffVisibility }), sql`true`)).sql;
    expect(doc).toContain('with base as (');
    expect(doc).toContain('related_targets as (');
    expect(doc).toContain('related_keys as (');
    expect(doc).toContain('from base b left join related z on z.entry_id = b.entry_id');
    expect(doc).toContain('union all select t.unit_key || chr(31) || a.alias_key as ref,');
    expect(doc).not.toContain('from base b cross join lateral (select bool_or');
    expect(doc).not.toContain('= any(b.related_refs) or exists');
    expect(doc.match(/exists \(select 1 from "core"\."search_structured_staff_aliases"/gu)).toBeNull();
  });

  it('reads all named facet summaries once per entry and gates the marker probe on a varying facet', () => {
    const doc = render(structuredDocSql(planOf(listing), sql`true`)).sql;
    expect(doc.match(/search_structured_value_summaries/gu)).toHaveLength(1);
    expect(doc).toContain('from "core"."search_structured_value_summaries" y where y.entry_id = e.entry_id');
    expect(doc).toContain('y.summary_key = any(');
    expect((doc.match(/max\(case when y\.summary_key = \$\d+::text/gu) ?? []).length).toBe(3);
    expect(doc).toContain('where (x.qt0 = 1)');
    expect(doc).not.toContain('coalesce((select case when y.state');

    const agg = render(structuredAggSql(planOf(listing)));
    expect(agg.sql).toBe(
      'select p.entry_id, count(*) filter (where p.live and p.fails = 0) as matched_count, null::integer as text_tier, false as current_code, false as historical_code from paths p group by p.entry_id',
    );
  });

  it('combines numeric summary lookups and reads a metric summary once for state and value', () => {
    const numbers = render(structuredDocSql(planOf(numberBrowse), sql`true`)).sql;
    expect(numbers.match(/search_structured_value_summaries/gu)).toHaveLength(1);
    expect((numbers.match(/max\(case when y\.summary_key = \$\d+::text/gu) ?? []).length).toBe(2);
    expect(numbers).toContain('y.summary_key = any(');

    const metric = render(structuredDocSql(planOf(metricBrowse), sql`true`)).sql;
    expect(metric.match(/search_structured_value_summaries/gu)).toHaveLength(1);
    expect(metric).toContain(
      'left join lateral (select ms.state, ms.metric_value from "core"."search_structured_value_summaries" ms where ms.entry_id = e.entry_id',
    );
    expect(metric).not.toContain('from "core"."search_structured_value_summaries" y where y.entry_id = e.entry_id');
  });
});
