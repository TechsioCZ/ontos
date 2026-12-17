import { readFileSync } from 'node:fs';
import { expect, it } from 'effect-rstest';

import { generatedProviderClientHasHeaders } from '../generated-module-api-boundary.mts';

const source = readFileSync(
  new URL('../../verticals/party-registry/shared/apis/counterparties-search.ts', import.meta.url),
  'utf-8',
);
const header = 'headers: SearchTransportHeadersSchema,';
const hasHeaders = (contract: string) =>
  generatedProviderClientHasHeaders(contract, 'CounterpartiesSearchApi', 'party.registry', 'counterparties', 'search');

it('derives the request envelope from the real published endpoint codec', () => {
  expect(hasHeaders(source)).toBe(true);
  const headerFree = source.replace(header, '');
  expect(headerFree).not.toBe(source);
  expect(hasHeaders(headerFree)).toBe(false);
  expect(hasHeaders(`${headerFree}\nconst decoy = { headers: SearchTransportHeadersSchema };`)).toBe(false);
});

it('refuses duplicate or spread request codecs and disconnected endpoint declarations', () => {
  for (const invalid of [
    source.replace(header, `${header}\n${header}`),
    source.replace(header, '...foreignOptions,'),
    source.replace('/party.registry/search/counterparties', '/party.registry/search/foreign'),
    source.replace('CounterpartiesSearchApi =', 'UnusedSearchApi ='),
  ]) {
    expect(invalid).not.toBe(source);
    expect(hasHeaders(invalid)).toBeUndefined();
  }
});
