import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { PublishedContentSchema, PublishedLinkTargetSchema } from '../../src/public/published-content.ts';
import {
  assetRef,
  blockVariantRef,
  contentRef,
  productRef,
  tenantId,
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
      subjects: [],
      type: 'blockReference',
    },
    {
      blockId: 'gone',
      blockVariantRef: blockVariantRef(),
      content: { reason: 'WITHDRAWN', status: 'UNAVAILABLE' },
      subjects: [],
      type: 'blockReference',
    },
  ],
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

describe('public projection', () => {
  it('carries a published revision with judged links and resolved named blocks', () => {
    expect(encode(decode(published))).toEqual(published);
  });

  it('cannot carry an editorial note, however it was built', () => {
    expect(rejects({ ...published, editorialNote: 'internal' })).toBe(true);
    expect(rejects({ ...published, blocks: [{ ...published.blocks[0], editorialNote: 'internal' }] })).toBe(true);
    // The response encoder drops what the projection does not declare.
    expect(encode({ ...published, editorialNote: 'internal' })).toEqual(published);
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
    ['a URL that is not HTTPS', { type: 'external', url: 'http://example.org/', usable: true }],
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
