import { ContentDocumentSchema } from '@app/content-contracts/document';
import { PublishedBlockSchema, PublishedDependenciesSchema } from '@app/content-contracts/published-projection';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { createHash } from 'node:crypto';

import {
  assetRef,
  blockVariantRef,
  contentRef,
  document,
  fullDocument,
  linkTo,
  paragraph,
  productRef,
  tenantId,
  toContent,
  toProduct,
  toUrl,
  toVariant,
  uuid,
  variantRef,
  words,
} from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { publicDocument, publishedDependencies, referencedTargets } from '../../src/domain/public-projection.ts';
import type { LinkJudgements, PlacedBlockVariant } from '../../src/domain/public-projection.ts';

const decode = Schema.decodeUnknownSync(ContentDocumentSchema, { onExcessProperty: 'error' });
const encodeBlocks = Schema.encodeUnknownSync(Schema.Array(PublishedBlockSchema), { onExcessProperty: 'error' });
const encodeDependencies = Schema.encodeUnknownSync(PublishedDependenciesSchema, { onExcessProperty: 'error' });

const nothingUsable: LinkJudgements = {
  allowedHosts: new Set(),
  unusableContentLink: () => Option.some('NO_SELECTION'),
};
const everythingUsable: LinkJudgements = {
  allowedHosts: new Set(['example.org']),
  unusableContentLink: () => Option.none(),
};

const projected = <Input>(
  input: Input,
  judgements: LinkJudgements = everythingUsable,
  placed: ReadonlyMap<string, PlacedBlockVariant> = new Map(),
) => publicDocument(decode(input), { judgements, placed, tenantId }).pipe(Option.getOrThrow);

const blocksOf = <Input>(input: Input, judgements?: LinkJudgements, placed?: ReadonlyMap<string, PlacedBlockVariant>) =>
  encodeBlocks(projected(input, judgements, placed).blocks);

const placedAs = (variantId: string, variant: PlacedBlockVariant) => new Map([[variantId, variant]]);
const published = <Input>(input: Input): PlacedBlockVariant => ({
  contentId: uuid(70),
  document: decode(input),
  revisionId: uuid(71),
  state: 'PUBLISHED',
});
const placement = { blockId: 'shared', blockVariantRef: blockVariantRef(5), type: 'blockReference' } as const;

const entryOf = (blockId: string, id: number) => ({ blockId, target: toProduct(id), type: 'collectionItem' });
const sha256 = (value: string) => createHash('sha256').update(value, 'utf-8').digest('hex');

const bannerBlock = <Carried>(blockId: string, carried: Carried) => ({
  blockId,
  headline: 'Shelf B is here',
  type: 'banner',
  ...carried,
});

