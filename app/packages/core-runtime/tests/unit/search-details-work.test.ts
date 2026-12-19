import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';

import type { CompiledStructuredQuery, TsQueryNode } from '../../src/search/structured/model.ts';
import type { StructuredSqlPlan, StructuredSqlVisibility } from '../../src/search/structured/sql/candidates.ts';
import { structuredPageDetailsStatement, structuredPageStatement } from '../../src/search/structured/sql/order.ts';

const dialect = new PgDialect();
const tenantId = '10000000-0000-4000-8000-000000000001';
const entryId = '20000000-0000-4000-8000-000000000002';
const scope = { scopeId: '43', tenantId };
const window = { include: { matchedMembers: 3, total: false }, pageSize: 24 };
const render = (statement: SQL) => dialect.sqlToQuery(statement);
const count = (text: string, pattern: RegExp): number => [...text.matchAll(pattern)].length;

const lexeme = (text: string): TsQueryNode => ({ kind: 'lexeme', prefix: false, text });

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
const lexical: CompiledStructuredQuery = {
  ...withoutText(lexeme('t:triko')),
  leaves: [lexeme('t:triko')],
  queryKey: 'triko',
  tierFormulas: [{ formula: { index: 0, kind: 'leaf' }, mechanism: 'direct' }],
};

type CompiledCodes = NonNullable<CompiledStructuredQuery['codes']>;
const withCodes = (codes: CompiledCodes): CompiledStructuredQuery => ({ ...browse, codes });

const planOf = (compiled: CompiledStructuredQuery, overrides: Partial<StructuredSqlPlan> = {}): StructuredSqlPlan => ({
  compiled,
  exactTitle: true,
  numberKeyIds: new Map(),
  prefilter: compiled.prefilter,
  scope,
  termKeyIds: new Map(),
  window,
  ...overrides,
});

