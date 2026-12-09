import { Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';

import { findBusinessFixture } from './local-business-fixtures.mts';
import { localRootProjectSpecs, projectSpecs } from './seed-projects.mts';

const viewing = 'R101 viewing';

it.effect('a verified owner record satisfies the fixture after an interrupted run', () =>
  Effect.gen(function* verifyReconciliation() {
    const activity = { kind: 'MEETING', party: 'R101' };
    const expected = (row: typeof activity) => row.kind === 'MEETING' && row.party === 'R101';
    expect(yield* findBusinessFixture(viewing, [], expected)).toBeUndefined();
    expect(yield* findBusinessFixture(viewing, [activity], expected)).toEqual(activity);
  }),
);

it.effect('a duplicate or mismatched fixture key fails rather than overwriting owner data', () =>
  Effect.gen(function* rejectConflict() {
    const activity = { kind: 'MEETING', party: 'R101' };
    const expected = (row: typeof activity) => row.kind === 'MEETING' && row.party === 'R101';
    for (const rows of [[activity, activity], [{ ...activity, party: 'R102' }]]) {
      expect(Exit.isFailure(yield* Effect.exit(findBusinessFixture(viewing, rows, expected)))).toBe(true);
    }
  }),
);

it('limits the local Projects scenario to the four original roots without changing the hierarchical seed', () => {
  expect(localRootProjectSpecs.map(({ prefix }) => prefix)).toEqual(['REK', 'KAR', 'SKL', 'ESH']);
  expect(localRootProjectSpecs.every(({ parent }) => parent === undefined)).toBe(true);
  expect(projectSpecs.filter(({ parent }) => parent !== undefined)).toHaveLength(4);
});
