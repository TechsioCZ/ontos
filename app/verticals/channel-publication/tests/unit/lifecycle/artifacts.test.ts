import { expect, it } from 'effect-rstest';
import { Effect, Option } from 'effect';
import { Digest } from 'effect/crypto';

import {
  ARTIFACT_NAME_PATTERN,
  CHUNK_BYTES,
  MAX_CHUNK_BYTES,
  artifactSetProblem,
  chunksOf,
  entityTagOf,
  isPrimaryKind,
} from '../../../src/lifecycle/artifacts.ts';

const encoder = new TextEncoder();
const digestOf = Effect.fnUntraced(function* digestOf(bytes: Uint8Array) {
  return yield* (yield* Digest.Digest).digestHex(Digest.sha256, bytes);
});
const problemOf = (artifacts: Parameters<typeof artifactSetProblem>[0]) =>
  artifactSetProblem(artifacts).pipe(Effect.map(Option.getOrUndefined));
const artifact = Effect.fnUntraced(function* artifact(
  name: string,
  kind: 'FEED' | 'SITEMAP_INDEX' | 'SITEMAP_PART',
  text: string,
) {
  return { bytes: encoder.encode(text), kind, name, sha256: yield* digestOf(encoder.encode(text)) };
});

it('cuts bytes into consecutive chunks that are never larger than the database allows', () => {
  expect(CHUNK_BYTES).toBeLessThanOrEqual(MAX_CHUNK_BYTES);
  const bytes = new Uint8Array(CHUNK_BYTES * 2 + 5).map((_, index) => index % 251);
  const chunks = chunksOf(bytes);
  expect(chunks.map(({ byteLength }) => byteLength)).toEqual([CHUNK_BYTES, CHUNK_BYTES, 5]);
  expect(Uint8Array.from(chunks.flatMap((chunk) => [...chunk]))).toEqual(bytes);
  expect(chunksOf(new Uint8Array())).toEqual([]);
});

it('treats a sitemap part as the only non-primary artifact', () => {
  expect([isPrimaryKind('SITEMAP_INDEX'), isPrimaryKind('FEED'), isPrimaryKind('SITEMAP_PART')]).toEqual([
    true,
    true,
    false,
  ]);
});

it('accepts path-safe names of at most 100 characters and refuses separators and traversal', () => {
  for (const name of ['sitemap.xml', 'part-0001.xml', 'a', `a${'b'.repeat(99)}`]) {
    expect(ARTIFACT_NAME_PATTERN.test(name), name).toBe(true);
  }
  for (const name of ['', '.hidden', '../x', 'a/b', 'a b', String.raw`a\b`, 'č.xml', `a${'b'.repeat(100)}`, 'a%2fb']) {
    expect(ARTIFACT_NAME_PATTERN.test(name), name).toBe(false);
  }
});

/** An index document listing the given addresses, one entry each. */
const listing = (...locs: readonly string[]) => {
  const entries = locs.map((loc) => ['<sitemap><loc>', loc, '</loc></sitemap>'].join(''));
  return ['<sitemapindex>', ...entries, '</sitemapindex>'].join('');
};

it.layer(Digest.layerWebCrypto)((suite) => {
  suite.effect('names the first problem that keeps a set from being one revision', () =>
    Effect.gen(function* verifyProblems() {
      const index = yield* artifact(
        'sitemap.xml',
        'SITEMAP_INDEX',
        '<sitemapindex><sitemap><loc>https://shop.example/sitemaps/part-1.xml</loc></sitemap></sitemapindex>',
      );
      const part = yield* artifact('part-1.xml', 'SITEMAP_PART', '<urlset/>');
      expect(yield* problemOf([index, part])).toBeUndefined();
      expect(yield* problemOf([part])).toBe('PRIMARY_ARTIFACT_NOT_ONE');
      expect(yield* problemOf([index, { ...index, name: 'second.xml' }])).toBe('PRIMARY_ARTIFACT_NOT_ONE');
      expect(yield* problemOf([{ ...index, name: '../x' }])).toBe('ARTIFACT_NAME_INVALID');
      expect(yield* problemOf([index, { ...part, name: 'sitemap.xml' }])).toBe('ARTIFACT_NAMES_NOT_UNIQUE');
      expect(yield* problemOf([{ ...index, bytes: new Uint8Array() }])).toBe('ARTIFACT_EMPTY');
      expect(yield* problemOf([index, { ...part, sha256: index.sha256 }])).toBe('DIGEST_DOES_NOT_MATCH_BYTES');
    }),
  );

  suite.effect('refuses an index that does not list exactly the parts of the set', () =>
    Effect.gen(function* verifyIndexListing() {
      const part = (name: string) => artifact(name, 'SITEMAP_PART', '<urlset/>');
      const [one, two] = [yield* part('part-1.xml'), yield* part('part-2.xml')];
      const base = 'https://shop.example/sitemaps/';
      const indexOf = (text: string) => artifact('sitemap.xml', 'SITEMAP_INDEX', text);
      // The address may carry a query, a fragment and escaped characters; only its last path segment names the part.
      expect(
        yield* problemOf([yield* indexOf(listing(`${base}part-1.xml?v=1&amp;x=2`, `${base}part-2.xml#top`)), one, two]),
      ).toBeUndefined();
      // A part the index leaves out, a part the revision does not hold, a repeated entry and an index of no parts.
      expect(yield* problemOf([yield* indexOf(listing(`${base}part-1.xml`)), one, two])).toBe(
        'INDEX_DOES_NOT_LIST_THE_PARTS',
      );
      expect(yield* problemOf([yield* indexOf(listing(`${base}part-1.xml`, `${base}part-9.xml`)), one])).toBe(
        'INDEX_DOES_NOT_LIST_THE_PARTS',
      );
      expect(yield* problemOf([yield* indexOf(listing(`${base}part-1.xml`, `${base}part-1.xml`)), one])).toBe(
        'INDEX_DOES_NOT_LIST_THE_PARTS',
      );
      expect(yield* problemOf([yield* indexOf(listing()), one])).toBe('INDEX_DOES_NOT_LIST_THE_PARTS');
      // A feed has no parts, and a part beside a feed has nothing that lists it.
      const feed = yield* artifact('feed.xml', 'FEED', '<rss/>');
      expect(yield* problemOf([feed])).toBeUndefined();
      expect(yield* problemOf([feed, one])).toBe('INDEX_DOES_NOT_LIST_THE_PARTS');
    }),
  );

  it('binds the entity tag to the revision and to the digest of its bytes', () => {
    expect(entityTagOf('rev-1', 'abc')).toBe('"rev-1.abc"');
    expect(entityTagOf('rev-1', 'abc')).not.toBe(entityTagOf('rev-2', 'abc'));
  });
});
