import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  PublishedBlockSchema,
  PublishedContentSchema,
  PublishedLinkTargetSchema,
} from '../../src/public/published-projection.ts';
import {
  assetRef,
  blockVariantRef,
  contentRef,
  fullDocument,
  paragraph,
  productRef,
  tenantId,
  toUrl,
  uuid,
  words,
} from '../support/document.fixture.ts';

const strict = { onExcessProperty: 'error' } as const;
const decode = Schema.decodeUnknownSync(PublishedContentSchema, strict);
const encode = Schema.encodeUnknownSync(PublishedContentSchema);
const rejects = <Input>(input: Input) =>
  Option.isNone(Schema.decodeUnknownOption(PublishedContentSchema, strict)(input));

const revisionRef = (index: number) => ({
  moduleId: 'commerce.content',
  resourceId: uuid(index),
  resourceType: 'commerce.content.content-revision',
  tenantId,
});

const published = {
  blocks: [
    {
      blockId: 'p',
      spans: [
        words('See '),
        { link: { target: { type: 'external', usable: false }, text: 'source' }, type: 'link' },
        { link: { target: { reason: 'NO_SELECTION', type: 'content', usable: false }, text: 'terms' }, type: 'link' },
        {
          link: {
            target: { productRef: productRef(), type: 'product', verification: 'NOT_VERIFIED_BY_CONTENT' },
            text: 'model',
          },
          type: 'link',
        },
      ],
      subjects: [productRef()],
      type: 'paragraph',
    },
    {
      blockId: 'shared',
      blockVariantRef: blockVariantRef(),
      content: {
        blocks: [{ blockId: 'b', spans: [words('Shared')], subjects: [], type: 'paragraph' }],
        revisionRef: revisionRef(7),
        status: 'PUBLISHED',
        title: 'Shared',
        titleSubjects: [],
      },
      contentRef: contentRef(),
      subjects: [],
      type: 'blockReference',
    },
    {
      blockId: 'gone',
      blockVariantRef: blockVariantRef(),
      content: { reason: 'WITHDRAWN', status: 'UNAVAILABLE' },
      contentRef: contentRef(),
      subjects: [],
      type: 'blockReference',
    },
  ],
  catalogVerification: 'NOT_VERIFIED_BY_CONTENT',
  changePosition: 3,
  contentRef: contentRef(),
  dependencies: {
    assetRefs: [assetRef()],
    blockVariantIds: [uuid(5)],
    hostKeys: ['a'.repeat(64)],
    linkedTargets: [{ contentId: uuid(10), subjectKey: '', useKey: 'terms' }],
  },
  kind: 'PAGE',
  language: 'cs',
  matchedTarget: { kind: 'TENANT' },
  revisionRef: revisionRef(8),
  scope: { kind: 'TENANT' },
  title: 'Title',
  titleSubjects: [],
  use: { useKey: 'about-us' },
  variantRef: blockVariantRef(9),
};

type Fields = Readonly<Record<string, Schema.Json>>;
const toJson = Schema.decodeUnknownSync(Schema.Json);
const isJsonArray: (value: Schema.Json) => value is Schema.JsonArray = Schema.is(Schema.Array(Schema.Json));
const isFields: (value: Schema.Json) => value is Schema.JsonObject = Schema.is(
  Schema.Record(Schema.String, Schema.Json),
);
const fieldsOf = (value: Schema.Json): Fields => (isFields(value) ? value : expect.unreachable('not an object'));
const listOf = (value: Schema.Json | undefined): readonly Schema.Json[] =>
  value !== undefined && isJsonArray(value) ? value : expect.unreachable('not a list');
const merged = (...parts: readonly Fields[]): Fields =>
  Object.fromEntries<Schema.Json>(parts.flatMap((part) => Object.entries<Schema.Json>(part)));

/** What judging adds to a stored link target of each type. No block has one of these types. */
const JUDGEMENTS = new Map<Schema.Json, Fields>([
  ['content', { usable: true }],
  ['external', { usable: true }],
  ['product', { verification: 'NOT_VERIFIED_BY_CONTENT' }],
  ['productCategory', { verification: 'NOT_VERIFIED_BY_CONTENT' }],
  ['variant', { verification: 'NOT_VERIFIED_BY_CONTENT' }],
]);

const judged = (value: Schema.Json): Schema.Json => {
  if (isJsonArray(value)) {
    return value.map(judged);
  }
  if (!isFields(value)) {
    return value;
  }
  const entries = Object.entries<Schema.Json>(value).map(([key, child]) => [key, judged(child)] as const);
  return merged(Object.fromEntries<Schema.Json>(entries), JUDGEMENTS.get(value['type'] ?? null) ?? {});
};

const withSubjects = (unit: Schema.Json): Fields => merged({ subjects: [] }, fieldsOf(unit));

const projectedBlock = (stored: Schema.Json): Fields => {
  const block = withSubjects(judged(stored));
  return block['type'] === 'comparisonTable'
    ? merged(block, {
        columns: listOf(block['columns']).map(withSubjects),
        rows: listOf(block['rows']).map(withSubjects),
      })
    : block;
};

