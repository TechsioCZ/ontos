import { expect, it } from 'effect-rstest';
import { coverageGaps } from './verify-local-module-coverage.mts';

const work = { key: 'work.tasks', owner: 'work-tasks' };
const workforce = { key: 'demo.workforce', owner: 'workforce' };

it('accepts exact deployed owner keys only when the tenant has active rows', () => {
  expect(coverageGaps([work], [work], new Map([[work.key, 'active']]))).toEqual([]);
});

it('rejects a wrong key under the expected owner even if the correct key is active in the database', () => {
  expect(coverageGaps([work], [{ key: workforce.key, owner: work.owner }], new Map([[work.key, 'active']]))).toEqual([
    'work-tasks: expected work.tasks in composition, found demo.workforce',
  ]);
});

it('reports missing owners and rejects missing and read-only tenant state', () => {
  expect(coverageGaps([work, workforce], [work], new Map([[work.key, 'read_only']]))).toEqual([
    'work-tasks: work.tasks is read_only in sales tenant',
    'workforce: expected demo.workforce in composition, found no owner',
    'workforce: demo.workforce is missing in sales tenant',
  ]);
});
