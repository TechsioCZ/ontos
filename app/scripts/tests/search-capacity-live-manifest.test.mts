import { Effect } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';
import { readStaffProof, receiptQuestions, sampleStaffReceipts } from '../bench/search-foundation/live-manifest.mts';
import { decodeCapacityQuestion } from '../bench/search-foundation/manifest.mts';
import { verifyStaffSession } from '../bench/search-foundation/targets.mts';

const owner = { email: 'owner@example.test', key: 'owner', purpose: 'owner' };
const caller = { email: 'sales@example.test', key: 'sales', purpose: 'sales' };
const legalEntityId = '00000000-0000-4000-8000-000000000001';
const record = (resourceId: string, decision: string, typed: string | null) => ({
  ref: { moduleId: 'crm', resourceId, resourceType: 'customer' },
  terms: [{ query: 'verified name', typed }],
  visibility: { [caller.email]: decision, [owner.email]: 'allow' },
});
const allowed = record('one', 'allow', 'ver');
const denied = record('two', 'deny', null);
const read = (input: {
  readonly legalEntityId?: string;
  readonly records: readonly Partial<ReturnType<typeof record>>[];
}) => readStaffProof(JSON.stringify(input), owner.email, [caller.email]);

describe('live fixture receipts', () => {
  it.effect('checks opposite grants within one unit, including unsampled denials, and never invents typed terms', () =>
    Effect.gen(function* checkGrants() {
      const proof = yield* read({ legalEntityId, records: [allowed, denied] });
      const chosen = sampleStaffReceipts(proof, [caller.email], 1599, 1);
      expect(chosen).toEqual(proof.records);
      const questions = receiptQuestions(proof, chosen, owner, [caller]);
      for (const question of questions) {
        yield* decodeCapacityQuestion(question);
      }
      expect(questions).toHaveLength(6);
      expect(questions.map(({ id }) => id).join(',')).not.toContain(caller.key);
      expect(questions[4]).toMatchObject({
        account: 'sales',
        class: 'staff.suggestions',
        expect: { forbiddenRefs: [denied.ref], requiredRefs: [allowed.ref] },
        request: { query: 'ver' },
      });
      expect(questions[5]).toMatchObject({
        account: 'sales',
        class: 'staff.full',
        expect: { forbiddenRefs: [denied.ref], requiredRefs: [] },
      });
      expect(receiptQuestions(proof, [proof.records[0]], owner, [caller]).at(-1)).toMatchObject({
        expect: { forbiddenRefs: [denied.ref] },
      });
    }),
  );
  it.effect('rejects missing company, receipts, actor decisions, conflicting records or unverifiable terms', () =>
    Effect.gen(function* rejectInvalidProof() {
      for (const input of [
        { records: [allowed, denied] },
        { legalEntityId, records: [] },
        { legalEntityId, records: [allowed] },
        {
          legalEntityId,
          records: [{ ...allowed, visibility: { ...allowed.visibility, 'other@example.test': 'deny' } }],
        },
        ...[
          { ...allowed, visibility: { [owner.email]: 'allow' } },
          { ...allowed, terms: [] },
          record('three', 'unknown', null),
          { ...allowed, visibility: { [caller.email]: 'deny', [owner.email]: 'deny' } },
        ].map((item) => ({ legalEntityId, records: [item, denied] })),
        { legalEntityId, records: [allowed, record('one', 'deny', null)] },
      ]) {
        expect(yield* Effect.isFailure(read(input))).toBe(true);
      }
    }),
  );
  it.effect('requires a successful, authenticated session for the exact actor, company and tenant', () =>
    Effect.gen(function* checkSession() {
      const identity = {
        displayName: 'Owner',
        email: owner.email,
        legalEntityId,
        legalName: 'Company',
        principalId: 'principal',
        tenantId: 'tenant',
      };
      const check = (patch: Partial<typeof identity> & { readonly impersonating?: true }, status = 200) =>
        verifyStaffSession(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ identity: { ...identity, ...patch }, state: 'authenticated' }, { status }),
              ),
            ),
          ),
          new URL('https://example.test'),
          owner.email,
          legalEntityId,
          'tenant',
        );
      yield* check({});
      expect(yield* Effect.isFailure(check({}, 403))).toBe(true);
      for (const patch of [
        { email: caller.email },
        { impersonating: true },
        { tenantId: 'another' },
        { legalEntityId: '00000000-0000-4000-8000-000000000002' },
      ] as const) {
        expect(yield* Effect.isFailure(check(patch))).toBe(true);
      }
    }),
  );
});
