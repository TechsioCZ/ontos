import { ContentDocumentSchema } from '@app/content-contracts/document';
import { ProductSubjectSchema, subjectKeyOf } from '@app/content-contracts/subject';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { changesReferences, documentBindings } from '../../src/domain/reference-bindings.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const uuid = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const ref = <Module extends string, Type extends string>(moduleId: Module, resourceType: Type, index: number) => ({
  moduleId,
  resourceId: uuid(index),
  resourceType,
  tenantId,
});
const product = (index: number) => ref('commerce.catalog', 'commerce.catalog.product', index);
const words = (text: string) => ({ text, type: 'text' as const });
const link = <Target>(target: Target) => ({ link: { target, text: 'here' }, type: 'link' as const });

type Encoded = typeof ContentDocumentSchema.Encoded;
const decode = Schema.decodeSync(ContentDocumentSchema);
const decodeSubject = Schema.decodeSync(ProductSubjectSchema);
const bindingsOf = (document: Encoded) => documentBindings(decode(document), '');

const plain: Encoded = { blocks: [{ blockId: 'p', spans: [words('Text')], type: 'paragraph' }], title: 'Title' };

const withBlock = (block: Encoded['blocks'][number]): Encoded => ({ ...plain, blocks: [...plain.blocks, block] });

describe('what a published text references', () => {
  it('is unchanged by wording and by the order of the same references', () => {
    const first = withBlock({
      blockId: 'q',
      spans: [words('See '), link({ productRef: product(2), type: 'product' as const })],
      subjects: [product(3)],
      type: 'paragraph',
    });
    const second = withBlock({
      blockId: 'other',
      spans: [link({ productRef: product(2), type: 'product' as const }), words(' reworded')],
      subjects: [product(3)],
      type: 'paragraph',
    });

    expect(changesReferences(bindingsOf(plain), bindingsOf({ ...plain, title: 'New title' }))).toBe(false);
    expect(changesReferences(bindingsOf(first), bindingsOf(second))).toBe(false);
  });

  it.each<[string, Encoded]>([
    ['a block subject', withBlock({ blockId: 'a', spans: [words('x')], subjects: [product(2)], type: 'paragraph' })],
    ['a title subject', { ...plain, titleSubjects: [product(2)] }],
    ['an SEO entry subject', { ...plain, seo: { entries: [{ field: 'title', subjects: [product(2)], text: 'SEO' }] } }],
    ['a publisher subject', { ...plain, seo: { entries: [], publisher: { name: 'Shop', subjects: [product(2)] } } }],
    ['an attribution subject', { ...plain, attribution: { author: 'A', subjects: [product(2)] } }],
    [
      'a source link',
      {
        ...plain,
        attribution: {
          sources: [{ link: { target: { type: 'external', url: 'https://example.com/s' }, text: 's' }, text: 'S' }],
        },
      },
    ],
    [
      'a product that only a question’s answer links (1455-R6, 1457-R5)',
      withBlock({
        answer: [link({ productRef: product(2), type: 'product' as const })],
        blockId: 'q',
        question: 'Which one?',
        type: 'questionAnswer',
      }),
    ],
    [
      'a table column product',
      withBlock({
        blockId: 't',
        columns: [{ header: 'H', key: 'k', subject: product(2) }],
        rows: [{ cells: { k: [words('1')] }, label: 'L', rowId: 'r' }],
        type: 'comparisonTable',
      }),
    ],
    [
      'a table row product',
      withBlock({
        blockId: 't',
        columns: [{ header: 'H', key: 'k' }],
        rows: [{ cells: { k: [words('1')] }, label: 'L', rowId: 'r', subject: product(2) }],
        type: 'comparisonTable',
      }),
    ],
    [
      'an external address',
      withBlock({
        blockId: 'a',
        spans: [link({ type: 'external' as const, url: 'https://example.com/' })],
        type: 'paragraph',
      }),
    ],
    [
      'a Content link',
      withBlock({
        blockId: 'a',
        spans: [
          link({
            contentRef: ref('commerce.content', 'commerce.content.content', 4),
            type: 'content' as const,
            useKey: 'terms',
          }),
        ],
        type: 'paragraph',
      }),
    ],
    [
      'a media asset',
      withBlock({ assetRef: ref('core.media', 'core.media.asset', 5), blockId: 'm', type: 'mediaPlacement' }),
    ],
    [
      'a placed named block',
      withBlock({
        blockId: 'b',
        blockVariantRef: ref('commerce.content', 'commerce.content.content-variant', 6),
        type: 'blockReference',
      }),
    ],
  ])('changes with %s', (_name, document) => {
    expect(changesReferences(bindingsOf(plain), bindingsOf(document))).toBe(true);
    expect(changesReferences(bindingsOf(document), bindingsOf(plain))).toBe(true);
  });

  it('includes the Content subject once the text is public, and nothing while it is not', () => {
    const published = documentBindings(decode(plain), subjectKeyOf(decodeSubject(product(7))));

    expect(changesReferences(new Set(), published)).toBe(true);
    expect(changesReferences(new Set(), bindingsOf(plain))).toBe(false);
  });
});
