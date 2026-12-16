import type { NormalizedHost } from '@app/storefront-url-contracts';
import { NormalizedPathSchema } from '@app/storefront-url-contracts';
import { Schema } from 'effect';

import { isLanguageTag } from '@app/storefront-registry-contracts/storefront-host';
import type { StorefrontDeploymentProfile } from './profile.ts';

interface ServedLanguage {
  readonly catalogLocale: string;
  readonly language: string;
  /** Whether the request is on the host the deployment states as this language's preferred one. */
  readonly onPreferredHost: boolean;
  readonly preferredHost: NormalizedHost;
}

export type LanguageResolution =
  | (ServedLanguage & {
      readonly outcome: 'LANGUAGE_RESOLVED';
      /** The path below the language: its segment taken off. */
      readonly remainingPath: string;
      /** `DEFAULT_ROUTE` identifies the language with approved unprefixed paths. */
      readonly routing: 'DEFAULT_ROUTE' | 'PREFIXED';
      readonly urlSegment?: string;
    })
  /**
   * The language of the default route, asked for by its own tag (`/cs/produkty`). That tag is not an
   * approved form there: the address of the page is `canonicalPath`. It is its own outcome, not a field of a resolved
   * one, so that a consumer must decide what to do with the second address (B1 and B2 decide the redirect) and cannot
   * serve both by reading only `LANGUAGE_RESOLVED`.
   */
  | (ServedLanguage & {
      readonly canonicalPath: string;
      readonly outcome: 'LANGUAGE_PREFIX_REDUNDANT';
      readonly redundantPrefix: string;
    })
  | { readonly outcome: 'UNSUPPORTED_LANGUAGE'; readonly requested: string }
  | { readonly outcome: 'LANGUAGE_REQUIRED' }
  | { readonly outcome: 'NOT_LANGUAGE_SCOPED' };

export type LanguageDeclaration = Pick<StorefrontDeploymentProfile, 'languages' | 'reservedPaths'>;

const isReserved = (reservedPaths: readonly string[], path: string): boolean =>
  reservedPaths.some((reserved) => path === reserved || path.startsWith(`${reserved}/`));

const firstSegment = (path: string): string | undefined => (path.startsWith('/') ? path.split('/')[1] : undefined);

const remaining = (path: string, segment: string): string => {
  const rest = path.slice(segment.length + 1);
  return rest === '' ? '/' : rest;
};

type Entry = StorefrontDeploymentProfile['languages'][number];

const served = (entry: Entry, host: NormalizedHost): ServedLanguage => ({
  catalogLocale: entry.catalogLocale,
  language: entry.language,
  onPreferredHost: entry.preferredHost === host,
  preferredHost: entry.preferredHost,
});

const resolved = (
  entry: Entry,
  host: NormalizedHost,
  remainingPath: string,
  routing: 'DEFAULT_ROUTE' | 'PREFIXED',
): LanguageResolution => {
  const resolution = { ...served(entry, host), outcome: 'LANGUAGE_RESOLVED', remainingPath, routing } as const;
  return entry.urlSegment === undefined ? resolution : { ...resolution, urlSegment: entry.urlSegment };
};

const claimedFirstSegments = (languages: LanguageDeclaration['languages']): ReadonlySet<string> =>
  new Set(languages.flatMap(({ namespaces }) => Object.values(namespaces)));

const configuredSubtags = (languages: LanguageDeclaration['languages']): ReadonlySet<string> =>
  new Set(languages.map(({ language }) => (language.split('-')[0] ?? language).toLowerCase()));

/**
 * The language a path asks for, from the deployment's own profile. Only the first path segment is read.
 *
 * One rule classifies that segment on every kind of application. It is a language request when it is exactly a
 * configured URL segment, or a language tag of the shape `language[-script][-region]` with a known language subtag
 * (`isLanguageTag`), in any case; every other first segment is a content path and is never guessed to be a language,
 * so `/tv`, `/pc-hry` and `/faq` are content wherever the path carries no language, and `LANGUAGE_REQUIRED` where it
 * must. A tag of a language the application does not serve is named (`UNSUPPORTED_LANGUAGE`), and nothing replaces it
 * by the first, the nearest or the most used language. A first segment that a path namespace claims is content.
 * The one language of a default route may also be asked for by its own exact tag (`LANGUAGE_PREFIX_REDUNDANT`); any
 * other spelling of it is unsupported. The browser's language, the visitor's address and the host never choose a
 * language; the host only decides whether the request is on the preferred one.
 */
export const resolveLanguage = (
  declaration: LanguageDeclaration,
  request: { readonly host: NormalizedHost; readonly path: string },
): LanguageResolution => {
  const { languages, reservedPaths } = declaration;
  const { host, path } = request;
  if (isReserved(reservedPaths, path)) {
    return { outcome: 'NOT_LANGUAGE_SCOPED' };
  }
  const segment = firstSegment(path);
  const prefixed = languages.find((entry) => entry.urlSegment !== undefined && entry.urlSegment === segment);
  if (prefixed !== undefined && segment !== undefined) {
    return resolved(prefixed, host, remaining(path, segment), 'PREFIXED');
  }
  const defaultRoute = languages.find(({ urlSegment }) => urlSegment === undefined);
  if (
    segment !== undefined &&
    isLanguageTag(segment, configuredSubtags(languages)) &&
    !claimedFirstSegments(languages).has(segment)
  ) {
    const canonicalPath = remaining(path, segment);
    // The canonical path is a redirect target, so it must be one spelling of a path on this host: a remainder such as
    // `//evil.example`, `/\\evil.example` or `/x/` is refused instead of being handed to a consumer's Location.
    const next = firstSegment(canonicalPath);
    return defaultRoute !== undefined &&
      segment === defaultRoute.language &&
      !languages.some(({ urlSegment }) => urlSegment !== undefined && urlSegment === next) &&
      Schema.is(NormalizedPathSchema)(canonicalPath)
      ? {
          ...served(defaultRoute, host),
          canonicalPath,
          outcome: 'LANGUAGE_PREFIX_REDUNDANT',
          redundantPrefix: segment,
        }
      : { outcome: 'UNSUPPORTED_LANGUAGE', requested: segment };
  }
  return defaultRoute !== undefined && path.startsWith('/')
    ? resolved(defaultRoute, host, path, 'DEFAULT_ROUTE')
    : { outcome: 'LANGUAGE_REQUIRED' };
};
