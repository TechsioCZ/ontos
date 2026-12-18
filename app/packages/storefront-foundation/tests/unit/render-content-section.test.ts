import { expect, it } from 'effect-rstest';

import { Option } from 'effect';

import { contentSectionOf, linkKey, linkTargetsOf } from '@app/storefront-foundation/render';
import type { LinkIndex } from '@app/storefront-foundation/render';

import type { WireValue } from './support/render-fixtures.ts';
import { contentWith } from './support/render-fixtures.ts';
import { productRef, tenantId, uuid, variantRef } from './support/routing-fixtures.ts';

const words = (text: string) => ({ text, type: 'text' as const });
const linkTo = (target: WireValue, text = 'zde') => ({ link: { target, text }, type: 'link' as const });
const verification = 'NOT_VERIFIED_BY_CONTENT' as const;
const toProduct = (n: number) => ({ productRef: productRef(n), type: 'product' as const, verification });
const toVariant = (n: number) => ({ type: 'variant' as const, variantRef: variantRef(n), verification });
const toUrl = (url: string) => ({ type: 'external' as const, url, usable: true as const });

const everyBlock: readonly WireValue[] = [
  { blockId: 'h', level: 2, subjects: [], text: 'Jak vybrat', type: 'heading' },
  {
    blockId: 'p',
    spans: [words('Viz '), linkTo(toProduct(10), 'vrtačka'), words(' a '), linkTo(toVariant(11), 'varianta')],
    subjects: [],
    type: 'paragraph',
  },
  {
    blockId: 'l',
    items: [[words('Jedna')], [linkTo(toUrl('https://example.org/a'), 'externí')]],
    subjects: [],
    type: 'bulletList',
  },
  { blockId: 's', steps: [{ spans: [words('První')] }, { spans: [words('Druhý')] }], subjects: [], type: 'procedure' },
  {
    blockId: 'c',
    caption: [words('Srovnání')],
    columns: [
      { header: 'Hmotnost', key: 'weight', subjects: [], unit: 'kg' },
      { header: 'Příkon', key: 'power', subjects: [] },
    ],
    rows: [
      { cells: { weight: [words('1.2')] }, label: 'Model A', rowId: 'a', subjects: [] },
      {
        cells: { constructor: [words('leak')], power: [words('800')], weight: [words('1.4')] },
        label: 'Model B',
        rowId: 'b',
        subjects: [],
        unit: 'kg',
      },
    ],
    subjects: [],
    type: 'comparisonTable',
  },
  {
    answer: [words('Ano')],
    blockId: 'q',
    otherPhrasings: ['Lze vrátit?'],
    question: 'Mohu vrátit?',
    subjects: [],
    type: 'questionAnswer',
  },
  {
    blockId: 't',
    conditions: '20 °C',
    findings: [words('Vydržela')],
    method: 'Pád',
    subjects: [],
    testedOn: '2026-10-01',
    type: 'testResult',
  },
  {
    alt: 'Váha',
    assetRef: { moduleId: 'core.media', resourceId: uuid(70), resourceType: 'core.media.asset', tenantId },
    blockId: 'm',
    caption: [words('Popisek')],
    purpose: 'Ilustrace',
    subjects: [],
    type: 'mediaPlacement',
  },
  { blockId: 'm1', headline: 'Lehká', sellingArgument: [words('Argument')], subjects: [], type: 'marketing' },
  { blockId: 'b1', headline: 'Sleva', subjects: [], text: [words('Jen dnes')], type: 'banner' },
];

it('maps every kind of block a published text can hold, in order, without a subject or a dependency', () => {
  const decoded = contentWith(30, { blocks: everyBlock });
  const section = contentSectionOf(decoded, new Map());
  expect(section.blocks.map(({ kind }) => kind)).toEqual([
    'heading',
    'paragraph',
    'bulletList',
    'procedure',
    'comparisonTable',
    'questionAnswer',
    'testResult',
    'mediaPlacement',
    'marketing',
    'banner',
  ]);
  const text = JSON.stringify(section);
  expect(text).not.toContain('subjects');
  expect(text).not.toContain('dependencies');
  expect(text).not.toContain('productRef');
});

it('shows a link nobody can address as its words, and an addressed one as a link', () => {
  const decoded = contentWith(31, { blocks: everyBlock.slice(1, 3) });
  const external = linkTargetsOf(decoded).find(({ type }) => type === 'external');
  const key = external === undefined ? Option.none<string>() : linkKey(external);
  const index: LinkIndex = new Map(Option.toArray(key).map((entry) => [entry, 'https://example.org/a']));
  expect(index.size).toBe(1);
  const [paragraph, list] = contentSectionOf(decoded, index).blocks;
  // A Product link no one resolved and a Variant link (never resolved) are plain words.
  expect(paragraph).toMatchObject({
    kind: 'paragraph',
    spans: [
      { kind: 'text', text: 'Viz ' },
      { kind: 'text', text: 'vrtačka' },
      { kind: 'text', text: ' a ' },
      { kind: 'text', text: 'varianta' },
    ],
  });
  expect(list).toMatchObject({
    items: [[{ kind: 'text' }], [{ external: true, href: 'https://example.org/a', kind: 'link' }]],
  });
});

it('reads a table cell only by its own column key', () => {
  const decoded = contentWith(32, { blocks: everyBlock.slice(4, 5) });
  const [table] = contentSectionOf(decoded, new Map()).blocks;
  expect(table).toMatchObject({
    kind: 'comparisonTable',
    rows: [
      { cells: { power: [], weight: [{ text: '1.2' }] } },
      { cells: { power: [{ text: '800' }], weight: [{ text: '1.4' }] } },
    ],
  });
  // `constructor` is no column: whatever a row says under it is not shown.
  expect(JSON.stringify(table)).not.toContain('leak');
});

it('keeps a Media placement as its text only and says its media is blocked upstream', () => {
  const decoded = contentWith(33, { blocks: everyBlock.slice(7, 8) });
  const [placement] = contentSectionOf(decoded, new Map()).blocks;
  expect(placement).toMatchObject({ alt: 'Váha', kind: 'mediaPlacement', media: { kind: 'BLOCKED_UPSTREAM' } });
  expect(JSON.stringify(placement)).not.toMatch(/https?:|src/u);
});
