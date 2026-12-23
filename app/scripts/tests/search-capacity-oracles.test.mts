import { describe, expect, it } from 'effect-rstest';

import type { CapacityQuestion } from '../bench/search-foundation/manifest.mts';
import { judgeAnswer } from '../bench/search-foundation/oracles.mts';

describe('search capacity oracles', () => {
  it('rejects withheld facets or an ignored sort even when filtering returns HTTP 200', () => {
    const listing: CapacityQuestion = {
      class: 'storefront.listing',
      cohort: 'ordinary',
      expect: { facets: 'present', state: 'results' },
      id: 'browse',
      request: {
        facets: true,
        filters: { categoryIds: ['00000000-0000-4000-8000-000000000001'] },
        locale: 'cs-CZ',
        sort: 'TITLE_ASC',
      },
    };
    const withoutFacets = { items: [], sort: 'TITLE_ASC', state: 'results' };
    const page = { ...withoutFacets, facets: { items: [], state: 'ready' } };
    expect(judgeAnswer(listing, JSON.stringify(page)).kind).toBe('answered');
    for (const invalid of [
      withoutFacets,
      { ...page, facets: { state: 'unavailable' } },
      { ...page, sort: 'RELEVANCE' },
    ]) {
      expect(judgeAnswer(listing, JSON.stringify(invalid)).kind).toBe('wrong-answer');
    }
  });

  it('fails a staff typeahead answer that returns fewer suggestions than the seeding recorded', () => {
    const question: CapacityQuestion = {
      account: 'sales',
      class: 'staff.suggestions',
      cohort: 'ordinary',
      expect: { returned: { atLeast: 1 } },
      id: 'staff-suggestions-ordinary',
      request: { query: 'nov' },
    };
    const hit = JSON.stringify({
      suggestions: [{ kind: 'resource', ref: { moduleId: 'crm', resourceId: 'customer-1', resourceType: 'customer' } }],
    });

    expect(judgeAnswer(question, JSON.stringify({ suggestions: [] }))).toEqual({
      kind: 'wrong-answer',
      reason: 'returned 0 is below 1',
    });
    expect(judgeAnswer(question, hit)).toEqual({ kind: 'answered' });
  });
});
