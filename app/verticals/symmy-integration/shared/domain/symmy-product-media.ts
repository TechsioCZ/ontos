import { Schema } from 'effect';

/** The most images one product names, and the longest URL of one. */
export const SYMMY_PRODUCT_MAX_IMAGES = 20;
export const SYMMY_PRODUCT_IMAGE_URL_LENGTH = 500;
/** The most URL prefixes a route allows images to be fetched from. */
const SYMMY_MAX_IMAGE_SOURCES = 8;

const parsedHttps = (value: string): URL | undefined => {
  const url = URL.parse(value);
  return url !== null && url.protocol === 'https:' && url.username === '' && url.password === '' ? url : undefined;
};

/** One image of a product as the ERP names it: an absolute `https` URL with no credential in it. */
export const SymmyProductImageUrlSchema = Schema.String.check(
  Schema.isMaxLength(SYMMY_PRODUCT_IMAGE_URL_LENGTH),
  Schema.makeFilter<string>((value) => parsedHttps(value) !== undefined || 'An image is an absolute https URL'),
);

/** The images of one product, in display order. */
export const SymmyProductImagesSchema = Schema.Array(SymmyProductImageUrlSchema).check(
  Schema.isMaxLength(SYMMY_PRODUCT_MAX_IMAGES),
  Schema.makeFilter((urls) => new Set(urls).size === urls.length || 'A product names each image once'),
);

/**
 * A URL prefix a route allows: `https`, one exact host and a path that ends with a slash, so a prefix can never be a
 * part of another host name or of another directory name.
 */
export const SymmyImageSourcePrefixSchema = Schema.String.check(
  Schema.isMaxLength(SYMMY_PRODUCT_IMAGE_URL_LENGTH),
  Schema.makeFilter<string>((value) => {
    const url = parsedHttps(value);
    return (
      (url !== undefined && url.search === '' && url.hash === '' && url.href === value && value.endsWith('/')) ||
      'An image source is a normalized https URL ending with a slash, without query or credential'
    );
  }),
);

export const SymmyImageSourcesSchema = Schema.NonEmptyArray(SymmyImageSourcePrefixSchema).check(
  Schema.isMaxLength(SYMMY_MAX_IMAGE_SOURCES),
  Schema.makeFilter((prefixes) => new Set(prefixes).size === prefixes.length || 'Image sources must be distinct'),
);

/** A server that decodes these would read another path than the one compared with the prefix. */
const encodedSeparator = /%2f|%5c/iu;

/**
 * Whether a URL may be fetched: its normalized form has the exact origin of a prefix and a path below the prefix's
 * path. Dot segments are resolved by the URL parser before the comparison.
 */
export const isAllowedSymmyImageUrl = (value: string, prefixes: readonly string[]): boolean => {
  const url = parsedHttps(value);
  return (
    url !== undefined &&
    !encodedSeparator.test(url.pathname) &&
    prefixes.some((prefix) => {
      const allowed = parsedHttps(prefix);
      return allowed !== undefined && url.origin === allowed.origin && url.pathname.startsWith(allowed.pathname);
    })
  );
};

const effectKey = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u));

/**
 * Makes the gallery of one product equal the images it names, in their order: images Core Media does not hold yet are
 * fetched and uploaded, then the Catalog assignments are changed to match. One effect per product, so a full list of
 * images fits the thirty-two effects of an item.
 */
export const SymmyProductMediaIntentSchema = Schema.TaggedStruct('CatalogProductGallery', {
  /** The URLs the route allows, in display order. Empty only when the product is to hold no gallery image. */
  images: SymmyProductImagesSchema,
  /** The product create or binding effect of the same job, whose receipt names the Product. */
  parent: Schema.Struct({
    effectKey: effectKey.pipe(Schema.brand('SymmyExecutionEffectKey')),
    itemKey: effectKey.pipe(Schema.brand('SymmyExecutionItemKey')),
  }),
  /** The prefixes of the route when the request was admitted; the fetch checks them again. */
  sources: Schema.Array(SymmyImageSourcePrefixSchema).check(Schema.isMaxLength(SYMMY_MAX_IMAGE_SOURCES)),
});
export type SymmyProductMediaIntent = typeof SymmyProductMediaIntentSchema.Type;
