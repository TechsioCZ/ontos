import { Array as EffectArray, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ContentDocumentSchema } from '../../src/document/document.ts';
import {
  assetRef,
  blockVariantRef,
  document,
  fullDocument,
  linkTo,
  paragraph,
  productRef,
  toContent,
  toProduct,
  toUrl,
  words,
} from '../support/document.fixture.ts';

/** Core decodes an Action payload closed, so the document is judged the same way. */
const decode = Schema.decodeUnknownOption(ContentDocumentSchema, { onExcessProperty: 'error' });
const accepts = <Input>(input: Input): boolean => Option.isSome(decode(input));
/** Assembled: source may not spell a script URL, even as hostile input. */
const SCRIPT_URL = ['javascript', 'alert(1)'].join(':');
const attributed = (testedOn: string) => ({ ...document(), attribution: { testedOn } });
const times = <Value>(count: number, value: (index: number) => Value): Value[] =>
  EffectArray.makeBy(count, value).slice(0, count);
const texts = (count: number) => times(count, () => words('a'));

describe('revision document', () => {
  it('keeps every block family, its order and its relationships unchanged', () => {
    const input = fullDocument();
    expect(Option.getOrUndefined(decode(input))).toEqual(input);
  });

  it('accepts an empty body, which a Tenant may leave without any block', () => {
    expect(accepts(document())).toBe(true);
  });

  it('stores an external link in its canonical form', () => {
    const decoded = Option.getOrThrow(decode(document(paragraph('p', linkTo(toUrl('https://EXAMPLE.org.:443/a'))))));
    expect(decoded.blocks[0]).toMatchObject({
      spans: [{ link: { target: { url: 'https://example.org/a' } } }],
    });
  });
});

describe('plain text only', () => {
  it.each([
    ['an HTML field', { ...paragraph('p'), html: '<script>alert(1)</script>' }],
    ['a Markdown field', { ...paragraph('p'), markdown: `[x](${SCRIPT_URL})` }],
    ['a script block', { blockId: 'p', source: 'alert(1)', type: 'script' }],
    ['an embed block', { blockId: 'p', type: 'html', value: '<iframe></iframe>' }],
    ['an unknown link target', paragraph('p', linkTo({ href: SCRIPT_URL, type: 'raw' }))],
    ['a script URL', paragraph('p', linkTo(toUrl(SCRIPT_URL)))],
    ['an insecure URL', paragraph('p', linkTo(toUrl('http://example.org')))],
    ['an unlisted media URL', { alt: 'x', blockId: 'm', type: 'mediaPlacement', url: 'https://example.org/a.png' }],
  ])('refuses %s', (_name, block) => {
    expect(accepts(document(block))).toBe(false);
  });

  it('has no place for an editorial note', () => {
    expect(accepts({ ...document(), editorialNote: 'do not publish' })).toBe(false);
  });

  it.each(['a\u0000b', 'a\rb', 'a\u001Bb', 'a\u007Fb', 'a\u0085b', 'a\u202Eb', 'a\u2066b', 'a\uD800b'])(
    'refuses %j in any text',
    (value) => {
      expect(accepts({ ...document(), title: value })).toBe(false);
      expect(accepts(document(paragraph('p', words(value))))).toBe(false);
    },
  );

  it('keeps line breaks, tabs and markup characters as the literal text they are', () => {
    const input = document(paragraph('p', words('a\n\tb <b>not markup</b>')));
    expect(Option.getOrUndefined(decode(input))).toEqual(input);
  });

  it('keeps the spaces around an inline link but trims everything else', () => {
    const spans = [words('Read '), linkTo(toContent(), 'our terms'), words(' '), linkTo(toProduct()), words('.')];
    const input = document(paragraph('p', ...spans));
    expect(Option.getOrUndefined(decode(input))).toEqual(input);
    expect(accepts({ ...document(), title: ' Title' })).toBe(false);
    expect(accepts(document(paragraph('p', linkTo(toContent(), 'terms '))))).toBe(false);
    expect(accepts(document(paragraph('p', words(''))))).toBe(false);
    expect(accepts(document(paragraph('p', words(' '), words('\n'))))).toBe(false);
  });

  it('takes only real calendar dates', () => {
    expect(accepts(attributed('2028-02-29'))).toBe(true);
    for (const date of ['2026-02-29', '2026-13-01', '2026-1-1', '2026-01-01T00:00:00Z']) {
      expect(accepts(attributed(date)), date).toBe(false);
    }
  });
});

