import { Option } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  escapeXml,
  INDEX_CLOSE,
  INDEX_OPEN,
  PROTOCOL_LIMITS,
  renderDocument,
  SITEMAP_NAMESPACE,
  sitemapEntryXml,
  splitUnits,
  URLSET_CLOSE,
  URLSET_OPEN,
  urlEntryXml,
  utf8,
} from '../../../src/sitemap/document.ts';
import type { SitemapLimits } from '../../../src/sitemap/document.ts';
import { sitemapSetProblems } from '../../../src/sitemap/validate.ts';
import type { SitemapSet } from '../../../src/sitemap/validate.ts';
import { isXmlRepresentable } from '../../../src/sitemap/xml-characters.ts';
import { sitemapContext } from '../domain/fixtures.ts';

/*
 * #1728: the bytes of a sitemap, the cut into files and the independent re-read of what was produced. Pure functions: no
 * owner is involved, so these are protocol proofs and not statements about any owner's data.
 */

const BASE = 'https://obchod.cz/';
const AREA = sitemapContext().siteArea;
const WRAPPER = { close: URLSET_CLOSE, open: URLSET_OPEN };

const urlsetOf = (urls: readonly string[], lastmod?: string) =>
  renderDocument(
    WRAPPER,
    urls.map((loc) => urlEntryXml({ lastmod: Option.fromUndefinedOr(lastmod), loc })),
  );

const indexOf = (locs: readonly string[]) =>
  renderDocument({ close: INDEX_CLOSE, open: INDEX_OPEN }, locs.map(sitemapEntryXml));

const setOf = (urls: readonly string[], override: Partial<SitemapSet> = {}): SitemapSet => ({
  expected: urls,
  index: indexOf([`${BASE}p1.xml`]),
  limits: PROTOCOL_LIMITS,
  partBase: BASE,
  parts: [{ bytes: urlsetOf(urls), name: 'p1.xml' }],
  siteArea: AREA,
  ...override,
});

const urlsOf = (count: number) => Array.from({ length: count }, (_, n) => `${BASE}p/${String(n)}`);

const cut = (count: number) =>
  splitUnits(
    urlsOf(count).map((loc) => urlEntryXml({ lastmod: Option.none(), loc })),
    WRAPPER,
    { maxBytes: PROTOCOL_LIMITS.maxBytes, maxUnits: PROTOCOL_LIMITS.maxUrls },
  );

const addressOfLength = (length: number) => `${BASE}${'a'.repeat(length - BASE.length)}`;

