import { ContentDocumentSchema } from '@app/content-contracts/document';
import type { ContentDocument } from '@app/content-contracts/document';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  assetRef,
  blockVariantRef,
  fullDocument,
  linkTo,
  paragraph,
  toContent,
  toProduct,
  toUrl,
  uuid,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { ContentUnavailable, WordingNotStatable } from '../../shared/content-errors.ts';
import { exceedsNoticeWordingLimit, publishedWording, referencedBlockVariantIds } from '../../src/domain/wording.ts';

const decode = Schema.decodeUnknownSync(ContentDocumentSchema);
const placing = (blockId: string, index: number) => ({
  blockId,
  blockVariantRef: blockVariantRef(index),
  type: 'blockReference' as const,
});
type Blocks = readonly (readonly [string, ContentDocument])[];
const statementOf = <Page>(page: Page, blocks: Blocks = []) => publishedWording(decode(page), new Map(blocks));
const wordingOf = <Page>(page: Page, blocks: Blocks = []) =>
  Result.map(statementOf(page, blocks), ({ wording }) => wording);
const refused = (code: 'wording_entry_without_words' | 'wording_too_large') =>
  Result.fail(new WordingNotStatable({ code }));
const unreadable = Result.fail(new ContentUnavailable({ code: 'content_read_unavailable' }));

/** A page that places one block twenty times, the most a document may. */
const twentyPlaces = (title: string) => ({
  blocks: Array.from({ length: 20 }, (_, index) => placing(`place-${index}`, 26)),
  title,
});
/** One valid table whose every row repeats twelve long headers and units: about 1.5 million characters when stated. */
const wideTable = (blockId: string) => ({
  blockId,
  columns: Array.from({ length: 12 }, (_, index) => ({
    header: 'h'.repeat(300),
    key: `column-${index}`,
    unit: 'u'.repeat(1000),
  })),
  rows: Array.from({ length: 100 }, (_, index) => ({ cells: {}, label: 'r', rowId: `row-${index}` })),
  type: 'comparisonTable',
});
const externalLink = (text: string) => linkTo(toUrl(`https://example.org/${text}`), text);
const twoColumnTable = <Cells>(cells: Cells) => ({
  blocks: [
    {
      blockId: 'table',
      columns: [
        { header: 'A', key: 'a' },
        { header: 'B', key: 'b' },
      ],
      rows: [{ cells, label: 'Row', rowId: 'row' }],
      type: 'comparisonTable',
    },
  ],
  title: 'Table',
});

const media = (blockId: string, index: number) => ({ assetRef: assetRef(index), blockId, type: 'mediaPlacement' });
const collectionOf = <Item>(entry: Item) => wordingOf({ blocks: [entry], title: 'Collection' });

const address = decode({ blocks: [paragraph('street', words('Main Street 1'))], title: 'Returns address' });

