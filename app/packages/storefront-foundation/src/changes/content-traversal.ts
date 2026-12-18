import type { StorefrontContentScope } from '@app/commerce-storefront-api-contracts/contents';
import type {
  StorefrontContentEntry,
  StorefrontContentPage,
} from '@app/commerce-storefront-api-contracts/product-content';

import type { HeldIndex } from './held-representation.ts';

/**
 * The rule for reading `GET /contents` (B25, R2-08): the first page's `changePosition` is the position the changes are read
 * after, the cursor is followed even through an empty page, a page without a cursor ends the traversal only when it says
 * `complete: true` (anything else was interrupted by a change), and only a complete traversal says what it does not name.
 * It is a pure fold over pages: it reads nothing and removes nothing.
 */
export type ContentTraversal =
  | {
      /** The position of the first page, kept whatever the later pages say. */
      readonly changePosition?: number;
      readonly cursor?: string;
      readonly entries: readonly StorefrontContentEntry[];
      readonly pages: number;
      readonly scope: StorefrontContentScope;
      readonly state: 'READING';
    }
  | {
      readonly changePosition: number;
      readonly entries: readonly StorefrontContentEntry[];
      readonly pages: number;
      readonly scope: StorefrontContentScope;
      readonly state: 'COMPLETE';
    }
  | { readonly pages: number; readonly scope: StorefrontContentScope; readonly state: 'RESTART' };

/** Pages one traversal may take: far beyond any one scope (a page holds up to 100 uses), so only a feed that never ends hits it. */
const PAGE_LIMIT = 1000;

export const startContentTraversal = (scope: StorefrontContentScope): ContentTraversal => ({
  entries: [],
  pages: 0,
  scope,
  state: 'READING',
});

/** The traversal after one more page; a traversal that ended, or has to start again, takes no more pages. */
export const stepContentTraversal = (traversal: ContentTraversal, page: StorefrontContentPage): ContentTraversal => {
  if (traversal.state !== 'READING') {
    return traversal;
  }
  const { scope } = traversal;
  const pages = traversal.pages + 1;
  const changePosition = traversal.changePosition ?? page.changePosition;
  if (page.nextCursor !== undefined) {
    return page.nextCursor === traversal.cursor || pages >= PAGE_LIMIT
      ? { pages, scope, state: 'RESTART' }
      : {
          changePosition,
          cursor: page.nextCursor,
          entries: [...traversal.entries, ...page.entries],
          pages,
          scope,
          state: 'READING',
        };
  }
  return page.complete
    ? { changePosition, entries: [...traversal.entries, ...page.entries], pages, scope, state: 'COMPLETE' }
    : { pages, scope, state: 'RESTART' };
};

const subjectKey = (subject: StorefrontContentEntry['subject']): string => {
  if (subject === undefined) {
    return '';
  }
  if ('productId' in subject) {
    return `product:${subject.productId}`;
  }
  return 'variantId' in subject ? `variant:${subject.variantId}` : `category:${subject.productCategoryId}`;
};

const useKeyOf = (useKey: string, language: string, subject: StorefrontContentEntry['subject']): string =>
  `${useKey.length}:${useKey}${language.length}:${language}${subjectKey(subject)}`;

/**
 * The held representations of the traversal's scope whose use no entry of a complete traversal names: candidates to be read
 * again by a concrete read and only then dropped, because a list is not the last word (a Variant hidden from the
 * collections is still readable). Empty unless the traversal is `COMPLETE`, so nothing is ever dropped from a partial one.
 */
export const unnamedHeldUses = (traversal: ContentTraversal, index: HeldIndex): ReadonlySet<string> => {
  if (traversal.state !== 'COMPLETE') {
    return new Set();
  }
  const named = new Set(traversal.entries.map(({ language, subject, useKey }) => useKeyOf(useKey, language, subject)));
  return new Set(
    index.representations.flatMap(({ content, key, language }) =>
      content !== undefined &&
      content.scope.kind === traversal.scope &&
      !named.has(useKeyOf(content.useKey, language, content.subject))
        ? [key]
        : [],
    ),
  );
};
