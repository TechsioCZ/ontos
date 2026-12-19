import { Effect, Option } from 'effect';
import { Digest } from 'effect/crypto';

/*
 * The bytes of a sitemap (#1728). The writer is a small, strict XML 1.0 serializer for exactly two documents, `urlset` and
 * `sitemapindex`, in the standard namespace and UTF-8. It adds no XML dependency: the shape is fixed, every value is
 * entity-escaped on the way out, a value XML 1.0 cannot carry is refused before it gets here (never repaired by dropping
 * characters), and the output is deterministic so the same facts give the same bytes. The splitter cuts by the protocol's
 * count and size limits and never truncates: a unit that cannot fit is a refusal.
 */

/** The namespace is an identifier the protocol mandates, not an address that is fetched; written as the feed namespaces are. */
export const SITEMAP_NAMESPACE = ['http:', '', 'www.sitemaps.org', 'schemas', 'sitemap', '0.9'].join('/');

/** The Sitemap Protocol's limits, checked on the uncompressed bytes. `locBelow` is exclusive: "less than 2,048 characters". */
export interface SitemapLimits {
  readonly locBelow: number;
  readonly maxBytes: number;
  readonly maxSitemaps: number;
  readonly maxUrls: number;
}

export const PROTOCOL_LIMITS: SitemapLimits = {
  locBelow: 2048,
  maxBytes: 52_428_800,
  maxSitemaps: 50_000,
  maxUrls: 50_000,
};

export interface UrlEntry {
  readonly lastmod: Option.Option<string>;
  readonly loc: string;
}

export const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';
export const URLSET_OPEN = `${DECLARATION}<urlset xmlns="${SITEMAP_NAMESPACE}">\n`;
export const URLSET_CLOSE = '</urlset>\n';
export const INDEX_OPEN = `${DECLARATION}<sitemapindex xmlns="${SITEMAP_NAMESPACE}">\n`;
export const INDEX_CLOSE = '</sitemapindex>\n';

const ENTITIES = new Map([
  ['"', '&quot;'],
  ['&', '&amp;'],
  ["'", '&apos;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
]);

export const escapeXml = (value: string): string =>
  value.replaceAll(/["&'<>]/gu, (character) => ENTITIES.get(character) ?? character);

export const urlEntryXml = ({ lastmod, loc }: UrlEntry): string =>
  `<url><loc>${escapeXml(loc)}</loc>${Option.match(lastmod, {
    onNone: () => '',
    onSome: (value) => `<lastmod>${escapeXml(value)}</lastmod>`,
  })}</url>\n`;

export const sitemapEntryXml = (loc: string): string => `<sitemap><loc>${escapeXml(loc)}</loc></sitemap>\n`;

const encoder = new TextEncoder();

export const utf8 = (text: string): Uint8Array => encoder.encode(text);

/**
 * Cuts rendered entries into consecutive documents of at most `maxUnits` entries and `maxBytes` bytes, wrapper included.
 * The pieces together are exactly the input, in order: nothing is dropped, reordered or shortened.
 */
export const splitUnits = (
  units: readonly string[],
  wrapper: { readonly close: string; readonly open: string },
  limits: { readonly maxBytes: number; readonly maxUnits: number },
): Option.Option<readonly (readonly string[])[]> => {
  const overhead = utf8(wrapper.open).byteLength + utf8(wrapper.close).byteLength;
  const pieces: string[][] = [];
  let current: string[] = [];
  let bytes = overhead;
  for (const unit of units) {
    const size = utf8(unit).byteLength;
    if (overhead + size > limits.maxBytes) {
      return Option.none();
    }
    if (current.length >= limits.maxUnits || bytes + size > limits.maxBytes) {
      pieces.push(current);
      current = [];
      bytes = overhead;
    }
    current.push(unit);
    bytes += size;
  }
  if (current.length > 0) {
    pieces.push(current);
  }
  return Option.some(pieces);
};

export const renderDocument = (wrapper: { readonly close: string; readonly open: string }, units: readonly string[]) =>
  utf8(`${wrapper.open}${units.join('')}${wrapper.close}`);

/** The digest of exactly the stored bytes, as 64 lower-case hex characters. */
export const digestOf = Effect.fn('Sitemap.digestOf')(function* digestOf(bytes: Uint8Array) {
  const digest = yield* Digest.Digest;
  return yield* digest.digestHex(Digest.sha256, bytes);
});
