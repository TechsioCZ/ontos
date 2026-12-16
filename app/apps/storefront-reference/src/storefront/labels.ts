import csResource from '../../locales/cs/storefront.json' with { type: 'json' };
import enResource from '../../locales/en/storefront.json' with { type: 'json' };

export type Labels = typeof enResource;

/** The languages the application has its own words for, by the primary subtag of a page's language. */
const WORDED = { cs: csResource, en: enResource } as const;

const primarySubtag = (language: string): string => language.toLowerCase().split('-')[0] ?? '';

/** Whether the application has its own words, in this language, for what a page says of itself (a path, a label). */
export const hasOwnWords = (language: string): boolean => Object.hasOwn(WORDED, primarySubtag(language));

/**
 * The application's own words for a page, by the primary subtag of the page's language: Czech, English, and for a
 * language it has no words for, English, which `hasOwnWords` tells apart so a page states nothing in them as a fact.
 */
export const labelsOf = (language: string): Labels => (primarySubtag(language) === 'cs' ? csResource : enResource);
