import { describe, expect, it } from 'effect-rstest';

import { takeAnsweredWithinBudget, takeWithinBudget } from '../../src/domain/answer-budget.ts';

type Part = readonly [string, number];
const entry = (name: string, ...parts: readonly Part[]) => ({ name, parts });
const taken = (budget: number, ...entries: readonly ReturnType<typeof entry>[]) =>
  takeWithinBudget(entries, ({ parts }) => parts, budget).map(({ name }) => name);

describe('how many entries one published answer holds', () => {
  it('stops before the entry that would exceed the budget, and never skips one', () => {
    expect(taken(10, entry('a', ['1', 6]), entry('b', ['2', 4]), entry('c', ['3', 1]))).toEqual(['a', 'b']);
    expect(taken(10, entry('a', ['1', 6]), entry('b', ['2', 5]), entry('c', ['3', 1]))).toEqual(['a']);
  });

  it('counts a block shared by several entries once', () => {
    const shared: Part = ['block', 8];
    expect(taken(10, entry('a', ['1', 1], shared), entry('b', ['2', 1], shared, shared))).toEqual(['a', 'b']);
  });

  it('always holds the first entry, so a traversal moves on', () => {
    expect(taken(10, entry('a', ['1', 600]), entry('b', ['2', 1]))).toEqual(['a']);
    expect(taken(10)).toEqual([]);
  });

  it('charges every entry what it answers, also what another entry already answered', () => {
    // Each entry is `"xxxx"`, six bytes of JSON; two bytes stand for one character beyond ASCII.
    expect(takeAnsweredWithinBudget(['xxxx', 'xxxx', 'xxxx'], 12)).toEqual(['xxxx', 'xxxx']);
    expect(takeAnsweredWithinBudget(['éé', 'éé'], 11)).toEqual(['éé']);
    expect(takeAnsweredWithinBudget(['too long to fit', 'x'], 4)).toEqual(['too long to fit']);
  });
});
