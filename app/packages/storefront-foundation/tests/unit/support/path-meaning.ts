import type { NormalizedPath, StorefrontLanguage, StorefrontRouteFamily } from '@app/storefront-url-contracts';
import { NormalizedPathSchema } from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

import type { AddressLanguage, AddressProfile } from '@app/storefront-foundation/address';

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const longestSlug = 100;

const decodePath = Schema.decodeUnknownOption(NormalizedPathSchema);

/** Whether text may be the last segment of a Product, Product Category or Content path. It is written, never derived. */
const isAssignableSlug = (slug: string): boolean => slug.length <= longestSlug && slugPattern.test(slug);

type AddressPathMeaning =
  | { readonly kind: 'HOMEPAGE'; readonly language: AddressLanguage }
  | {
      readonly kind: Exclude<StorefrontRouteFamily, 'HOMEPAGE'>;
      readonly language: AddressLanguage;
      readonly slug: string;
    };

/**
 * What a path is under a profile. `RESERVED` is a path no slug may take: a system path, the root without a default
 * route, or a namespace root. `INVALID` is a path that is none of the fixed shapes.
 */
type PathClassification =
  | { readonly outcome: 'INVALID' }
  | { readonly meaning: AddressPathMeaning; readonly outcome: 'MEANING' }
  | { readonly outcome: 'RESERVED' };

const isReserved = (path: string, reservedPaths: readonly string[]): boolean =>
  reservedPaths.some((reserved) => path === reserved || path.startsWith(`${reserved}/`));

const languageOf = (
  profile: AddressProfile,
  segments: readonly string[],
): { readonly language: AddressLanguage; readonly rest: readonly string[] } | undefined => {
  const [first, ...rest] = segments;
  const prefixed = profile.languages.find(({ urlSegment }) => urlSegment !== undefined && urlSegment === first);
  if (prefixed !== undefined) {
    return { language: prefixed, rest };
  }
  const bare = profile.languages.find(({ urlSegment }) => urlSegment === undefined);
  return bare === undefined ? undefined : { language: bare, rest: segments };
};

const kindOfNamespace = (language: AddressLanguage, name: string): AddressPathMeaning['kind'] | undefined => {
  const { content, product, productCategory } = language.namespaces;
  if (name === product) {
    return 'PRODUCT';
  }
  if (name === productCategory) {
    return 'PRODUCT_CATEGORY';
  }
  return name === content ? 'CONTENT' : undefined;
};

export const classifyPath = (profile: AddressProfile, path: NormalizedPath): PathClassification => {
  if (isReserved(path, profile.reservedPaths)) {
    return { outcome: 'RESERVED' };
  }
  const segments = path === '/' ? [] : path.slice(1).split('/');
  const found = languageOf(profile, segments);
  if (found === undefined) {
    return segments.length === 0 ? { outcome: 'RESERVED' } : { outcome: 'INVALID' };
  }
  const { language, rest } = found;
  const [namespace, slug, ...extra] = rest;
  if (namespace === undefined) {
    return { meaning: { kind: 'HOMEPAGE', language }, outcome: 'MEANING' };
  }
  const kind = kindOfNamespace(language, namespace);
  if (kind === undefined || extra.length > 0) {
    return { outcome: 'INVALID' };
  }
  if (slug === undefined) {
    return { outcome: 'RESERVED' };
  }
  return isAssignableSlug(slug) ? { meaning: { kind, language, slug }, outcome: 'MEANING' } : { outcome: 'INVALID' };
};

const AssignmentPathCheckSchema = Schema.Literals(['LANGUAGE_UNSUPPORTED', 'OK', 'PATH_INVALID', 'PATH_RESERVED']);
type AssignmentPathCheck = typeof AssignmentPathCheckSchema.Type;

/**
 * Whether a path may be given to a target of a family in a language: the path must fit the family's own namespace in
 * that language. The same text under two families is two paths, so the families never collide on a slug alone.
 */
export const checkAssignmentPath = (
  profile: AddressProfile,
  assignment: {
    readonly family: StorefrontRouteFamily;
    readonly language: StorefrontLanguage;
    readonly path: NormalizedPath;
  },
): AssignmentPathCheck => {
  if (!profile.languages.some(({ language }) => language === assignment.language)) {
    return 'LANGUAGE_UNSUPPORTED';
  }
  const classified = classifyPath(profile, assignment.path);
  if (classified.outcome === 'RESERVED') {
    return 'PATH_RESERVED';
  }
  return classified.outcome === 'MEANING' &&
    classified.meaning.language.language === assignment.language &&
    classified.meaning.kind === assignment.family
    ? 'OK'
    : 'PATH_INVALID';
};

/**
 * The path a slug has in a family and language, for a caller that writes the slug itself. It never turns a name, a SKU
 * or a use key into a slug: an unusable slug has no path.
 */
export const pathOfSlug = (
  profile: AddressProfile,
  assignment: {
    readonly family: Exclude<StorefrontRouteFamily, 'HOMEPAGE'>;
    readonly language: StorefrontLanguage;
    readonly slug: string;
  },
): Option.Option<NormalizedPath> => {
  const language = profile.languages.find((entry) => entry.language === assignment.language);
  if (language === undefined || !isAssignableSlug(assignment.slug)) {
    return Option.none();
  }
  const { content, product, productCategory } = language.namespaces;
  const namespace = { CONTENT: content, PRODUCT: product, PRODUCT_CATEGORY: productCategory }[assignment.family];
  const prefix = language.urlSegment === undefined ? '' : `/${language.urlSegment}`;
  return decodePath(`${prefix}/${namespace}/${assignment.slug}`);
};

/** The path of a language's homepage: its prefix, or the root of a language without one. */
export const homepagePath = (profile: AddressProfile, language: StorefrontLanguage): Option.Option<NormalizedPath> => {
  const found = profile.languages.find((entry) => entry.language === language);
  return found === undefined
    ? Option.none()
    : decodePath(found.urlSegment === undefined ? '/' : `/${found.urlSegment}`);
};
