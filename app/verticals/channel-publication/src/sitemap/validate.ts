import { DateTime, Option } from 'effect';

import type { SiteArea } from '../domain/context.ts';
import { INDEX_CLOSE, INDEX_OPEN, URLSET_CLOSE, URLSET_OPEN } from './document.ts';
import type { SitemapLimits } from './document.ts';
import { isUnderPartBase, isWithinSiteArea } from './scope.ts';
import { isXmlRepresentable } from './xml-characters.ts';

/*
 * The independent check of produced sitemap bytes (#1728). It does not look at the model the bytes were written from: it
 * decodes the bytes as UTF-8, re-reads them with a strict grammar of the only two documents D27 writes, and judges what
 * it read against the protocol's limits and the location rule. A document the grammar cannot consume to its last byte is
 * invalid, so an unescaped character, a stray element (`xhtml:link` for hreflang, `priority`, `changefreq`) or a
 * truncated tail cannot pass. It is a conformance check against the protocol, not a replacement for a schema validator,
 * which the tests also run against the official XSDs.
 */

export interface PartDocument {
  readonly bytes: Uint8Array;
  readonly name: string;
}

export interface SitemapSet {
  /** The URLs the eligible set consists of: the parts must list exactly these, each once. */
  readonly expected: readonly string[];
  readonly index: Uint8Array;
  readonly limits: SitemapLimits;
  /** The public directory the parts are served from; the index lists `partBase + name`. */
  readonly partBase: string;
  readonly parts: readonly PartDocument[];
  readonly siteArea: SiteArea;
}

/** What one document says, read back from its bytes. */
interface ReadDocument {
  readonly entries: readonly { readonly lastmod: Option.Option<string>; readonly loc: string }[];
  readonly problems: readonly string[];
}

const TEXT = String.raw`[^<>&]*(?:&(?:amp|lt|gt|quot|apos);[^<>&]*)*`;
const LASTMOD = String.raw`<lastmod>(${TEXT})</lastmod>`;
const URL_ENTRY = new RegExp(String.raw`<url><loc>(${TEXT})</loc>(?:${LASTMOD})?</url>\n`, 'gu');
const SITEMAP_ENTRY = new RegExp(String.raw`<sitemap><loc>(${TEXT})</loc></sitemap>\n`, 'gu');
const LASTMOD_FORMAT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}Z)?$/u;
const ENTITY = /&(?<name>amp|lt|gt|quot|apos);/gu;

const ENTITY_VALUES = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['gt', '>'],
  ['lt', '<'],
  ['quot', '"'],
]);

const unescapeXml = (text: string): string =>
  text.replaceAll(ENTITY, (_match, name: string) => ENTITY_VALUES.get(name) ?? '');

/** The first `problems` of a long list, so a failure message stays readable. */
const SHOWN_PROBLEMS = 10;

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const decode = (bytes: Uint8Array): string | undefined => {
  try {
    return decoder.decode(bytes);
  } catch {
    return undefined;
  }
};

/** The matches follow each other from the first byte to the last: nothing between them, before them or after them. */
const consumes = (matches: readonly RegExpExecArray[] | readonly RegExpMatchArray[], length: number): boolean => {
  let offset = 0;
  for (const match of matches) {
    if (match.index !== offset) {
      return false;
    }
    offset += match[0].length;
  }
  return offset === length;
};

const readDocument = (
  bytes: Uint8Array,
  wrapper: { readonly close: string; readonly open: string },
  entry: RegExp,
  limit: number,
  name: string,
): ReadDocument => {
  const text = decode(bytes);
  if (text === undefined) {
    return { entries: [], problems: [`${name} is not valid UTF-8`] };
  }
  if (!text.startsWith(wrapper.open) || !text.endsWith(wrapper.close)) {
    return { entries: [], problems: [`${name} does not have the expected declaration, root element and namespace`] };
  }
  const body = text.slice(wrapper.open.length, text.length - wrapper.close.length);
  const matches = [...body.matchAll(entry)];
  if (!consumes(matches, body.length)) {
    return { entries: [], problems: [`${name} has content outside the expected entries`] };
  }
  if (matches.length === 0) {
    return { entries: [], problems: [`${name} has no entry`] };
  }
  if (matches.length > limit) {
    return { entries: [], problems: [`${name} has ${String(matches.length)} entries, more than ${String(limit)}`] };
  }
  return {
    entries: matches.map((match) => ({
      lastmod: Option.fromNullishOr(match[2]).pipe(Option.map(unescapeXml)),
      loc: unescapeXml(match[1] ?? ''),
    })),
    problems: [],
  };
};

