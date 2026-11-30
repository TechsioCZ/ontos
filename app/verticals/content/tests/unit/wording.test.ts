import { ContentDocumentSchema } from '@app/content-contracts/document';
import type { ContentDocument } from '@app/content-contracts/document';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  blockVariantRef,
  fullDocument,
  linkTo,
  paragraph,
  toContent,
  toUrl,
  uuid,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import {
  exceedsNoticeWordingLimit,
  publishedWordingText,
  referencedBlockVariantIds,
} from '../../src/domain/wording.ts';

const decode = Schema.decodeUnknownSync(ContentDocumentSchema);
const placing = (blockId: string, index: number) => ({
  blockId,
  blockVariantRef: blockVariantRef(index),
  type: 'blockReference' as const,
});
const wordingOf = <Page>(page: Page, blocks: readonly (readonly [string, ContentDocument])[] = []) =>
  publishedWordingText(decode(page), new Map(blocks));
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

const address = decode({ blocks: [paragraph('street', words('Main Street 1'))], title: 'Returns address' });

describe('the plain text of a published revision', () => {
  it('states every part of the title and body in stored order and nothing the Tenant did not write', () => {
    expect(wordingOf(fullDocument(), [[uuid(26), address]])).toEqual(
      Option.some(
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
      Option.some(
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

  it('does not depend on the order in which the cells of a row were stored', () => {
    const cells: readonly (readonly [string, readonly ReturnType<typeof words>[]])[] = [
      ['a', [words('1')]],
      ['b', [words('2')]],
    ];
    const stated = wordingOf(twoColumnTable(Object.fromEntries(cells)));
    expect(stated).toEqual(Option.some('Table\n\nRow\nA: 1\nB: 2'));
    expect(wordingOf(twoColumnTable(Object.fromEntries(cells.toReversed())))).toEqual(stated);
  });

  it('keeps the spaces inside the text and ends without the spaces after it', () => {
    expect(
      wordingOf({ blocks: [paragraph('a', words('  Indented  ')), paragraph('b', words('Last \n'))], title: 'T' }),
    ).toEqual(Option.some('T\n\n  Indented  \n\nLast'));
  });

  it('is no text at all while a placed block is missing, and a placed block places no other', () => {
    const page = { blocks: [placing('one', 26), placing('two', 27)], title: 'Page' };
    expect(wordingOf(page, [[uuid(26), address]])).toEqual(Option.none());
    expect(
      wordingOf(page, [
        [uuid(26), address],
        [uuid(27), decode({ blocks: [placing('deeper', 26)], title: 'Nested' })],
      ]),
    ).toEqual(Option.none());
  });

  it('names each placed block variant once, in the order of its first place', () => {
    const page = decode({ blocks: [placing('one', 27), placing('two', 26), placing('three', 27)], title: 'Page' });
    expect(referencedBlockVariantIds(page)).toEqual([uuid(27), uuid(26)]);
  });

  it('flags wording longer than the 100,000 characters a Privacy Notice Version may hold', () => {
    expect([exceedsNoticeWordingLimit('x'.repeat(100_000)), exceedsNoticeWordingLimit('x'.repeat(100_001))]).toEqual([
      false,
      true,
    ]);
  });
});
