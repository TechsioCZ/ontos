import { Schema } from 'effect';

const normalizedPath = /^(?:\/|(?:\/(?!\.{1,2}(?:\/|$))[^\s\p{Cc}#/?\\]+)+)$/u;

const percentSign = /%(?<code>[0-9A-F]{2})?/gu;
const escapeRun = /(?:%[0-9A-F]{2})+/gu;
const unreserved = /^[A-Za-z0-9._~-]$/u;

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const encoder = new TextEncoder();

/** Whether a run of escapes spells valid UTF-8: invalid bytes decode to a replacement, so they do not round-trip. */
const isUtf8Run = (run: string): boolean => {
  const bytes = Uint8Array.from(run.split('%').slice(1), (code) => Number.parseInt(code, 16));
  const reencoded = encoder.encode(decoder.decode(bytes));
  return reencoded.length === bytes.length && reencoded.every((byte, index) => byte === bytes[index]);
};

/**
 * Whether the path is spelled the one way: as a URL serializes it, with upper-case escapes and none of a character
 * that needs no escape.
 */
const hasOneSpelling = (path: string): boolean =>
  URL.canParse(`http://path.invalid${path}`) &&
  new URL(`http://path.invalid${path}`).pathname === path &&
  [...path.matchAll(percentSign)].every(({ groups }) => {
    const code = groups?.['code'];
    return code !== undefined && !unreserved.test(String.fromCodePoint(Number.parseInt(code, 16)));
  }) &&
  [...path.matchAll(escapeRun)].every(([run]) => isUtf8Run(run));

/**
 * A path already normalized by its producer: ASCII with percent-encoding as RFC 3986 normalizes it and every escape
 * run valid UTF-8, no query, fragment, empty or dot segment, and no trailing slash except the root. Slug and case rules
 * belong to the producer; equality is exact string equality.
 */
export const NormalizedPathSchema = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(normalizedPath),
  Schema.makeFilter((path) => (hasOneSpelling(path) ? undefined : 'Expected a normalized path')),
).pipe(Schema.brand('StorefrontNormalizedPath'));
export type NormalizedPath = typeof NormalizedPathSchema.Type;

const isLoopback = (hostname: string): boolean => hostname === 'localhost' || hostname.endsWith('.localhost');

const isPublicUrl = (value: string): boolean => {
  if (!URL.canParse(value)) {
    return false;
  }
  const { hostname, href, password, protocol, username } = new URL(value);
  const secure = protocol === 'https:' || (protocol === 'http:' && isLoopback(hostname));
  // An empty fragment or query survives serialization, so each is looked for in the value itself.
  const bare = !value.includes('#') && !value.endsWith('?');
  return secure && bare && href === value && username === '' && password === '';
};

/** An absolute URL in its canonical serialization: `https` (`http` only for localhost), no user info or fragment. */
export const PublicUrlSchema = Schema.String.check(
  Schema.isMaxLength(4096),
  Schema.makeFilter((value) => (isPublicUrl(value) ? undefined : 'Expected a canonical public storefront URL')),
).pipe(Schema.brand('StorefrontPublicUrl'));
export type PublicUrl = typeof PublicUrlSchema.Type;

const isCanonicalPublicUrl = (value: string): boolean =>
  !value.includes('?') && Schema.is(NormalizedPathSchema)(new URL(value).pathname);

/**
 * The one URL a page is known by: a public URL with no query and a path spelled as a `NormalizedPath`. A Variant deep
 * link or a URL with measurement parameters is a `PublicUrl`, never this.
 */
export const CanonicalPublicUrlSchema = PublicUrlSchema.check(
  Schema.makeFilter((value) => (isCanonicalPublicUrl(value) ? undefined : 'Expected a canonical public page URL')),
).pipe(Schema.brand('StorefrontCanonicalPublicUrl'));
export type CanonicalPublicUrl = typeof CanonicalPublicUrlSchema.Type;
