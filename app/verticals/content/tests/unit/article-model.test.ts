import { ContentDocumentSchema } from '@app/content-contracts/document';
import { DateTime, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  articleDraftIssues,
  articleSlugOfSelections,
  articleStatusOf,
  articleUseKey,
  documentFromDraft,
  draftFromDocument,
  emptyArticleDraft,
  formatContentDate,
  latestInstant,
} from '../../src/cms/article-model.ts';
import type { ArticleDraft, ArticleSelectionState, ArticleVariantState } from '../../src/cms/article-model.ts';

const valid: ArticleDraft = {
  ...emptyArticleDraft(),
  body: [
    { blockId: 'h', level: 2, text: 'Nerez A2, nebo A4?', type: 'heading' },
    { blockId: 'p', spans: [{ text: 'A2 stačí pro běžné venkovní prostředí.', type: 'text' }], type: 'paragraph' },
    {
      blockId: 'l',
      items: [[{ text: 'Pergoly: A2', type: 'text' }], [{ text: 'Bazény: A4', type: 'text' }]],
      type: 'bulletList',
    },
  ],
  perex: { blockId: 'perex', spans: [{ text: 'Jak vybrat šroub ven.', type: 'text' }], type: 'paragraph' },
  slug: 'srouby-ven',
  title: 'Šrouby pro venkovní použití',
};

const variant = (state: ArticleVariantState['publication']['state'], language = 'cs'): ArticleVariantState => ({
  headRevisionId: null,
  language,
  publication: { publishedRevisionId: null, state, version: 0 },
  scope: { kind: 'TENANT' },
  variantId: `variant-${language}`,
});

const selection = (useKey: string, scope: ArticleSelectionState['target']): ArticleSelectionState => ({
  language: 'cs',
  target: scope,
  useKey,
  variantId: 'v',
  version: 1,
});

describe('article draft validation', () => {
  it('keeps the first paragraph in place in a page body even after editing a preceding heading', () => {
    const original = { blocks: valid.body, title: 'O nás' };
    const draft = draftFromDocument(original, 'PAGE');
    expect(draft.body).toEqual(original.blocks);
    expect(documentFromDraft({ ...draft, body: draft.body.slice(1) }).blocks).toEqual(original.blocks.slice(1));
  });
  it('accepts a complete article', () => {
    expect(articleDraftIssues(valid)).toEqual([]);
  });

  it('requires a title, a slug and a perex', () => {
    expect(articleDraftIssues(emptyArticleDraft()).map((issue) => issue.code)).toEqual([
      'title.required',
      'slug.required',
      'perex.required',
    ]);
  });

  it('refuses a slug the storefront cannot address', () => {
    for (const slug of ['Bad Slug', 'čeština', 'a--b', '-a', 'a-', 'x'.repeat(116)]) {
      expect(articleDraftIssues({ ...valid, slug }).map((issue) => issue.code)).toEqual(['slug.invalid']);
    }
  });

  it('refuses an empty block and a list without an item, naming the block', () => {
    const draft: ArticleDraft = {
      ...valid,
      body: [
        { blockId: 'h', level: 3, text: '  ', type: 'heading' },
        { blockId: 'l', items: [[]], type: 'bulletList' },
      ],
    };
    expect(articleDraftIssues(draft)).toEqual([
      { code: 'block.required', field: 'h' },
      { code: 'list.required', field: 'l' },
    ]);
  });
});

describe('article document', () => {
  it('writes the perex first, then the body, in the shape the storefront renders', () => {
    const document = documentFromDraft({ ...valid, seoDescription: ' Popis ', seoTitle: 'Titulek' });
    expect(document.title).toBe('Šrouby pro venkovní použití');
    expect(document.blocks.map((block) => block.type)).toEqual(['paragraph', 'heading', 'paragraph', 'bulletList']);
    expect(document.blocks[0]).toMatchObject({ spans: [{ text: 'Jak vybrat šroub ven.', type: 'text' }] });
    expect(document.blocks[1]).toMatchObject({ level: 2, text: 'Nerez A2, nebo A4?' });
    expect(document.blocks[3]).toMatchObject({
      items: [[{ text: 'Pergoly: A2', type: 'text' }], [{ text: 'Bazény: A4', type: 'text' }]],
    });
    expect(document.seo).toEqual({
      entries: [
        { field: 'title', text: 'Titulek' },
        { field: 'description', text: 'Popis' },
      ],
    });
    expect(new Set(document.blocks.map((block) => block.blockId)).size).toBe(document.blocks.length);
  });

  it('keeps no seo when none was written', () => {
    expect(documentFromDraft(valid).seo).toBeUndefined();
  });

  it('reads a saved document back into the same draft fields', () => {
    const read = draftFromDocument(documentFromDraft({ ...valid, seoTitle: 'Titulek' }));
    expect(read).toMatchObject({ perex: valid.perex, seoTitle: 'Titulek', title: valid.title });
    expect(read.body.map((block) => block.type)).toEqual(['heading', 'paragraph', 'bulletList']);
  });

  it('keeps the links of text the staff did not change', () => {
    const linked = {
      blockId: 'b2',
      spans: [
        { text: 'Viz ', type: 'text' },
        { link: { target: { type: 'external', url: 'https://example.com/' }, text: 'příručku' }, type: 'link' },
      ],
      type: 'paragraph',
    };
    const document = Schema.decodeUnknownSync(ContentDocumentSchema)({
      blocks: [{ blockId: 'perex', spans: [{ text: 'Perex.', type: 'text' }], type: 'paragraph' }, linked],
      title: 'Titulek',
    });
    const read = draftFromDocument(document);
    expect(documentFromDraft(read).blocks[1]).toMatchObject({ spans: linked.spans });
  });
});

describe('article status and address', () => {
  it('is published when any language is, withdrawn when one was, a draft otherwise', () => {
    expect(articleStatusOf([variant('NEVER_PUBLISHED'), variant('PUBLISHED', 'en')])).toBe('published');
    expect(articleStatusOf([variant('WITHDRAWN'), variant('NEVER_PUBLISHED', 'en')])).toBe('withdrawn');
    expect(articleStatusOf([variant('NEVER_PUBLISHED')])).toBe('draft');
    expect(articleStatusOf([])).toBe('draft');
  });

  it('addresses an article by the use `blog-<slug>` of its Tenant selection', () => {
    expect(articleUseKey('srouby-ven')).toBe('blog-srouby-ven');
    const tenant = { kind: 'TENANT' } as const;
    expect(
      articleSlugOfSelections([selection('other-use', tenant), selection('blog-srouby-ven', tenant)], 'cs'),
    ).toEqual(Option.some('srouby-ven'));
    expect(articleSlugOfSelections([selection('blog-channel', { channel: 'B2C', kind: 'CHANNEL' })], 'cs')).toEqual(
      Option.none(),
    );
  });
});

describe('staff dates', () => {
  it('finds the latest instant and writes it in the language of the page', () => {
    const earlier = DateTime.makeUnsafe('2026-12-01T10:00:00Z');
    const later = DateTime.makeUnsafe('2026-12-19T09:30:00Z');
    expect(latestInstant([later, earlier])).toEqual(Option.some(later));
    expect(latestInstant([])).toEqual(Option.none());
    expect(formatContentDate(Option.some(later), 'cs')).toMatch(/19\. 12\. 2026/u);
    expect(formatContentDate(Option.none(), 'cs')).toBe('—');
  });
});
