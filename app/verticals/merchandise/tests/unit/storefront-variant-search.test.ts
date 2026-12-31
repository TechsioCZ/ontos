import { readSearchQuery, TECHNICAL_TEXT_STEPS } from '@app/merchandise-storefront-contracts/search-text';
import { Option } from 'effect';
import { readFileSync } from 'node:fs';
import { expect, it } from 'effect-rstest';
import { attributeStorefrontSearch } from '../../src/services/storefront-catalog.ts';

const product = { description: 'Vrut\n\nZápustná hlava', name: 'DIN 7997', sku: 'VR' };
const first = {
  attributes: 'A2',
  description: 'Pozinkovaný',
  id: '1',
  name: 'M8 × 30',
  parameters: [{ label: 'EAN', unit: '', value: '0123456789012' }],
  sku: Option.some('DIN7997'),
};
const second = { ...first, attributes: 'A4', id: '2', name: 'M6x50', parameters: [], sku: Option.some('VR-2') };
const search = (query: string) => attributeStorefrontSearch(product, [first, second], readSearchQuery(query));

it('matches technical notation and product terms on a single leaf', () => {
  for (const size of ['M8x30', 'M8 x 30', 'M8×30', 'M8 × 30']) {
    for (const standard of ['DIN7997', 'DIN 7997', 'din-7997', 'DIN–7997']) {
      expect(search(`${standard} ${size}`).attributed).toEqual([first]);
    }
  }
  expect(search('M8x30 A4')).toEqual({ attributed: [], productMatches: false });
});

it('reserves exact SKU priority for the literal code', () => {
  expect(search('din7997').attributed).toEqual([first]);
  expect(search('DIN 7997').attributed).toEqual([]);
});

it('includes full descriptions and EAN parameters without dropping leading zeros', () => {
  expect(search('zapustna').productMatches).toBe(true);
  expect(search('pozinkovany 0123456789012').attributed).toEqual([first]);
});

it('folds the stored texts in PostgreSQL by the very steps that fold a query', () => {
  const migration = readFileSync(
    new URL('../../drizzle/20261231031000_storefront-search-standards/migration.sql', import.meta.url),
    'utf-8',
  );
  const stored = Array.from(
    migration.matchAll(/^ {4}'(?<from>.+)', '(?<to>.+)', 'g'\)/gmu),
    ({ groups }) => [groups?.['from'], groups?.['to']] as const,
  );
  expect(stored).toEqual(
    TECHNICAL_TEXT_STEPS.map(({ from, to }) => [
      // The `\s` of PostgreSQL knows no no-break space.
      from.source
        .replaceAll('(?<kept>', '(')
        .replaceAll(String.raw`[\s`, String.raw`[\s\u00A0`)
        .replaceAll(String.raw`\s*`, String.raw`[\s\u00A0]*`),
      to.replaceAll('$<kept>', String.raw`\1`),
    ]),
  );
});