const column = (index: number) => ({ header: 'H', key: `c${index}` });
const row = (index: number) => ({ cells: {}, label: 'L', rowId: `r${index}` });
const paragraphs = (count: number) => document(...times(count, (index) => paragraph(`p${index}`)));

const sizedTable = (columns: number, rows: number) => ({
  blockId: 't',
  columns: times(columns, column),
  rows: times(rows, row),
  type: 'comparisonTable',
});

const seoEntries = (count: number) => times(count, () => ({ field: 'title', text: 't' }));
// 'ř' is two bytes, so this counts bytes rather than characters.
const sized = (blocks: number) =>
  document(...times(blocks, (index) => paragraph(`p${index}`, words('ř'.repeat(5000)))));

describe('bounds', () => {
  it.each([
    ['blocks', 400, (count: number) => paragraphs(count)],
    ['title', 300, (count: number) => ({ ...document(), title: 'a'.repeat(count) })],
    ['span text', 10_000, (count: number) => document(paragraph('p', words('a'.repeat(count))))],
    ['link text', 300, (count: number) => document(paragraph('p', linkTo(toProduct(), 'a'.repeat(count))))],
    ['spans', 500, (count: number) => document(paragraph('p', ...texts(count)))],
    [
      'bullet items',
      200,
      (count: number) => document({ blockId: 'l', items: times(count, () => [words('a')]), type: 'bulletList' }),
    ],
    [
      'steps',
      200,
      (count: number) =>
        document({ blockId: 's', steps: times(count, () => ({ spans: [words('a')] })), type: 'procedure' }),
    ],
    ['columns', 12, (count: number) => document(sizedTable(count, 1))],
    ['rows', 100, (count: number) => document(sizedTable(1, count))],
    [
      'phrasings',
      20,
      (count: number) =>
        document({
          answer: [words('a')],
          blockId: 'q',
          otherPhrasings: times(count, () => 'q'),
          question: 'q',
          type: 'questionAnswer',
        }),
    ],
    [
      'subjects',
      50,
      (count: number) => document({ ...paragraph('p'), subjects: times(count, (index) => productRef(index)) }),
    ],
    [
      'sources',
      50,
      (count: number) => ({ ...document(), attribution: { sources: times(count, () => ({ text: 's' })) } }),
    ],
    [
      'SEO text',
      1000,
      (count: number) => ({ ...document(), seo: { entries: [{ field: 'summary', text: 'a'.repeat(count) }] } }),
    ],
    ['links', 200, (count: number) => document(paragraph('p', ...times(count, () => linkTo(toProduct()))))],
    [
      'distinct content targets',
      50,
      (count: number) => document(paragraph('p', ...times(count, (index) => linkTo(toContent(index))))),
    ],
    [
      'block references',
      20,
      (count: number) =>
        document(
          ...times(count, (index) => ({
            blockId: `b${index}`,
            blockVariantRef: blockVariantRef(),
            type: 'blockReference',
          })),
        ),
    ],
  ] as const)('bounds %s at %d', (_name, maximum, make) => {
    expect(accepts(make(maximum))).toBe(true);
    expect(accepts(make(maximum + 1))).toBe(false);
  });

  it('counts each distinct content target once', () => {
    expect(accepts(document(paragraph('p', ...times(60, () => linkTo(toContent())))))).toBe(true);
  });

  it('counts links wherever they are, including sources and collection items', () => {
    const items = times(199, (index) => ({ blockId: `i${index}`, target: toProduct(index), type: 'collectionItem' }));
    const sources = (count: number) => times(count, () => ({ link: { target: toProduct(), text: 's' }, text: 's' }));
    expect(accepts({ ...document(...items), attribution: { sources: sources(1) } })).toBe(true);
    expect(accepts({ ...document(...items), attribution: { sources: sources(2) } })).toBe(false);
  });

  it('refuses empty lists that would carry nothing', () => {
    expect(accepts(document({ ...paragraph('p'), subjects: [] }))).toBe(false);
    expect(accepts(document({ blockId: 'l', items: [], type: 'bulletList' }))).toBe(false);
    expect(accepts(document(sizedTable(0, 1)))).toBe(false);
    expect(accepts({ ...document(), titleSubjects: [] })).toBe(false);
  });

  it('bounds SEO entries at 20 and accepts none', () => {
    expect(accepts({ ...document(), seo: { entries: seoEntries(0) } })).toBe(true);
    expect(accepts({ ...document(), seo: { entries: seoEntries(20) } })).toBe(true);
    expect(accepts({ ...document(), seo: { entries: seoEntries(21) } })).toBe(false);
  });

  it('bounds the serialized document at 512 KiB of UTF-8', () => {
    expect(accepts(sized(52))).toBe(true);
    expect(accepts(sized(53))).toBe(false);
  });
});