describe('the public form of a published revision', () => {
  it('keeps the title, order, words, provenance and every block family', () => {
    const stored = fullDocument();
    const placed = placedAs(uuid(26), published(document(paragraph('inner'))));
    const result = projected(stored, everythingUsable, placed);

    expect(encodeBlocks(result.blocks).map((block) => [block.blockId, block.type])).toEqual(
      stored.blocks.map((block) => [block.blockId, block.type]),
    );
    expect(result.title).toBe('Guide');
    expect(result.legal).toEqual(stored.legal);
    // The fixture holds every block family, a banner among them, so its products are the title's as well.
    expect(result.titleSubjects).toEqual([...(stored.titleSubjects ?? []), productRef(29), productRef(30)]);
    expect(result.attribution).toMatchObject({
      author: 'A. Author',
      method: 'Hands-on',
      reviewer: 'R. Reviewer',
      subjects: [productRef(41), productRef(40)],
    });
    expect(result.seo?.entries).toEqual([{ field: 'title', subjects: [productRef(33)], text: 'Choosing well' }]);
    expect(result.seo?.publisher?.subjects).toEqual([productRef(34)]);
  });

  it('1455-S02 states each entry of a collection on its own, as no set, bundle or joint selection', () => {
    const collection = projected(document(entryOf('a', 1), entryOf('b', 2), entryOf('c', 3)));

    // Choosing one entry names its own product only: nothing ties it to another entry or to the collection.
    expect(encodeBlocks(collection.blocks)).toEqual(
      [
        ['a', 1],
        ['b', 2],
        ['c', 3],
      ].map(([blockId, id]) => ({
        blockId,
        subjects: [productRef(Number(id))],
        target: { productRef: productRef(Number(id)), type: 'product', verification: 'NOT_VERIFIED_BY_CONTENT' },
        type: 'collectionItem',
      })),
    );
    expect(Object.keys(collection).toSorted()).toEqual(['blocks', 'catalogVerification', 'title', 'titleSubjects']);
  });

  it('gives a usable link its target, and an unusable one a reason and nothing more', () => {
    const input = document(paragraph('p', linkTo(toContent(10)), linkTo(toUrl()), linkTo(toProduct(1))));
    const product = { productRef: productRef(1), type: 'product', verification: 'NOT_VERIFIED_BY_CONTENT' };

    expect(blocksOf(input)[0]).toMatchObject({
      spans: [
        { link: { target: { contentRef: contentRef(10), type: 'content', usable: true, useKey: 'terms' } } },
        { link: { target: { type: 'external', url: 'https://example.org/page', usable: true } } },
        { link: { target: product } },
      ],
    });
    const [refused] = blocksOf(input, nothingUsable);
    expect(refused).toMatchObject({
      spans: [
        { link: { target: { reason: 'NO_SELECTION', type: 'content', usable: false }, text: 'here' } },
        { link: { target: { type: 'external', usable: false }, text: 'here' } },
        { link: { target: product } },
      ],
    });
    expect(JSON.stringify(refused)).not.toContain('example.org');
    expect(JSON.stringify(refused)).not.toContain(uuid(10));
  });

  it('allows a host only by its exact name', () => {
    const input = document(paragraph('p', linkTo(toUrl('https://shop.example.org/page'))));
    expect(blocksOf(input)[0]).toMatchObject({ spans: [{ link: { target: { usable: false } } }] });
  });

  it('binds products to blocks, rows, columns, collection items and banner links', () => {
    const blocks = blocksOf(fullDocument(), everythingUsable, placedAs(uuid(26), published(document())));
    const byId = new Map(blocks.map((block) => [block.blockId, block]));

    expect(byId.get('compare')).toMatchObject({
      columns: [
        { key: 'weight', subjects: [] },
        { key: 'alternative', subjects: [productRef(17), productRef(18)] },
      ],
      rows: [
        { rowId: 'model-a', subjects: [{ resourceId: uuid(19) }, productRef(18)] },
        { rowId: 'model-b', subjects: [] },
      ],
      subjects: [productRef(16)],
    });
    expect(byId.get('item')).toMatchObject({ subjects: [productRef(31), productRef(32)] });
    expect(byId.get('banner')).toMatchObject({ subjects: [productRef(29), productRef(30)] });
    expect(byId.get('intro')).toMatchObject({ subjects: [] });
  });

  it('1448-S27/1457-S10 states the product of a question whose answer alone links it', () => {
    const asked = {
      answer: [words('See '), linkTo(toProduct(1))],
      blockId: 'faq',
      question: 'Which one?',
      type: 'questionAnswer',
    };
    expect(blocksOf(document(asked))).toMatchObject([{ subjects: [productRef(1)] }]);
  });

  it.each([
    ['its main link', { link: { target: toProduct(1), text: 'See it' } }],
    ['a link in its text', { text: [linkTo(toProduct(1))] }],
    ['its declared subjects', { subjects: [productRef(1)] }],
  ])('1455-R6/S12 binds the title of a banner to the product named by %s', (_source, carrying) => {
    expect(projected(document(bannerBlock('banner', carrying))).titleSubjects).toEqual([productRef(1)]);
  });

  it('1455-R6 adds the products of every banner block to the declared ones of the title, each once', () => {
    const stored = {
      ...document(
        bannerBlock('first', { link: { target: toProduct(2), text: 'See it' }, subjects: [productRef(1)] }),
        bannerBlock('second', { text: [linkTo(toVariant(3)), linkTo(toProduct(2))] }),
        { ...paragraph('aside'), subjects: [productRef(4)] },
      ),
      titleSubjects: [productRef(1), productRef(5)],
    };

    // Only a banner block is the title's unit: another block beside it stays bound by what it states itself.
    expect(projected(stored).titleSubjects).toEqual([productRef(1), productRef(5), productRef(2), variantRef(3)]);
  });

  it('keeps a media placement as stored and claims nothing about the file', () => {
    const stored = {
      alt: 'A scale',
      assetRef: assetRef(22),
      blockId: 'photo',
      purpose: 'Illustration',
      type: 'mediaPlacement',
    };
    expect(blocksOf(document(stored))[0]).toEqual({ ...stored, subjects: [] });
  });

  it("binds an image of table data to the table's products, on the page and inside a placed block", () => {
    const charted = [
      {
        blockId: 'data',
        columns: [{ header: 'Thermos A', key: 'a', subject: productRef(1) }],
        rows: [{ cells: {}, label: 'Heat', rowId: 'heat', subject: productRef(2) }],
        type: 'comparisonTable',
      },
      { assetRef: assetRef(22), blockId: 'chart', dataBlockId: 'data', type: 'mediaPlacement' },
    ];
    const chart = { ...charted[1], subjects: [productRef(2), productRef(1)] };
    const placed = placedAs(uuid(5), published(document(...charted)));

    expect(blocksOf(document(...charted))[1]).toEqual(chart);
    const [slot] = blocksOf(document(placement), everythingUsable, placed);
    expect(slot?.type === 'blockReference' && slot.content.status === 'PUBLISHED' && slot.content.blocks[1]).toEqual(
      chart,
    );
  });

  it('puts the published wording of a placed block, with its title, into its slot', () => {
    const inner = {
      attribution: { author: 'B. Author' },
      blocks: [paragraph('inner', words('Shipping '), linkTo(toUrl()))],
      title: 'Doprava',
    };
    const [slot] = blocksOf(document(placement), nothingUsable, placedAs(uuid(5), published(inner)));

    expect(slot).toEqual({
      blockId: 'shared',
      blockVariantRef: blockVariantRef(5),
      content: {
        attribution: { author: 'B. Author', subjects: [] },
        blocks: [
          {
            blockId: 'inner',
            spans: [
              words('Shipping '),
              { link: { target: { type: 'external', usable: false }, text: 'here' }, type: 'link' },
            ],
            subjects: [],
            type: 'paragraph',
          },
        ],
        revisionRef: {
          moduleId: 'commerce.content',
          resourceId: uuid(71),
          resourceType: 'commerce.content.content-revision',
          tenantId,
        },
        status: 'PUBLISHED',
        title: 'Doprava',
        titleSubjects: [],
      },
      contentRef: contentRef(70),
      subjects: [],
      type: 'blockReference',
    });
  });

  it('keeps which products the title of a placed block is about', () => {
    const subject = productRef();
    const inner = { blocks: [paragraph('inner')], title: 'Doprava', titleSubjects: [subject] };

    expect(blocksOf(document(placement), nothingUsable, placedAs(uuid(5), published(inner)))).toMatchObject([
      { content: { titleSubjects: [subject] } },
    ]);
  });

  it.each(['NOT_PUBLISHED', 'WITHDRAWN'] as const)('keeps the page and says a placed block is %s', (reason) => {
    const gone = placedAs(uuid(5), { contentId: uuid(70), reason, state: 'UNAVAILABLE' });
    const blocks = blocksOf(document(paragraph('before'), placement), everythingUsable, gone);

    expect(blocks.map((block) => block.blockId)).toEqual(['before', 'shared']);
    expect(blocks[1]).toMatchObject({
      blockVariantRef: blockVariantRef(5),
      content: { reason, status: 'UNAVAILABLE' },
      contentRef: contentRef(70),
    });
  });

  it('answers nothing when a placed block is not known or holds what no block can', () => {
    const input = decode(document(placement));
    const answer = (placed: ReadonlyMap<string, PlacedBlockVariant>) =>
      publicDocument(input, { judgements: everythingUsable, placed, tenantId });

    expect(Option.isNone(answer(new Map()))).toBe(true);
    expect(Option.isNone(answer(placedAs(uuid(5), published(document(placement)))))).toBe(true);
  });
});