const strictPrefix: CompiledCodes = {
  compatibility: 'strict',
  prefixes: [{ from: 'tr-0', to: 'tr-1' }],
  probes: ['TR-0'],
};
const broadPrefix: CompiledCodes = {
  compatibility: 'broad',
  prefixes: [{ from: 'tr-0', to: 'tr-1' }],
  probes: ['TR-0'],
};
const exactOnly: CompiledCodes = { compatibility: 'strict', prefixes: [], probes: ['TR-0'] };
const exactHitCheck = /exists \(select 1 from code c where c\.entry_id = d\.entry_id and \(c\.cur or c\.hist\)/gu;
const leastPrefixLookup =
  /select pk\.code_ordinal from "core"\."search_structured_codes" pk where pk\.entry_id = d\.entry_id/gu;
const matchedCodeOrdinal = /p\.ordinal = (?:c\.member_ordinal|pk\.member_ordinal|k\.member_ordinal)/gu;
const valueDecision =
  /case when d\.exact_hit_code then k\.code_value = any\(\$\d+::text\[\]\) else k\.code_ordinal = d\.least_prefix_code end/gu;

describe('search details work', () => {
  it('reads every page entry once, taking its text vector and spans from the doc row', () => {
    for (const compiled of [lexical, { ...lexical, codes: strictPrefix }]) {
      const details = render(structuredPageDetailsStatement(planOf(compiled), [entryId]));
      // One read of the page entries: `doc` already carries `lex_full`, `segmented` and `role_spans`.
      expect(count(details.sql, /"core"\."search_structured_entries"/gu)).toBe(1);
      expect(details.sql).toContain('x.lex_full, x.segmented, x.role_spans');
      expect(details.sql).not.toContain('select e.lex_full, e.segmented, e.role_spans');
      expect(details.sql).toContain('to_jsonb(d.role_spans)');
      // A page statement still carries none of the entry text.
      const page = render(structuredPageStatement(planOf(compiled)));
      expect(page.sql).not.toContain('lex_full, x.segmented');
    }
  });

  it('restricts unrestricted public code probes to the actual detail page', () => {
    for (const codes of [exactOnly, strictPrefix, broadPrefix]) {
      const details = render(structuredPageDetailsStatement(planOf(withCodes(codes)), [entryId]));
      expect(details.sql).toContain('k.entry_id = any(');
      expect(details.params.filter((value) => value === `{"${entryId}"}`)).toHaveLength(2);
    }
  });

  it('computes exact-hit and least-prefix code decisions once per page entry', () => {
    const strict = render(structuredPageDetailsStatement(planOf(withCodes(strictPrefix)), [entryId]));
    expect(strict.sql).toContain('page_entry as materialized (select d.*, code_hit.exact_hit_code as exact_hit_code,');
    expect(strict.sql).toContain('as exact_hit_code offset 0) code_hit');
    expect(strict.sql).toContain(
      'case when code_hit.exact_hit_code or not d.ap then null::integer else (select pk.code_ordinal',
    );
    expect(strict.sql).not.toContain('case when code_hit.exact_hit_code then null::integer else');
    expect(strict.sql).toContain("'codePrefix', not d.exact_hit_code");
    expect(strict.sql).toContain('from page_entry d');
    expect(count(strict.sql, exactHitCheck)).toBe(1);
    expect(count(strict.sql, leastPrefixLookup)).toBe(1);
    expect(count(strict.sql, matchedCodeOrdinal)).toBe(4);
    expect(count(strict.sql, valueDecision)).toBe(2);
    expect(strict.sql).toContain(
      'order by k.code_kind collate "C", k.code_value collate "C", k.state collate "C", k.target collate "C"',
    );
    expect(strict.sql).toContain('order by o.occurrence_ordinal');

    const broad = render(structuredPageDetailsStatement(planOf(withCodes(broadPrefix)), [entryId]));
    expect(count(broad.sql, exactHitCheck)).toBe(1);
    expect(count(broad.sql, leastPrefixLookup)).toBe(1);
    expect(count(broad.sql, matchedCodeOrdinal)).toBe(0);

    const exact = render(structuredPageDetailsStatement(planOf(withCodes(exactOnly)), [entryId]));
    expect(exact.sql).not.toContain('page_entry');
    expect(exact.sql).not.toContain('exact_hit_code');
    expect(exact.sql).not.toContain('least_prefix_code');
    expect(exact.sql).toContain('from doc d');
    expect(count(exact.sql, matchedCodeOrdinal)).toBe(2);
  });

  it('keeps the staff mask, matched members and masked vectors on the same page entry row', () => {
    const visibility: StructuredSqlVisibility = {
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
    const details = render(
      structuredPageDetailsStatement(planOf({ ...lexical, codes: strictPrefix }, { visibility }), [entryId]),
    );
    expect(details.sql).toContain('k.entry_id = any(');
    expect(details.params.filter((value) => value === `{"${entryId}"}`)).toHaveLength(2);
    expect(details.sql).toContain('page_entry as materialized (select d.*,');
    expect(details.sql).toContain('then 20 else 0 end');
    expect(details.sql).toContain('d.hidden & 15 = 0 then d.lex_full else ts_filter(d.lex_full, array_remove(');
    expect(details.sql).toContain('d.hidden & 15 = 0 then m.lexemes else ts_filter(m.lexemes, array_remove(');
    expect(details.sql).toContain('d.hidden & 15 = 0 then s.lexemes else ts_filter(s.lexemes, array_remove(');
    expect(details.sql).toContain(
      "array_remove(array[case when d.hidden & 1 = 0 then 'a' end, case when d.hidden & 2 = 0 then 'b' end, case when d.hidden & 4 = 0 then 'c' end, case when d.hidden & 8 = 0 then 'd' end], null)::\"char\"[]",
    );
    expect(details.params).toContain('{"t:triko"}');
    expect(details.sql).toContain(
      "'matchedMembers', (select coalesce(jsonb_agg(x.member_key order by x.ordinal), '[]'::jsonb) from (select p.member_key, p.ordinal from paths p where p.entry_id = d.entry_id and p.live and p.fails = 0 and p.member_key is not null order by p.ordinal limit ",
    );
  });
});
