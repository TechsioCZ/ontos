import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { decodeStaffProof, operatorOpens } from '../bench/search-foundation/live-manifest.mts';
import { decodeCapacityQuestion } from '../bench/search-foundation/manifest.mts';

const query = 'verified receipt';
const proof = decodeStaffProof({
  legalEntityId: 'c8a287b1-ef24-49e3-ab61-74218b51c313',
  records: [
    {
      ref: {
        moduleId: 'property.leasing',
        resourceId: 'acd54218-5c45-4df7-8fd1-1b19625b5120',
        resourceType: 'property.leasing.occupancy',
      },
      terms: [{ query, typed: null }],
      visibility: { 'owner@example.test': 'allow' },
    },
  ],
});
const page = { partial: false, reports: [], results: [] };
const view = { kind: 'resource', opens: { kind: 'record-view' } } as const;

it.effect('opens the exact receipt record view on a later page without requiring a title', () =>
  Effect.gen(function* valid() {
    const verified = yield* proof;
    const [{ ref }] = verified.records;
    const { opened, unmeasured } = yield* operatorOpens(verified, 42, 'owner', (term, cursor) => {
      expect(term).toBe(query);
      return Effect.succeed(
        cursor === undefined ? { ...page, next: 'more' } : { ...page, results: [{ ...view, ref }] },
      );
    });
    expect(unmeasured).toEqual([]);
    expect(opened).toHaveLength(1);
    for (const candidate of opened) {
      yield* decodeCapacityQuestion(candidate);
      expect(candidate).toMatchObject({ account: 'owner', operation: { kind: 'open-hit', ref } });
    }
  }),
);

it.effect('a different record view, page destination or absent hit leaves opens unmeasured', () =>
  Effect.gen(function* missing() {
    const verified = yield* proof;
    const [{ ref }] = verified.records;
    const other = { ...ref, resourceType: 'property.leasing.unit' };
    for (const results of [
      [],
      [{ ...view, ref: other }],
      [{ ...view, opens: { kind: 'page', path: '/project' }, ref }],
    ] as const) {
      const result = yield* operatorOpens(verified, 42, 'owner', () => Effect.succeed({ ...page, results }));
      expect(result.opened).toEqual([]);
      expect(result.unmeasured).toMatchObject([{ gate: 'operator.open-hit' }]);
    }
  }),
);

it.effect('even an exact match cannot excuse partial or truncated discovery', () =>
  Effect.gen(function* incomplete() {
    const verified = yield* proof;
    const results = [{ ...view, ref: verified.records[0].ref }];
    for (const answer of [
      { ...page, partial: true, results },
      { ...page, next: 'more', results },
    ]) {
      const error = yield* Effect.flip(operatorOpens(verified, 42, 'owner', () => Effect.succeed(answer)));
      expect(error.reason).toContain('operator discovery');
    }
  }),
);