const lastmodProblem = (lastmod: string): string | undefined =>
  LASTMOD_FORMAT.test(lastmod) && Option.isSome(DateTime.make(lastmod))
    ? undefined
    : `lastmod "${lastmod}" is not a W3C Datetime`;

const locProblem = (loc: string, limits: SitemapLimits, siteArea: SiteArea, partBase: string): string | undefined => {
  if (loc.length >= limits.locBelow) {
    return `a loc has ${String(loc.length)} characters, not less than ${String(limits.locBelow)}`;
  }
  if (!isXmlRepresentable(loc)) {
    return `a loc has a character XML 1.0 cannot carry: ${loc.slice(0, 80)}`;
  }
  if (URL.parse(loc)?.href !== loc) {
    return `a loc is not an absolute address in canonical form: ${loc}`;
  }
  if (!isWithinSiteArea(loc, siteArea)) {
    return `a loc is outside the approved site scope: ${loc}`;
  }
  return isUnderPartBase(loc, partBase) ? undefined : `a loc is not under the directory of its sitemap file: ${loc}`;
};

const duplicates = (values: readonly string[]): readonly string[] => {
  const seen = new Set<string>();
  return values.filter((value) => (seen.has(value) ? true : (seen.add(value), false)));
};

const partProblems = (set: SitemapSet, part: PartDocument): ReadDocument => {
  const read = readDocument(
    part.bytes,
    { close: URLSET_CLOSE, open: URLSET_OPEN },
    URL_ENTRY,
    set.limits.maxUrls,
    part.name,
  );
  const sizeProblems =
    part.bytes.byteLength > set.limits.maxBytes
      ? [`${part.name} has ${String(part.bytes.byteLength)} bytes, more than ${String(set.limits.maxBytes)}`]
      : [];
  const entryProblems = read.entries.flatMap(({ lastmod, loc }) =>
    [
      locProblem(loc, set.limits, set.siteArea, set.partBase),
      lastmod.pipe(
        Option.map((value) => lastmodProblem(value)),
        Option.getOrUndefined,
      ),
    ].filter((problem) => problem !== undefined),
  );
  return { entries: read.entries, problems: [...read.problems, ...sizeProblems, ...entryProblems] };
};

const indexProblems = (set: SitemapSet): readonly string[] => {
  const read = readDocument(
    set.index,
    { close: INDEX_CLOSE, open: INDEX_OPEN },
    SITEMAP_ENTRY,
    set.limits.maxSitemaps,
    'the index',
  );
  const sizeProblems =
    set.index.byteLength > set.limits.maxBytes
      ? [`the index has ${String(set.index.byteLength)} bytes, more than ${String(set.limits.maxBytes)}`]
      : [];
  const listed = read.entries.map(({ loc }) => loc);
  const served = set.parts.map(({ name }) => `${set.partBase}${name}`);
  const listedSet = new Set(listed);
  const servedSet = new Set(served);
  const unlisted = served.filter((loc) => !listedSet.has(loc));
  const unknown = listed.filter((loc) => !servedSet.has(loc));
  const repeated = duplicates(listed);
  const outside = listed.filter((loc) => !isWithinSiteArea(loc, set.siteArea) || loc.length >= set.limits.locBelow);
  return [
    ...read.problems,
    ...sizeProblems,
    ...unlisted.map((loc) => `the index does not list its part ${loc}`),
    ...unknown.map((loc) => `the index lists ${loc}, which is not a part of this revision`),
    ...repeated.map((loc) => `the index lists ${loc} more than once`),
    ...outside.map((loc) => `the index lists ${loc} outside the approved site scope`),
  ];
};

/**
 * Every way the produced set departs from the protocol and from the eligible set it was built for. Empty exactly when the
 * set is valid: the same addresses, each once, in documents within the limits, all under their own directory.
 */
export const sitemapSetProblems = (set: SitemapSet): readonly string[] => {
  const parts = set.parts.map((part) => partProblems(set, part));
  const listed = parts.flatMap(({ entries }) => entries.map(({ loc }) => loc));
  const expected = new Set(set.expected);
  const found = new Set(listed);
  const shortfalls = [
    ...indexProblems(set),
    ...parts.flatMap((part) => part.problems),
    ...duplicates(listed).map((loc) => `${loc} is listed more than once`),
    ...listed.flatMap((loc) => (expected.has(loc) ? [] : [`${loc} is listed but is not an eligible address`])),
    ...set.expected.flatMap((loc) => (found.has(loc) ? [] : [`${loc} is eligible but is not listed`])),
    ...duplicates(set.parts.map(({ name }) => name)).map((name) => `the part name ${name} is used twice`),
  ];
  return shortfalls.slice(0, SHOWN_PROBLEMS);
};
