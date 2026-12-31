import { registerRetrySeconds } from '../../src/services/register-enrichment.service.ts';
import { NodeCrypto } from '@effect/platform-node';
import { AresSubjectService, AresSubjectTimeout } from '../../src/integrations/ares/ares-subject.service.ts';
import { ViesCheckService } from '../../src/integrations/vies/vies-check.service.ts';
import { lookupRegister } from '../../src/worker-host/register-scheduler.ts';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { decideAbraAres, registerInput } from '../../shared/domain/abra-register-enrichment.ts';
import { evidence } from '../support/abra-ares.ts';

const empty = { ico: '27082440', partyType: 'ORGANIZATION', registered: [], dics: [] };
it.effect('fills only absent fields and records differences without replacing ABRA values', () =>
  Effect.gen(function* check() {
    const found = yield* evidence('CZ27082440');
    const address = { countryCode: 'CZ', city: 'Praha', postalCode: '11000', addressLine1: 'Test 2/1' };
    expect(decideAbraAres(empty, found)).toEqual({ fillDic: 'CZ27082440', fillAddress: address, status: 'filled' });
    expect(decideAbraAres({ ...empty, registered: [address], dics: ['CZ27082440'] }, found)?.status).toBe(
      'no_difference',
    );
    expect(
      decideAbraAres({ ...empty, registered: [{ ...address, city: 'Brno' }], dics: ['CZ00000019'] }, found),
    ).toEqual({ fillAddress: undefined, fillDic: undefined, status: 'difference' });
    expect(decideAbraAres({ ...empty, partyType: 'PERSON' }, found)).toBeUndefined();
    expect(decideAbraAres({ ...empty, ico: '00000019' }, found)).toBeUndefined();
  }),
);
it.effect('rejects birth-number DIČ from the source and from ARES before scheduling VIES', () =>
  Effect.gen(function* check() {
    for (const value of ['CZ8001011234', 'CZ800101123']) {
      expect(registerInput('CZ_DIC', value)).toEqual([]);
    }
    const found = yield* evidence('CZ8001011234');
    expect(decideAbraAres(empty, found)?.fillDic).toBeUndefined();
    expect(registerInput('ICO', '27082441')).toEqual([]);
    expect(registerInput('CZ_DIC', 'CZ27082440')).toEqual([{ register: 'VIES', identifier: 'CZ27082440' }]);
  }),
);

it.layer(NodeCrypto.layer)((suite) => {
  suite.effect(
    'the worker sends no personal DIČ, treats timeouts as retryable and recovers with a fresh observation',
    () =>
      Effect.gen(function* lookup() {
        const found = yield* evidence('CZ27082440');
        const requests: string[] = [];
        const run = (register: 'ARES' | 'VIES', identifier: string) =>
          lookupRegister(register, identifier).pipe(
            Effect.provideService(AresSubjectService, {
              subject: ({ ico }) => {
                requests.push(ico);
                if (requests.length === 1) {
                  return Effect.fail(
                    new AresSubjectTimeout({ code: 'ares_subject_timeout', reason: 'fixture timeout' }),
                  );
                }
                return Effect.succeed(found);
              },
            }),
            Effect.provideService(ViesCheckService, {
              check: (dic) => {
                requests.push(dic);
                return Effect.succeed({ status: 'VALID', checkedAt: '2026-12-01T00:00:00.000Z', dic });
              },
            }),
          );
        expect(yield* run('VIES', 'CZ8001011234')).toBeUndefined();
        expect(yield* run('ARES', '27082440')).toEqual({ kind: 'UNAVAILABLE' });
        expect(yield* run('ARES', '27082440')).toMatchObject({ kind: 'ARES' });
        expect(yield* run('VIES', 'CZ27082440')).toMatchObject({ kind: 'VIES', observation: { status: 'VALID' } });
        expect(requests).toEqual(['27082440', '27082440', 'CZ27082440']);
      }),
  );
});

it('keeps an unanswered register check due, at most six hours apart', () => {
  expect([1, 2, 5, 9, 10, 400].map(registerRetrySeconds)).toEqual([60, 120, 960, 15_360, 21_600, 21_600]);
});
