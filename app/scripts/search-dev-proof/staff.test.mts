import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import type { JsonBody } from './http.mts';
import { judgeStaffAnswer, staffQuestion } from './staff.mts';

const absent = 'not-visible';
const tenant = 'aee63a1e-df8b-41fd-97cf-f4b65d352329';
const target = { resourceId: '44f69504-8550-49e3-9eb3-80673e208cf0', resourceType: 'commerce.market-catalog.market' };
const hit = { kind: 'resource', ref: { ...target, moduleId: 'commerce.market-catalog', tenantId: tenant } };
const answer = (body: JsonBody) => ({ body: JSON.stringify(body), elapsedMs: 1, status: 200 });

it.effect('routes identical text by explicit search mode and sends purpose only for typeahead', () =>
  Effect.sync(() => {
    const compositionRevision = 'a'.repeat(64);
    const query = 'market';
    expect(staffQuestion('suggestions', compositionRevision, query)).toEqual({
      body: { compositionRevision, purpose: 'suggestions', query },
      path: '/shell/search-suggestions',
    });
    expect(staffQuestion('full', compositionRevision, query)).toEqual({
      body: { compositionRevision, query },
      path: '/shell/search',
    });
  }),
);

it.effect('rejects a discovery page as typeahead even when expecting no visible records', () =>
  Effect.sync(() => {
    const page = answer({ partial: false, reports: [], results: [] });
    expect(judgeStaffAnswer('suggestions', page, target, absent, false, tenant).passes).toBe(false);
    expect(judgeStaffAnswer('full', page, target, absent, false, tenant).passes).toBe(true);
    const empty = answer({ suggestions: [] });
    expect(judgeStaffAnswer('full', empty, target, absent, false, tenant).passes).toBe(false);
    expect(judgeStaffAnswer('suggestions', empty, target, absent, false, tenant).passes).toBe(true);
  }),
);

it.effect('detects a leaked reference without a title and rejects lookalikes and malformed suggestions', () =>
  Effect.sync(() => {
    const suggestions = answer({ suggestions: [hit] });
    expect(judgeStaffAnswer('suggestions', suggestions, target, 'visible', false, tenant).passes).toBe(true);
    expect(judgeStaffAnswer('suggestions', suggestions, target, absent, false, tenant).passes).toBe(false);
    const other = { ...target, resourceType: 'commerce.market-catalog.market-definition-revision' };
    expect(judgeStaffAnswer('suggestions', suggestions, other, 'visible', false, tenant).passes).toBe(false);
    const mixed = answer({ results: [hit], suggestions: [] });
    expect(judgeStaffAnswer('suggestions', mixed, target, absent, false, tenant).passes).toBe(false);
    expect(judgeStaffAnswer('suggestions', { ...suggestions, status: 403 }, target, absent, false, tenant).passes).toBe(
      false,
    );
    const malformed = answer({ suggestions: [target] });
    expect(judgeStaffAnswer('suggestions', malformed, target, absent, false, tenant).passes).toBe(false);
  }),
);

it.effect('rejects foreign hits alongside authorized rows and nonzero foreign-tenant marker counts', () =>
  Effect.sync(() => {
    const other = { ...hit, ref: { ...hit.ref, tenantId: '28806f8b-51b4-4d7b-b762-b98a58eea9b5' } };
    const mixed = answer({ suggestions: [hit, other] });
    expect(judgeStaffAnswer('suggestions', mixed, target, 'visible', false, tenant).passes).toBe(false);
    const total = answer({ partial: false, reports: [], results: [], total: 1 });
    expect(judgeStaffAnswer('full', total, target, absent, true, tenant).passes).toBe(false);
    const unexpected = answer({
      suggestions: [{ ...hit, ref: { ...hit.ref, resourceId: 'f0b04014-1c92-4193-9c86-1dd85a7b3b06' } }],
    });
    expect(judgeStaffAnswer('suggestions', unexpected, target, absent, true, tenant).passes).toBe(false);
  }),
);
