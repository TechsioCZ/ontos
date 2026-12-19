import { DateTime, Effect, Layer } from 'effect';
import { Digest } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';

import { GenerationAttemptIdSchema, PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { buildSitemapWith } from '../../../src/sitemap/build.ts';
import { PROTOCOL_LIMITS, SITEMAP_NAMESPACE } from '../../../src/sitemap/document.ts';
import {
  contentPage,
  homepage,
  keyOf,
  sitemapChangePort,
  sitemapLocationPort,
  sitemapWorldPorts,
  uuid,
} from '../../support/sitemap-world.fixture.ts';
import type { SitemapLimits } from '../../../src/sitemap/document.ts';
import {
  PINNED_SCHEMAS,
  schemaPinBroken,
  schemaProblem,
  schemasAvailable,
  validateAgainstSchema,
} from '../../support/sitemap-xsd.ts';
import { epoch, invalidations, sitemapContext, target, version } from '../domain/fixtures.ts';

/*
 * #1728: real generated files against the official schemas. The repository vendors no schema: the two XSDs are fetched
 * from sitemaps.org when the test module loads and pinned by SHA-256 (a changed file fails the tests with a message).
 * Without `xmllint`, `curl` or a network the tests are NOT_RUN, in CI too: skipped, with the reason on standard error.
 * A skipped test is never a pass, and the evidence file says which it was.
 */

const BASE = 'https://obchod.cz';

const requestOf = () => ({
  activationEpoch: epoch(1),
  attemptId: GenerationAttemptIdSchema.make(uuid(1)),
  configurationVersion: version(1),
  context: sitemapContext(),
  invalidationSequenceSeen: invalidations(0),
  targetId: target,
  tenantId: PublicationTenantIdSchema.make('99999999-9999-4999-8999-999999999999'),
});

const generate = (
  state: Parameters<typeof sitemapWorldPorts>[0],
  changes: Parameters<typeof sitemapChangePort>[0],
  limits: SitemapLimits,
) =>
  buildSitemapWith(limits)(requestOf()).pipe(
    Effect.provide(
      Layer.mergeAll(
        sitemapWorldPorts(state),
        sitemapChangePort(changes),
        sitemapLocationPort(`${BASE}/`),
        Digest.layerWebCrypto,
      ),
    ),
  );

/** One homepage and `count` Content pages, some with an apostrophe or an ampersand in the address. */
const site = (count: number) => {
  const pages = Array.from({ length: count }, (_, n) => ({ language: 'cs', route: contentPage(200 + n) }));
  const address = (n: number) => {
    if (n % 1000 === 0) {
      return `${BASE}/q's?a=${String(n)}&b=2`;
    }
    return `${BASE}/page-${String(n)}`;
  };
  return {
    content: pages,
    inventory: [
      { language: 'cs', route: homepage, url: `${BASE}/` },
      ...pages.map(({ route }, n) => ({ language: 'cs', route, url: address(n) })),
    ],
    pages,
    scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
  };
};

const verdictsOf = (
  artifacts: readonly { readonly bytes: Uint8Array; readonly kind: string; readonly name: string }[],
) =>
  artifacts.map((artifact) => ({
    name: artifact.name,
    ok: validateAgainstSchema(artifact.kind === 'SITEMAP_INDEX' ? 'siteindex' : 'sitemap', artifact.bytes).ok,
  }));

const urlsetOf = (entry: string) =>
  new TextEncoder().encode(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${SITEMAP_NAMESPACE}">\n${entry}\n</urlset>\n`,
  );

describe('The official schemas (#1728)', () => {
  it('is pinned to the two schemas, and a served file that no longer matches its pin fails', () => {
    expect(Object.keys(PINNED_SCHEMAS)).toEqual(['siteindex.xsd', 'sitemap.xsd']);
    expect(schemaPinBroken ? schemaProblem : '').toBe('');
  });

  it.effect.skipIf(!schemasAvailable)('accepts every index and part of a small set cut into three parts', () =>
    Effect.gen(function* accepted() {
      expect(schemaProblem).toBe('');
      const state = site(6);
      const changes = new Map([
        [
          keyOf(homepage, 'cs'),
          { modifiedAt: DateTime.makeUnsafe('2026-12-01T08:30:00Z'), precision: 'DATETIME' as const },
        ],
        [
          keyOf(state.pages[1]?.route ?? homepage, 'cs'),
          { modifiedAt: DateTime.makeUnsafe('2026-12-02T00:00:00Z'), precision: 'DATE' as const },
        ],
      ]);
      const { outcome } = yield* generate(state, changes, { ...PROTOCOL_LIMITS, maxUrls: 3 });
      expect(outcome.artifacts).toHaveLength(4);
      expect(verdictsOf(outcome.artifacts)).toEqual(outcome.artifacts.map(({ name }) => ({ name, ok: true })));
    }),
  );

  it.effect.skipIf(!schemasAvailable)(
    'accepts a real set of 50,001 addresses: two parts of 50,000 and 1 entries and the index that lists them',
    () =>
      Effect.gen(function* boundary() {
        expect(schemaProblem).toBe('');
        const { outcome } = yield* generate(site(50_000), new Map(), PROTOCOL_LIMITS);
        expect(outcome.itemCount).toBe(50_001);
        expect(outcome.artifacts.map(({ kind }) => kind)).toEqual(['SITEMAP_INDEX', 'SITEMAP_PART', 'SITEMAP_PART']);
        const counts = outcome.artifacts.map(({ bytes }) => new TextDecoder().decode(bytes).match(/<loc>/gu)?.length);
        expect(counts).toEqual([2, 50_000, 1]);
        expect(verdictsOf(outcome.artifacts)).toEqual(outcome.artifacts.map(({ name }) => ({ name, ok: true })));
      }),
    120_000,
  );

  it.skipIf(!schemasAvailable)(
    'rejects an entry without its address in the right namespace, so the check can fail',
    () => {
      expect(schemaProblem).toBe('');
      // The control: the same document with an address is valid, so the failure below is the missing `loc` and nothing else.
      expect(validateAgainstSchema('sitemap', urlsetOf(`<url><loc>${BASE}/a</loc></url>`)).ok).toBe(true);
      const empty = validateAgainstSchema('sitemap', urlsetOf('<url></url>'));
      expect(empty.ok).toBe(false);
      expect(empty.report).toContain('url');
      expect(empty.report).toContain('loc');
      expect(empty.report).not.toContain('No matching global declaration');
    },
  );
});
