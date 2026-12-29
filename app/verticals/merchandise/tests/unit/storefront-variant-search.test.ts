import { Option } from 'effect';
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
const search = (query: string) => attributeStorefrontSearch(product, [first, second], query);

it('matches technical notation and product terms on a single leaf', () => {
  for (const size of ['M8x30', 'M8 x 30', 'M8×30', 'M8 × 30']) {
    for (const standard of ['DIN7997', 'DIN 7997']) {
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