const table = <Overrides>(overrides: Overrides) => ({
  blockId: 't',
  columns: [{ header: 'H', key: 'a' }],
  rows: [{ cells: { a: [words('1')] }, label: 'L', rowId: 'r' }],
  type: 'comparisonTable',
  ...overrides,
});
const placement = <Overrides>(overrides: Overrides) => ({
  assetRef: assetRef(),
  blockId: 'm',
  type: 'mediaPlacement',
  ...overrides,
});

/** This many images of the same paragraph's data. */
const charts = (count: number) =>
  document(
    paragraph('p'),
    ...Array.from({ length: count }, (_ignored, index) => placement({ blockId: `chart-${index}`, dataBlockId: 'p' })),
  );

describe('identities within one revision', () => {
  it.each([
    ['a repeated block id', [paragraph('p'), paragraph('p')]],
    ['a malformed block id', [paragraph('Block 1')]],
    [
      'a repeated column key',
      [
        table({
          columns: [
            { header: 'H', key: 'a' },
            { header: 'I', key: 'a' },
          ],
        }),
      ],
    ],
    ['a column key that names an object member', [table({ columns: [{ header: 'H', key: 'constructor' }], rows: [] })]],
    [
      'a repeated row id',
      [
        table({
          rows: [
            { cells: {}, label: 'L', rowId: 'r' },
            { cells: {}, label: 'M', rowId: 'r' },
          ],
        }),
      ],
    ],
    ['a cell of no column', [table({ rows: [{ cells: { b: [words('1')] }, label: 'L', rowId: 'r' }] })]],
    ['a data block that does not exist', [placement({ dataBlockId: 'nowhere' })]],
    ['a placement naming itself as its data', [placement({ dataBlockId: 'm' })]],
    [
      'a placed named block as data, whose products this revision does not hold',
      [
        placement({ dataBlockId: 'shared' }),
        { blockId: 'shared', blockVariantRef: blockVariantRef(), type: 'blockReference' },
      ],
    ],
    [
      'data that is itself shown from data',
      [placement({ dataBlockId: 'n' }), placement({ blockId: 'n', dataBlockId: 'p' }), paragraph('p')],
    ],
    ['alt text on a decorative image', [placement({ alt: 'x', decorative: true })]],
    ['a decorative mark of false', [placement({ decorative: false })]],
  ])('refuses %s', (_name, blocks) => {
    expect(accepts(document(...blocks))).toBe(false);
  });

  it("bounds the placements showing the data of another block at 20, each repeating that data's products", () => {
    expect(accepts(charts(20))).toBe(true);
    expect(accepts(charts(21))).toBe(false);
  });

  it('accepts a placement with alt text, a decorative one, or neither', () => {
    expect(accepts(document(placement({ alt: 'x' })))).toBe(true);
    expect(accepts(document(placement({ decorative: true })))).toBe(true);
    expect(accepts(document(placement({})))).toBe(true);
  });
});
