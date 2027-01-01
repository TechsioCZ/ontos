import {
  foldSearchText,
  holdsWords,
  readSearchQuery,
  TECHNICAL_TEXT_STEPS,
  technicalSearchText,
} from '@app/merchandise-storefront-contracts/search-text';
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

interface LeafFields {
  readonly attributes: string;
  readonly description: string;
  readonly id: string;
  readonly localized?: { readonly en?: { readonly name: string }; readonly sk?: { readonly name: string } };
  readonly name: string;
  readonly parameters: readonly { readonly label: string; readonly unit: string; readonly value: string }[];
  readonly sku: Option.Option<string>;
}
const bare = { attributes: '', description: '', parameters: [], sku: Option.none<string>() };
const leaves: readonly LeafFields[] = [
  {
    ...bare,
    attributes: ' žlutý zinek',
    description: 'Příruba ČSN 02 1101',
    id: 'czech',
    name: 'M8 × 30',
    sku: Option.some('Ž-1'),
  },
  { ...bare, id: 'lent', name: 'M8 × 40', parameters: [{ label: 'Závit', unit: '', value: 'DIN-' }] },
  { ...bare, id: 'narrow', name: 'M8\u202F×\u202F30', sku: Option.some('N-1') },
  // Neighbouring fields that would read as a dimension or a standard if nothing kept them apart.
  {
    ...bare,
    attributes: '1101',
    description: 'ČSN 02 ',
    id: 'split',
    name: 'M5 x',
    parameters: [
      { label: '10 DIN', unit: 'din', value: 'EN' },
      { label: '77 ΟΔΟΣ', unit: 'DIN ', value: '' },
    ],
    sku: Option.some('10 x'),
  },
  {
    ...bare,
    id: 'translated',
    localized: { en: { name: 'Yellow bolt' }, sk: { name: 'Žltá skrutka DIN\u00A0933' } },
    name: 'Šroub Ø 8',
    sku: Option.some('T-1'),
  },
];
const skuOf = ({ id, sku }: LeafFields) => Option.getOrElse(sku, () => `VR-${id}`);
/** The leaves a query names when every field is folded on its own. */
const namedByFields = (query: string, parentFields = product, rows = leaves) => {
  const { literal, words } = readSearchQuery(query);
  const parent = Object.values(parentFields).map(technicalSearchText).join(' ');
  const remaining = words.filter((word) => !parent.includes(word));
  const exact = rows.filter((leaf) => foldSearchText(skuOf(leaf)) === literal);
  const partial = rows.filter((leaf) => {
    const { attributes, description, localized, name, parameters } = leaf;
    const fields = [name, localized?.en?.name ?? '', localized?.sk?.name ?? '', skuOf(leaf), description, attributes];
    const texts = [...fields, ...parameters.map(({ label, unit, value }) => `${label} ${value} ${unit}`)];
    return remaining.length > 0 && holdsWords(texts.map(technicalSearchText).join(' '), remaining);
  });
  return (exact.length > 0 ? exact : partial).map(({ id }) => id);
};

it('names the very leaves their fields name one by one', () => {
  for (const [query, ids] of [
    ['ŽLUTÝ', ['czech']],
    ['csn-02-1101', ['czech']],
    ['ž-1', ['czech']],
    // Both spellings count: one of them alone would lend the product its own price.
    ['M8x30', ['czech', 'narrow']],
    ['M8\u202F×\u202F30 žlutý', ['czech']],
    ['yellow', ['translated']],
    ['žltá skrutka', ['translated']],
    ['DIN 933 šroub', ['translated']],
    ['ø', ['translated']],
    ['οδος', ['split']],
    ['vr-lent', ['lent']],
    ['VR-lent závit', ['lent']],
    ['M5x10', []],
    ['10x1101', []],
    ['din77', []],
    ['zinek\uD800m8', []],
    ['vrut', []],
  ] as const) {
    const { attributed } = attributeStorefrontSearch(product, leaves, readSearchQuery(query));
    expect([query, attributed.map(({ id }) => id)]).toEqual([query, ids]);
    expect([query, namedByFields(query)]).toEqual([query, ids]);
  }
});

it('keeps every character of the fields it folds together', () => {
  // The first and the last character that begin with the half the fields are kept apart by, and their neighbours.
  for (const char of ['\u{10000}', '\u{103FF}', '\u{10400}', '\uD7FF', '\uE000', '\u{10FFFF}']) {
    const family = { description: `${char}Řada`, name: `Díl P${char}Q`, sku: 'VR' };
    const rows: readonly LeafFields[] = [
      { ...bare, id: 'inside', name: `Čep A${char}B` },
      { ...bare, id: 'edges', name: `Konec${char}`, sku: Option.some(`${char}Začátek`) },
      { ...bare, attributes: `10${char}`, description: `${char}M5 x`, id: 'apart', name: 'DIN' },
    ];
    for (const [query, ids, productMatches] of [
      [`p${char}q`, [], true],
      [`DÍL P${char}Q ${char}řada`, [], true],
      [`A${char}B`, ['inside'], false],
      [`díl p${char}q čep a${char}b`, ['inside'], false],
      [`konec${char}`, ['edges'], false],
      [`${char}zacatek`, ['edges'], false],
      [`${char}m5`, ['apart'], false],
      [`10${char}`, ['apart'], false],
      // No word reads across two fields, whether they meet at the character or beside it.
      [`konec${char}${char}začátek`, [], false],
      [`q${char}řada`, [], false],
      ['M5x10', [], false],
      ['AB', [], false],
    ] as const) {
      const answer = attributeStorefrontSearch(family, rows, readSearchQuery(query));
      const named = { ids: answer.attributed.map(({ id }) => id), productMatches: answer.productMatches };
      expect([query, named]).toEqual([query, { ids, productMatches }]);
      expect([query, namedByFields(query, family, rows)]).toEqual([query, ids]);
    }
  }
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
