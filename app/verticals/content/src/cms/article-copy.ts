import type { ArticleFailure } from './article-client.ts';

/** The key of a text on the article list page. */
export const listKey = (path: string): string => `content.pages.articles.${path}`;

/** The key of a text on the article editor page. */
export const editorKey = (path: string): string => `content.pages.articleEditor.${path}`;

const FAILURE_COPY = {
  conflict: 'errors.conflict',
  forbidden: 'errors.forbidden',
  invalid: 'errors.invalid',
  newerEdits: 'errors.newerEdits',
  notFound: 'errors.notFound',
  occupied: 'errors.occupied',
  publicationUnknown: 'errors.publicationUnknown',
  reserved: 'errors.reserved',
  unavailable: 'errors.unavailable',
} as const satisfies Record<ArticleFailure, string>;

/** The key of the text telling staff why an Action did not go through. */
export const failureKey = (failure: ArticleFailure): string => editorKey(FAILURE_COPY[failure]);
