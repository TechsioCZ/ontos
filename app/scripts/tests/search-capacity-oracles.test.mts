import { describe, expect, it } from 'effect-rstest';

import type { CapacityQuestion } from '../bench/search-foundation/manifest.mts';
import { judgeAnswer } from '../bench/search-foundation/oracles.mts';

describe('search capacity oracles', () => {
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