describe('Writing the documents (#1728)', () => {
  it('escapes the five characters the protocol names', () => {
    expect(escapeXml(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f');
  });

  it('refuses text that XML 1.0 cannot carry instead of repairing it', () => {
    expect(isXmlRepresentable('plain \t\n\r \u{1F600}')).toBe(true);
    for (const text of [
      'a\u0000b',
      'a\u0008b',
      'a\u000Bb',
      'a\u000Cb',
      'a\u001Fb',
      'a\uD800b',
      'a\uDFFFb',
      'a\uFFFEb',
      'a\uFFFFb',
    ]) {
      expect(isXmlRepresentable(text)).toBe(false);
    }
    // The boundaries of the XML 1.0 `Char` production: first and last character of each allowed range.
    for (const text of ['\u0020', '\uD7FF', '\uE000', '\uFFFD', '\u{10000}', '\u{10FFFF}']) {
      expect(isXmlRepresentable(text)).toBe(true);
    }
  });

  it('writes UTF-8 with the standard namespace, an index of parts and nothing a crawler has to ignore', () => {
    const part = new TextDecoder().decode(urlsetOf([`${BASE}p/1`], '2026-12-11'));
    const index = new TextDecoder().decode(indexOf([`${BASE}p1.xml`]));
    expect(SITEMAP_NAMESPACE).toBe(['http:', '', 'www.sitemaps.org', 'schemas', 'sitemap', '0.9'].join('/'));
    expect(part).toBe(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${SITEMAP_NAMESPACE}">\n<url><loc>${BASE}p/1</loc><lastmod>2026-12-11</lastmod></url>\n</urlset>\n`,
    );
    expect(index).toBe(
      `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="${SITEMAP_NAMESPACE}">\n<sitemap><loc>${BASE}p1.xml</loc></sitemap>\n</sitemapindex>\n`,
    );
    for (const text of [part, index]) {
      expect(text).not.toMatch(/hreflang|x-default|xhtml|priority|changefreq|alternate/u);
    }
  });

  it('writes an address with an ampersand so that reading it back gives the same address', () => {
    const url = `${BASE}p?a=1&b=2`;
    const part = new TextDecoder().decode(urlsetOf([url]));
    expect(part).toContain('<loc>https://obchod.cz/p?a=1&amp;b=2</loc>');
    expect(sitemapSetProblems(setOf([url]))).toEqual([]);
  });

  it('counts bytes, not characters, against the size limit', () => {
    expect(utf8('á').byteLength).toBe(2);
    expect(utf8('\u{1F600}').byteLength).toBe(4);
  });
});

describe('Cutting into files (#1728)', () => {
  it('keeps 50,000 addresses in one file and starts a second one at 50,001, losing none', () => {
    expect(Option.map(cut(50_000), (pieces) => pieces.map((piece) => piece.length))).toEqual(Option.some([50_000]));
    const split = Option.getOrThrow(cut(50_001));
    expect(split.map((piece) => piece.length)).toEqual([50_000, 1]);
    expect(split.flat().length).toBe(50_001);
    expect(split.flat()).toEqual(urlsOf(50_001).map((loc) => urlEntryXml({ lastmod: Option.none(), loc })));
  });

  it('puts exactly 52,428,800 bytes in a file and starts a new file one byte later', () => {
    const overhead = utf8(URLSET_OPEN).byteLength + utf8(URLSET_CLOSE).byteLength;
    const unit = `${'x'.repeat(1999)}\n`;
    const room = PROTOCOL_LIMITS.maxBytes - overhead;
    const full = Array.from({ length: Math.floor(room / 2000) }, () => unit);
    const rest = room % 2000;
    const exact = rest === 0 ? full : [...full, `${'y'.repeat(rest - 1)}\n`];
    const one = Option.getOrThrow(
      splitUnits(exact, WRAPPER, { maxBytes: PROTOCOL_LIMITS.maxBytes, maxUnits: PROTOCOL_LIMITS.maxUrls }),
    );
    expect(one.length).toBe(1);
    expect(renderDocument(WRAPPER, one[0] ?? []).byteLength).toBe(PROTOCOL_LIMITS.maxBytes);
    const two = Option.getOrThrow(
      splitUnits([...exact, 'z\n'], WRAPPER, { maxBytes: PROTOCOL_LIMITS.maxBytes, maxUnits: PROTOCOL_LIMITS.maxUrls }),
    );
    expect(two.map((piece) => piece.length)).toEqual([exact.length, 1]);
    expect(two.every((piece) => renderDocument(WRAPPER, piece).byteLength <= PROTOCOL_LIMITS.maxBytes)).toBe(true);
  });

  it('refuses an entry that is larger than a whole file rather than shortening it', () => {
    expect(Option.isNone(splitUnits(['x'.repeat(200)], WRAPPER, { maxBytes: 150, maxUnits: 10 }))).toBe(true);
  });

  it('cuts in order and never reorders or repeats an entry', () => {
    const units = ['a\n', 'b\n', 'c\n', 'd\n', 'e\n'];
    expect(Option.getOrThrow(splitUnits(units, WRAPPER, { maxBytes: PROTOCOL_LIMITS.maxBytes, maxUnits: 2 }))).toEqual([
      ['a\n', 'b\n'],
      ['c\n', 'd\n'],
      ['e\n'],
    ]);
  });
});

describe('Reading the produced bytes back (#1728)', () => {
  it('accepts a set that lists exactly the eligible addresses once, under its own directory', () => {
    expect(sitemapSetProblems(setOf(urlsOf(3)))).toEqual([]);
  });

  it('accepts a loc of 2,047 characters and refuses one of 2,048', () => {
    expect(sitemapSetProblems(setOf([addressOfLength(2047)]))).toEqual([]);
    expect(sitemapSetProblems(setOf([addressOfLength(2048)])).join(' ')).toContain('not less than 2048');
  });

  it('applies the location rule to the directory the file is really served from', () => {
    const nested = 'https://obchod.cz/shop/parts/';
    const parts = (urls: readonly string[]) => ({
      index: indexOf([`${nested}p1.xml`]),
      partBase: nested,
      parts: [{ bytes: urlsetOf(urls), name: 'p1.xml' }],
    });
    const inside = ['https://obchod.cz/shop/parts/a'];
    const above = ['https://obchod.cz/shop/item'];
    expect(sitemapSetProblems(setOf(inside, parts(inside)))).toEqual([]);
    expect(sitemapSetProblems(setOf(above, parts(above))).join(' ')).toContain('not under the directory');
  });

  it('refuses another host, another scheme and an address outside the site scope', () => {
    for (const foreign of [
      'https://other.cz/p/1',
      ['http:', '', 'obchod.cz', 'p', '1'].join('/'),
      'https://obchod.cz:8443/p/1',
    ]) {
      expect(sitemapSetProblems(setOf([foreign]))).not.toEqual([]);
    }
    expect(
      sitemapSetProblems(
        setOf(['https://obchod.cz/other/p'], {
          siteArea: sitemapContext({ siteArea: { host: 'obchod.cz', pathPrefix: '/shop' } }).siteArea,
        }),
      ),
    ).not.toEqual([]);
  });

  it('refuses a document that is not exactly what D27 writes', () => {
    const good = new TextDecoder().decode(urlsetOf(urlsOf(1)));
    const broken = [
      good.replace('</url>', '<priority>1.0</priority></url>'),
      good.replace('</url>', '<xhtml:link rel="alternate" hreflang="de" href="https://obchod.cz/de/"/></url>'),
      good.replace('/p/0', '/p?a=1&b=2'),
      good.replace('</urlset>\n', ''),
      `\uFEFF${good}`,
      good.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"'),
      good.replace(SITEMAP_NAMESPACE, 'https://example.com/ns'),
      good.replace('<url>', '<url> '),
      good.replace('</url>\n', '</url>\n<url><loc></loc></url>\n'),
    ];
    for (const text of broken) {
      const problems = sitemapSetProblems(setOf(urlsOf(1), { parts: [{ bytes: utf8(text), name: 'p1.xml' }] }));
      expect(problems).not.toEqual([]);
    }
  });

  it('refuses a part without an entry between valid parts, which the splitter never produces', () => {
    const [a = '', b = ''] = urlsOf(2);
    const parts = [
      { bytes: urlsetOf([a]), name: 'p1.xml' },
      { bytes: urlsetOf([]), name: 'p2.xml' },
      { bytes: urlsetOf([b]), name: 'p3.xml' },
    ];
    const set = setOf([a, b], { index: indexOf(parts.map(({ name }) => `${BASE}${name}`)), parts });
    expect(sitemapSetProblems(set).join(' ')).toContain('p2.xml has no entry');
    expect(
      sitemapSetProblems({
        ...set,
        index: indexOf([`${BASE}p1.xml`, `${BASE}p3.xml`]),
        parts: [parts[0], parts[2]].filter((part) => part !== undefined),
      }),
    ).toEqual([]);
    // The cut itself leaves no empty piece, however the units fall at the limits.
    for (const count of [1, 2, 3, 4, 5, 6, 7]) {
      const pieces = splitUnits(
        urlsOf(count).map((loc) => urlEntryXml({ lastmod: Option.none(), loc })),
        WRAPPER,
        {
          maxBytes: PROTOCOL_LIMITS.maxBytes,
          maxUnits: 2,
        },
      );
      expect(Option.getOrElse(pieces, () => []).every((piece) => piece.length > 0)).toBe(true);
    }
  });

  it('refuses bytes that are not UTF-8', () => {
    const bytes = Uint8Array.from([...urlsetOf(urlsOf(1))].map((byte, at) => (at === 100 ? 0xff : byte)));
    expect(sitemapSetProblems(setOf(urlsOf(1), { parts: [{ bytes, name: 'p1.xml' }] }))).not.toEqual([]);
  });

  it('refuses a set that lists an address twice, one that is not eligible and one that is missing', () => {
    const [a = '', b = '', c = ''] = urlsOf(3);
    const doubled = setOf([a, b], { expected: [a, b], parts: [{ bytes: urlsetOf([a, b, a]), name: 'p1.xml' }] });
    expect(sitemapSetProblems(doubled).join(' ')).toContain('listed more than once');
    expect(sitemapSetProblems(setOf([a, b, c], { expected: [a, b] })).join(' ')).toContain('not an eligible address');
    expect(sitemapSetProblems(setOf([a, b], { expected: [a, b, c] })).join(' ')).toContain(
      'eligible but is not listed',
    );
  });

  it('refuses an index that does not list each part of the revision exactly once, or lists another file', () => {
    expect(sitemapSetProblems(setOf(urlsOf(2), { index: indexOf([`${BASE}p2.xml`]) })).join(' ')).toContain(
      'does not list its part',
    );
    expect(
      sitemapSetProblems(setOf(urlsOf(2), { index: indexOf([`${BASE}p1.xml`, `${BASE}p1.xml`]) })).join(' '),
    ).toContain('more than once');
    expect(
      sitemapSetProblems(setOf(urlsOf(2), { index: indexOf([`${BASE}p1.xml`, 'https://other.cz/p1.xml']) })).join(' '),
    ).toContain('outside the approved site scope');
  });

  it('refuses a lastmod that is not a W3C Datetime or not a real date', () => {
    for (const lastmod of ['2026-13-40', '11.12.2026', '2026-12-11T10:00:00+01:00', '']) {
      const bad = setOf(urlsOf(1), { parts: [{ bytes: urlsetOf(urlsOf(1), lastmod), name: 'p1.xml' }] });
      expect(sitemapSetProblems(bad)).not.toEqual([]);
    }
    for (const lastmod of ['2026-12-11', '2026-12-11T10:00:00Z']) {
      const good = setOf(urlsOf(1), { parts: [{ bytes: urlsetOf(urlsOf(1), lastmod), name: 'p1.xml' }] });
      expect(sitemapSetProblems(good)).toEqual([]);
    }
  });

  it('judges by the limits it is given, so a file over a limit is refused', () => {
    const tight: SitemapLimits = { ...PROTOCOL_LIMITS, maxBytes: 200, maxUrls: 2 };
    expect(sitemapSetProblems(setOf(urlsOf(3), { limits: tight })).join(' ')).toContain('more than 2');
    expect(sitemapSetProblems(setOf(urlsOf(1), { limits: { ...tight, maxBytes: 150 } })).join(' ')).toContain('bytes');
  });

  it('reads a 50,000-address file and a 50,001-address file against the count limit', () => {
    expect(sitemapSetProblems(setOf(urlsOf(50_000)))).toEqual([]);
    expect(sitemapSetProblems(setOf(urlsOf(50_001))).join(' ')).toContain('more than 50000');
  });
});