/** The stored document of every family, plus the fields it cannot hold together, as a reader would receive it. */
const projectedEverything = () => {
  const stored = fieldsOf(toJson(fullDocument()));
  const blocks = listOf(stored['blocks']);
  const firstOwnBlock = blocks.findIndex((block) => fieldsOf(block)['type'] === 'blockReference');
  // What a named block can hold comes first in the stored document.
  const general = [
    ...blocks.slice(0, firstOwnBlock),
    toJson(paragraph('emphasised', { emphasis: 'strong', text: 'Warm', type: 'text' })),
    toJson({ assetRef: assetRef(), blockId: 'ornament', decorative: true, type: 'mediaPlacement' }),
    toJson(paragraph('linked', { link: { target: toUrl(), text: 'maker' }, type: 'link' })),
  ];
  const attribution = withSubjects(judged(stored['attribution'] ?? null));
  const referenced = {
    attribution,
    blocks: general.map(projectedBlock),
    revisionRef: revisionRef(7),
    status: 'PUBLISHED',
    title: 'Shared',
    titleSubjects: [],
  };
  return merged(fieldsOf(toJson(published)), {
    attribution,
    blocks: [...general, ...blocks.slice(firstOwnBlock)].map((block) => {
      const projected = projectedBlock(block);
      return projected['type'] === 'blockReference'
        ? merged(projected, { content: referenced, contentRef: toJson(contentRef()) })
        : projected;
    }),
    legal: stored['legal'] ?? null,
    seo: stored['seo'] ?? null,
    subject: toJson(productRef()),
    title: stored['title'] ?? null,
    titleSubjects: stored['titleSubjects'] ?? null,
    use: toJson({ subject: productRef(), useKey: 'product-marketing' }),
  });
};

const familiesOf = (blocks: readonly { readonly type: string }[]) => new Set(blocks.map((block) => block.type));

describe('public projection', () => {
  it('keeps every field of every block family, on the page and in a placed named block', () => {
    const everything = projectedEverything();
    const decoded = decode(everything);
    expect(encode(decoded)).toEqual(everything);
    expect(familiesOf(decoded.blocks)).toEqual(
      new Set(PublishedBlockSchema.members.map((member) => member.fields.type.literal)),
    );
    const [placed] = decoded.blocks.flatMap((block) => (block.type === 'blockReference' ? [block.content] : []));
    expect(placed?.status === 'PUBLISHED' ? familiesOf(placed.blocks).size : 0).toBe(8);
  });

  it('carries a published revision with judged links and resolved named blocks', () => {
    expect(encode(decode(published))).toEqual(published);
  });

  it('carries a public id on a media placement only as a lowercase UUID, and says whether Core Media answered', () => {
    const placed = (publicId: string) => ({
      ...published,
      blocks: [{ assetRef: assetRef(), blockId: 'image', publicId, subjects: [], type: 'mediaPlacement' }],
      mediaPublicUse: 'ANSWERED',
    });
    const publicId = uuid(11);
    expect(encode(decode(placed(publicId)))).toEqual(placed(publicId));
    expect(rejects(placed('not-an-id'))).toBe(true);
    expect(rejects({ ...published, mediaPublicUse: 'REFUSED' })).toBe(true);
  });

  it('always says that no Catalog reference in it was verified, and can say nothing else about one', () => {
    const { catalogVerification, ...unstated } = published;
    expect(catalogVerification).toBe('NOT_VERIFIED_BY_CONTENT');
    expect(rejects(unstated)).toBe(true);
    expect(rejects({ ...published, catalogVerification: 'VERIFIED' })).toBe(true);
  });

  it('cannot carry an editorial note, however it was built', () => {
    expect(rejects({ ...published, editorialNote: 'internal' })).toBe(true);
    expect(rejects({ ...published, blocks: [{ ...published.blocks[0], editorialNote: 'internal' }] })).toBe(true);
    // The response encoder drops what the projection does not declare.
    expect(encode({ ...published, editorialNote: 'internal' })).toEqual(published);
  });

  it('names the Content and variant of a placed block in its slot, also when the slot is empty', () => {
    const gone = published.blocks[2] ?? expect.unreachable('no empty slot');
    const { contentRef: _contentRef, ...unnamed } = fieldsOf(toJson(gone));
    expect(rejects({ ...published, blocks: [unnamed] })).toBe(true);
  });

  it('says which product a unit is about even when it names none', () => {
    const [first] = published.blocks;
    const { subjects: _subjects, ...block } = first ?? expect.unreachable('no block');
    expect(rejects({ ...published, blocks: [block] })).toBe(true);
  });

  it.each([
    ['a disallowed link with its URL', { type: 'external', url: 'https://example.org/', usable: false }],
    [
      'an unusable content link naming its target',
      { contentRef: contentRef(), reason: 'NOT_FOUND', type: 'content', usable: false },
    ],
    ['a Catalog target claimed as verified', { productRef: productRef(), type: 'product', verification: 'VERIFIED' }],
    ['a URL with an unsafe scheme', { type: 'external', url: 'data:text/html,hi', usable: true }],
  ])('refuses %s', (_name, target) => {
    expect(Option.isNone(Schema.decodeUnknownOption(PublishedLinkTargetSchema, strict)(target))).toBe(true);
  });

  it('offers a usable link with its target', () => {
    for (const target of [
      { type: 'external', url: 'https://example.org/', usable: true },
      { contentRef: contentRef(), type: 'content', usable: true, useKey: 'terms' },
    ]) {
      expect(Schema.decodeUnknownSync(PublishedLinkTargetSchema, strict)(target)).toEqual(target);
    }
  });
});
