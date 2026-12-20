import { CapacityTargetError } from '../bench/search-foundation/targets.mts';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { decodeStaffProof, staffOracle } from '../bench/search-foundation/live-manifest.mts';
import { decodeCapacityQuestion } from '../bench/search-foundation/manifest.mts';
import { judgeAnswer } from '../bench/search-foundation/oracles.mts';

const ref = {
  moduleId: 'property.leasing',
  resourceId: 'acd54218-5c45-4df7-8fd1-1b19625b5120',
  resourceType: 'property.leasing.occupancy',
};
const legalEntityId = 'c8a287b1-ef24-49e3-ab61-74218b51c313';
const terms = [
  { query: 'jednfhljakbnga', typed: 'jednfhljakbn' },
  { query: 'acd54218', typed: 'acd542' },
];
const visibility = { 'finance@example.test': 'deny', 'owner@example.test': 'allow', 'sales@example.test': 'allow' };
const fullClass = 'staff.full';
const records = [{ ref, terms, visibility }];
const fixture = Effect.gen(function* fixture() {
  const proof = yield* decodeStaffProof({ legalEntityId, records });
  const accounts = ['owner', 'sales', 'finance'].map((key) => ({
    email: `${key}@example.test`,
    key,
    legalEntityId: proof.legalEntityId,
    purpose: key,
  }));
  return { accounts, proof };
});

it.effect(
  'an occupancy outside prefix discovery is required for sales and forbidden for finance by Unit name and ID',
  () =>
    Effect.gen(function* pairedVisibility() {
      const { accounts, proof } = yield* fixture;
      const { questions } = yield* staffOracle(proof, accounts, 1599, 1);
      expect(questions.length).toBe(12);
      for (const candidate of questions) {
        const question = yield* decodeCapacityQuestion(candidate);
        if (question.class !== fullClass && question.class !== 'staff.suggestions') {
          expect(question.class).toBe(fullClass);
          continue;
        }
        const full = question.class === fullClass;
        expect(terms.some(({ query, typed }) => question.request.query === (full ? query : typed))).toBe(true);
        const answer = (resourceId: string) => {
          const results = [{ kind: 'resource', ref: { ...ref, resourceId }, title: 'Unindexed display label' }];
          return judgeAnswer(
            question,
            JSON.stringify(full ? { partial: false, reports: [], results } : { suggestions: results }),
          ).kind;
        };
        const denied = question.account === 'finance';
        expect(answer(ref.resourceId)).toBe(denied ? 'wrong-answer' : 'answered');
        expect(answer('cb28750e-ba4e-4e31-b199-d0691475ad23')).toBe(denied ? 'answered' : 'wrong-answer');
      }
    }),
);

it.effect('unknown decisions and a different company stop generation rather than guessing visibility', () =>
  Effect.gen(function* incompleteProof() {
    const { accounts, proof } = yield* fixture;
    const other = yield* decodeStaffProof({ legalEntityId: ref.resourceId, records });
    expect(yield* Effect.flip(staffOracle(other, accounts, 1599, 1))).toBeInstanceOf(CapacityTargetError);
    const unknown = accounts.map((account) => ({
      ...account,
      email: account.key === 'sales' ? 'unknown@example.test' : account.email,
    }));
    expect(yield* Effect.flip(staffOracle(proof, unknown, 1599, 1))).toBeInstanceOf(CapacityTargetError);
  }),
);

it.effect(
  'a one-record sample retains opposite grants within one unit and never fabricates typeahead for exact-only terms',
  () =>
    Effect.gen(function* scopedSampling() {
      const { accounts } = yield* fixture;
      const second = { ...ref, resourceId: 'cb28750e-ba4e-4e31-b199-d0691475ad23' };
      const scoped = yield* decodeStaffProof({
        legalEntityId,
        records: [
          ...records,
          {
            ref: second,
            terms: [{ query: second.resourceId, typed: null }],
            visibility: { ...visibility, 'sales@example.test': 'deny' },
          },
        ],
      });
      const { questions } = yield* staffOracle(scoped, accounts, 1599, 1);
      const exact = questions.filter(
        (question) =>
          (question.class === fullClass || question.class === 'staff.suggestions') &&
          question.request.query === second.resourceId,
      );
      expect(questions.length).toBe(15);
      expect(exact.length).toBe(3);
      expect(
        exact.some(
          (question) =>
            question.class === fullClass &&
            question.account === 'sales' &&
            question.expect.forbiddenRefs?.[0]?.resourceId === second.resourceId,
        ),
      ).toBe(true);
    }),
);