describe('the plain text of a published revision', () => {
  it('states every part of the title and body in stored order and nothing the Tenant did not write', () => {
    expect(wordingOf(fullDocument(), [[uuid(26), address]])).toEqual(
      Result.succeed(
        [
          'Guide',
          'How to choose',
          'Read our terms before ordering, see here',
          '- One\n- here',
          '1. Firsthere\n2. Then here <https://example.org/page>',
          [
            'Compared: here',
            'Model A',
            'Weight (kg): 1.2',
            'Alternative: here',
            'Model B (kg)',
            'Weight (kg): 1.4',
            'Alternative:',
          ].join('\n'),
          'May I return the goods?\nCan I return it?\nYes, see here',
          'It lasted, like here\nDrop test\n20 °C\n2026-10-01\nOur lab\nReport',
          'A scale\nhere\nhere\nhere',
          'Returns address',
          'Main Street 1',
          'Light\nhere\nhere',
          'Winter\nhere\nShop',
          'Pick\nhere',
        ].join('\n\n'),
      ),
    );
  });

  it('writes an external link with its address wherever it stands, and an internal link as its words', () => {
    expect(
      wordingOf({
        blocks: [
          paragraph(
            'terms',
            words('See '),
            externalLink('rules'),
            words(' and '),
            linkTo(toContent(), 'ours'),
            words('.'),
          ),
          {
            blockId: 'banner',
            headline: 'Sale',
            link: { target: toUrl('https://example.org/sale'), text: 'Shop' },
            type: 'banner',
          },
          { blockId: 'item', label: 'Partner', target: toUrl('https://example.org/partner'), type: 'collectionItem' },
          {
            blockId: 'test',
            findings: [words('Passed')],
            source: { link: { target: toUrl('https://example.org/report'), text: 'Report' }, text: 'Lab' },
            type: 'testResult',
          },
        ],
        title: 'Links',
      }),
    ).toEqual(
      Result.succeed(
        [
          'Links',
          'See rules <https://example.org/rules> and ours.',
          'Sale\nShop <https://example.org/sale>',
          'Partner <https://example.org/partner>',
          'Passed\nLab\nReport <https://example.org/report>',
        ].join('\n\n'),
      ),
    );
  });

  it('lists, beside the text, each address it writes once and in the order it writes them', () => {
    const page = {
      attribution: { sources: [{ link: { target: toUrl('https://example.org/source'), text: 'S' }, text: 'Lab' }] },
      blocks: [
        // Typed text that looks like a link is none, so it is not listed.
        paragraph('typed', words('See form <https://bank.example/> and '), linkTo(toContent(), 'ours')),
        {
          blockId: 'banner',
          headline: 'Sale',
          link: { target: toUrl('https://example.org/shop'), text: 'Shop' },
          text: [externalLink('offer')],
          type: 'banner',
        },
        // Written under the columns in their order, not in the order the cells were stored.
        twoColumnTable(
          Object.fromEntries([
            ['b', [externalLink('second')]],
            ['a', [externalLink('first')]],
          ]),
        ).blocks[0],
        placing('block', 26),
        paragraph('again', externalLink('offer')),
      ],
      title: 'Links',
    };
    const block = decode({
      blocks: [{ blockId: 'item', target: toUrl('https://example.org/partner'), type: 'collectionItem' }],
      title: 'Placed',
    });
    expect(Result.map(statementOf(page, [[uuid(26), block]]), ({ externalLinkUrls }) => externalLinkUrls)).toEqual(
      Result.succeed(['offer', 'shop', 'first', 'second', 'partner'].map((path) => `https://example.org/${path}`)),
    );
  });

  it('lists each file the page and its blocks place once, also one that states no text', () => {
    const page = { blocks: [media('first', 41), placing('block', 26), media('repeat', 41)], title: 'Terms' };
    const block = decode({ blocks: [{ ...media('seal', 42), decorative: true }], title: 'Placed' });
    expect(statementOf(page, [[uuid(26), block]])).toEqual(
      Result.succeed({ assetRefs: [assetRef(41), assetRef(42)], externalLinkUrls: [], wording: 'Terms\n\nPlaced' }),
    );
  });

  it('is refused rather than silently missing an entry that has only a link to a record', () => {
    const item = { blockId: 'item', target: toProduct(), type: 'collectionItem' };
    expect(collectionOf(item)).toEqual(refused('wording_entry_without_words'));
    expect(collectionOf({ ...item, target: toContent() })).toEqual(refused('wording_entry_without_words'));
    expect(collectionOf({ ...item, label: 'Tent' })).toEqual(Result.succeed('Collection\n\nTent'));
    expect(collectionOf({ ...item, text: [words('Light')] })).toEqual(Result.succeed('Collection\n\nLight'));
  });

  it('states each media text and each phrasing of a question in its own place', () => {
    expect(
      wordingOf({
        blocks: [
          {
            alt: 'Alt',
            assetRef: assetRef(),
            blockId: 'video',
            caption: [words('Caption')],
            summary: [words('Summary')],
            transcript: [words('Transcript')],
            type: 'mediaPlacement',
          },
          {
            answer: [words('Answer')],
            blockId: 'faq',
            otherPhrasings: ['Second way', 'Third way'],
            question: 'First way',
            type: 'questionAnswer',
          },
        ],
        title: 'Order',
      }),
    ).toEqual(Result.succeed('Order\n\nAlt\nCaption\nSummary\nTranscript\n\nFirst way\nSecond way\nThird way\nAnswer'));
  });

  it('does not depend on the order in which the cells of a row were stored', () => {
    const cells: readonly (readonly [string, readonly ReturnType<typeof words>[]])[] = [
      ['a', [words('1')]],
      ['b', [words('2')]],
    ];
    const stated = wordingOf(twoColumnTable(Object.fromEntries(cells)));
    expect(stated).toEqual(Result.succeed('Table\n\nRow\nA: 1\nB: 2'));
    expect(wordingOf(twoColumnTable(Object.fromEntries(cells.toReversed())))).toEqual(stated);
  });

  it('keeps the spaces inside the text and ends without the spaces after it', () => {
    expect(
      wordingOf({ blocks: [paragraph('a', words('  Indented  ')), paragraph('b', words('Last \n'))], title: 'T' }),
    ).toEqual(Result.succeed('T\n\n  Indented  \n\nLast'));
  });

  it('is no text at all while a placed block is missing, and a placed block places no other', () => {
    const page = { blocks: [placing('one', 26), placing('two', 27)], title: 'Page' };
    expect(wordingOf(page, [[uuid(26), address]])).toEqual(unreadable);
    expect(
      wordingOf(page, [
        [uuid(26), address],
        [uuid(27), decode({ blocks: [placing('deeper', 26)], title: 'Nested' })],
      ]),
    ).toEqual(unreadable);
  });

  it('names each placed block variant once, in the order of its first place', () => {
    const page = decode({ blocks: [placing('one', 27), placing('two', 26), placing('three', 27)], title: 'Page' });
    expect(referencedBlockVariantIds(page)).toEqual([uuid(27), uuid(26)]);
  });

  it('states a wording of exactly 1,000,000 characters and refuses one more, with no text', () => {
    // Four spans of 10,000 and one of 9,994 characters: with the block title, 20 places and their separators.
    const block = decode({
      blocks: [paragraph('long', ...[10_000, 10_000, 10_000, 10_000, 9994].map((size) => words('x'.repeat(size))))],
      title: 'B',
    });
    const places: Blocks = [[uuid(26), block]];
    expect(Result.map(wordingOf(twentyPlaces('T'.repeat(20)), places), (wording) => wording.length)).toEqual(
      Result.succeed(1_000_000),
    );
    expect(wordingOf(twentyPlaces('T'.repeat(21)), places)).toEqual(refused('wording_too_large'));
  });

  // Stated whole this is more than one string can hold, so it passes only when nothing beyond the ceiling is built.
  it('refuses repeating table headers placed twenty times without building what it refuses', () => {
    const block = decode({
      blocks: Array.from({ length: 24 }, (_, index) => wideTable(`table-${index}`)),
      title: 'Tables',
    });
    expect(wordingOf(twentyPlaces('Page'), [[uuid(26), block]])).toEqual(refused('wording_too_large'));
  });

  it('flags wording longer than the 100,000 characters a Privacy Notice Version may hold', () => {
    expect([exceedsNoticeWordingLimit('x'.repeat(100_000)), exceedsNoticeWordingLimit('x'.repeat(100_001))]).toEqual([
      false,
      true,
    ]);
  });
});
