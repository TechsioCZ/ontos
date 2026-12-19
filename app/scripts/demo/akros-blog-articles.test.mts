import { Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ContentDocumentSchema } from '../../packages/content-contracts/src/document/document.ts';
import { UseKeySchema } from '../../packages/content-contracts/src/domain/use.ts';
import { AKROS_BLOG_ARTICLES, articleDocument, articleUseKey } from './akros-blog-articles.mts';

const decodeDocument = Schema.decodeUnknownResult(ContentDocumentSchema, { onExcessProperty: 'error' });

it('writes every AKROS article in every language as a Content document Content accepts', () => {
  for (const article of AKROS_BLOG_ARTICLES) {
    expect(Schema.is(UseKeySchema)(articleUseKey(article.slug))).toBe(true);
    for (const [language, text] of Object.entries(article.texts)) {
      const decoded = decodeDocument(articleDocument(text));
      expect(Result.isSuccess(decoded), `${article.slug} [${language}]`).toBe(true);
    }
  }
});

it('opens every article with its perex and names its SEO title and description', () => {
  for (const article of AKROS_BLOG_ARTICLES) {
    const document = articleDocument(article.texts.cs);
    expect(document.blocks[0]).toEqual({
      blockId: 'perex',
      spans: [{ text: article.texts.cs.perex, type: 'text' }],
      type: 'paragraph',
    });
    expect(document.seo.entries.map(({ field }) => field)).toEqual(['title', 'description']);
  }
});

it('keeps the storefront address of every article distinct', () => {
  const slugs = AKROS_BLOG_ARTICLES.map(({ slug }) => slug);
  expect(new Set(slugs).size).toBe(slugs.length);
});

it('writes Czech and Slovak with their diacritics', () => {
  for (const article of AKROS_BLOG_ARTICLES) {
    expect(article.texts.cs.perex).toMatch(/[ěščřžýáíéůú]/u);
    expect(article.texts.sk.perex).toMatch(/[ľščťžýáíéôä]/u);
  }
});
