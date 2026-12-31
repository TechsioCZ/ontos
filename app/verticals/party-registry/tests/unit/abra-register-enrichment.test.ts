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