describe('what a published text depends on', () => {
  const inner = {
    attribution: { sources: [{ link: { target: toUrl('https://source.example/a'), text: 's' }, text: 'S' }] },
    blocks: [
      paragraph('inner', linkTo(toContent(30))),
      { assetRef: assetRef(31), blockId: 'photo', type: 'mediaPlacement' },
    ],
    title: 'Block',
  };
  const page = decode(
    document(
      paragraph(
        'p',
        linkTo(toContent(10)),
        linkTo(toContent(10)),
        linkTo(toUrl()),
        linkTo(toUrl('https://example.org/other')),
      ),
      { assetRef: assetRef(6), blockId: 'photo', type: 'mediaPlacement' },
      placement,
      { ...placement, blockId: 'again' },
    ),
  );

  it('lists each asset, placed block, linked Content and host once, those of placed blocks included', () => {
    const dependencies = publishedDependencies(page, [decode(inner)]);

    expect(encodeDependencies(dependencies)).toEqual({
      assetRefs: [assetRef(6), assetRef(31)],
      blockVariantIds: [uuid(5)],
      // Every referenced host, allowed or not, so a later decision about it is recognised.
      hostKeys: [sha256('example.org'), sha256('source.example')],
      linkedTargets: [
        { contentId: uuid(10), subjectKey: '', useKey: 'terms' },
        { contentId: uuid(30), subjectKey: '', useKey: 'terms' },
      ],
    });
  });

  it('names what must be looked up before the text can be answered', () => {
    expect(referencedTargets([page, decode(inner)])).toEqual({
      contentLinks: [
        { contentId: uuid(10), useKey: 'terms' },
        { contentId: uuid(30), useKey: 'terms' },
      ],
      hosts: ['example.org', 'source.example'],
    });
  });
});
