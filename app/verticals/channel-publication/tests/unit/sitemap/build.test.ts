import { createHash } from 'node:crypto';

import { Cause, DateTime, Effect, Exit, Layer, Match, Predicate } from 'effect';
import { Digest } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';

import type { FeedContext, SitemapContext } from '../../../src/domain/context.ts';
import { GenerationAttemptIdSchema, PublicationTenantIdSchema } from '../../../src/domain/identifiers.ts';
import { publicLeaksOf } from '../../../src/lifecycle/public-gate.ts';
import { OutputBuilders, REPORT_MAX_ENTRIES } from '../../../src/ports/output-builder.ts';
import { SiteScopesPort } from '../../../src/ports/site-scopes.ts';
import { buildSitemap, buildSitemapWith, INDEX_NAME, notBuiltOf, partName } from '../../../src/sitemap/build.ts';
import { MAX_CANDIDATES, selectCandidates } from '../../../src/sitemap/candidates.ts';
import { SitemapChangePort, SitemapChangePortUnavailable } from '../../../src/sitemap/change-evidence.ts';
import { PROTOCOL_LIMITS } from '../../../src/sitemap/document.ts';
import type { SitemapLimits } from '../../../src/sitemap/document.ts';
import { SitemapLocationPortUnavailable } from '../../../src/sitemap/location.ts';
import { SitemapOutputBuildersLive } from '../../support/builders.fixture.ts';
import {
  category,
  contentPage,
  homepage,
  keyOf,
  product,
  sitemapChangePort,
  sitemapLocationDown,
  sitemapLocationPort,
  sitemapLocationRefused,
  sitemapWorldPorts,
  uuid,
} from '../../support/sitemap-world.fixture.ts';
import type { SitemapWorld, WorldChange } from '../../support/sitemap-world.fixture.ts';
import { epoch, feedContext, invalidations, sitemapContext, target, version } from '../domain/fixtures.ts';

/*
 * #1728: the sitemap builder end to end over test-only owners. Every result is a D27-layer proof: the addresses, the
 * disclosure, the Content set, the change dates and the public location of the parts are stated by test ports, never by
 * D25, Content or Assortment, so none of it is an integrated PASS.
 */

const BASE = 'https://obchod.cz';
const BOTH = [{ host: 'obchod.cz', languages: ['cs', 'de'], pathPrefix: '/' }] as const;
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const request = (attempt = 1, context: FeedContext | SitemapContext = sitemapContext()) => ({
  activationEpoch: epoch(1),
  attemptId: GenerationAttemptIdSchema.make(uuid(attempt)),
  configurationVersion: version(1),
  context,
  invalidationSequenceSeen: invalidations(0),
  targetId: target,
  tenantId: PublicationTenantIdSchema.make('99999999-9999-4999-8999-999999999999'),
});

const world = (): SitemapWorld => ({
  content: [{ language: 'cs', route: contentPage(7) }],
  disclosed: new Set([keyOf(product(1), 'cs'), keyOf(product(1), 'de'), keyOf(category(1), 'cs')]),
  inventory: [
    { language: 'cs', route: homepage, url: `${BASE}/` },
    { language: 'de', route: homepage, url: `${BASE}/de/` },
    { language: 'cs', route: product(1), url: `${BASE}/p/kettle` },
    { language: 'de', route: product(1), url: `${BASE}/de/p/wasserkocher` },
    { language: 'cs', route: category(1), url: `${BASE}/c/kitchen` },
    { language: 'cs', route: contentPage(7), url: `${BASE}/terms` },
  ],
  scopes: BOTH,
});

const layers = (
  state: SitemapWorld,
  options: {
    readonly changes?: ReadonlyMap<string, WorldChange> | 'refused';
    readonly location?: ReturnType<typeof sitemapLocationPort>;
  } = {},
) =>
  Layer.mergeAll(
    sitemapWorldPorts(state),
    sitemapChangePort(options.changes ?? new Map()),
    options.location ?? sitemapLocationPort(),
    Digest.layerWebCrypto,
  );

const built = (
  state: SitemapWorld,
  options?: Parameters<typeof layers>[1],
  limits: SitemapLimits = PROTOCOL_LIMITS,
  attempt = 1,
) => buildSitemapWith(limits)(request(attempt)).pipe(Effect.provide(layers(state, options)));

const stopped = (
  state: SitemapWorld,
  options?: Parameters<typeof layers>[1],
  limits: SitemapLimits = PROTOCOL_LIMITS,
) => built(state, options, limits).pipe(Effect.flip);

const locsOf = (xml: string) =>
  [...xml.matchAll(/<loc>(?<loc>[^<]*)<\/loc>/gu)].map((match) => match.groups?.['loc'] ?? '');

const many = (count: number): SitemapWorld => ({
  content: Array.from({ length: count }, (_, n) => ({ language: 'cs', route: contentPage(100 + n) })),
  inventory: Array.from({ length: count }, (_, n) => ({
    language: 'cs',
    route: contentPage(100 + n),
    url: `${BASE}/page-${String(n)}`,
  })),
  scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
});

const builders = (state: SitemapWorld, options?: Parameters<typeof layers>[1]) =>
  SitemapOutputBuildersLive.pipe(Layer.provide(layers(state, options)));

const BUILT = 'BUILT';
const answered = (outcome: Effect.Success<ReturnType<(typeof OutputBuilders.Service)['build']>>) =>
  Match.value(outcome).pipe(
    Match.tag('Built', () => BUILT),
    Match.tag('NotBuilt', ({ reason }) => reason),
    Match.exhaustive,
  );

const ask = (
  state: SitemapWorld,
  options?: Parameters<typeof layers>[1],
  context: FeedContext | SitemapContext = sitemapContext(),
) =>
  OutputBuilders.pipe(Effect.flatMap((all) => all.build(request(1, context)))).pipe(
    Effect.provide(builders(state, options)),
    Effect.map(answered),
  );

describe('The sitemap build (#1728)', () => {
  it.effect('builds one index and its part, with the digest of exactly the stored bytes', () =>
    Effect.gen(function* single() {
      const { outcome } = yield* built(world());
      expect(outcome.artifacts.map(({ kind, name }) => [kind, name])).toEqual([
        ['SITEMAP_INDEX', INDEX_NAME],
        ['SITEMAP_PART', partName(uuid(1), 1)],
      ]);
      expect(outcome.itemCount).toBe(6);
      expect(Predicate.isTagged(outcome.completeness, 'SetComplete')).toBe(true);
      for (const artifact of outcome.artifacts) {
        expect(artifact.contentType).toBe('application/xml; charset=utf-8');
        expect(artifact.sha256).toBe(createHash('sha256').update(artifact.bytes).digest('hex'));
        expect(artifact.bytes.byteLength).toBeGreaterThan(0);
      }
    }),
  );

  it.effect('lists each eligible address once in the part, and the index lists the part by its public address', () =>
    Effect.gen(function* listed() {
      const { outcome } = yield* built(world());
      const [index, part] = outcome.artifacts;
      expect(locsOf(decode(index?.bytes ?? new Uint8Array()))).toEqual([`${BASE}/${partName(uuid(1), 1)}`]);
      expect(locsOf(decode(part?.bytes ?? new Uint8Array())).toSorted()).toEqual(
        [
          `${BASE}/`,
          `${BASE}/de/`,
          `${BASE}/p/kettle`,
          `${BASE}/de/p/wasserkocher`,
          `${BASE}/c/kitchen`,
          `${BASE}/terms`,
        ].toSorted(),
      );
    }),
  );

  it.effect(
    'writes no hreflang, x-default, alternate link, priority or changefreq for the languages of a Product',
    () =>
      Effect.gen(function* plain() {
        const { outcome } = yield* built(world());
        for (const artifact of outcome.artifacts) {
          expect(decode(artifact.bytes)).not.toMatch(/hreflang|x-default|xhtml|alternate|priority|changefreq/u);
        }
      }),
  );

  it.effect('writes lastmod only from a stated significant change and never into the index', () =>
    Effect.gen(function* dated() {
      const changes = new Map([
        [
          keyOf(product(1), 'cs'),
          { modifiedAt: DateTime.makeUnsafe('2026-12-01T08:30:00Z'), precision: 'DATE' as const },
        ],
      ]);
      const { outcome, report } = yield* built(world(), { changes });
      const [index, part] = outcome.artifacts;
      const text = decode(part?.bytes ?? new Uint8Array());
      expect(text).toContain('<loc>https://obchod.cz/p/kettle</loc><lastmod>2026-12-01</lastmod>');
      expect(text.match(/<lastmod>/gu)?.length).toBe(1);
      expect(decode(index?.bytes ?? new Uint8Array())).not.toContain('lastmod');
      expect(report.withoutLastmod).toHaveLength(5);
    }),
  );

  it.effect('serves parts from the directory the owner states and applies the location rule to it', () =>
    Effect.gen(function* nested() {
      const state: SitemapWorld = {
        inventory: [{ language: 'cs', route: homepage, url: `${BASE}/shop/` }],
        scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/shop' }],
      };
      const context = sitemapContext({ siteArea: { host: 'obchod.cz', pathPrefix: '/shop' } });
      const make = (partBase: string) =>
        buildSitemap(request(1, context)).pipe(
          Effect.provide(layers(state, { location: sitemapLocationPort(partBase) })),
        );
      const inside = yield* make(`${BASE}/shop/`);
      expect(locsOf(decode(inside.outcome.artifacts[0]?.bytes ?? new Uint8Array()))).toEqual([
        `${BASE}/shop/${partName(uuid(1), 1)}`,
      ]);
      const deeper = yield* make(`${BASE}/shop/parts/`).pipe(Effect.flip);
      expect(deeper.code).toBe('LOCATION_RULE');
      expect(deeper.reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
    }),
  );

  it.effect('refuses a part directory that is not a directory, on another host or outside the site scope', () =>
    Effect.gen(function* refused() {
      for (const partBase of [`${BASE}/shop`, 'https://other.cz/', `${BASE}/?x=1`, `${BASE}/?`, `${BASE}/#`]) {
        const problem = yield* stopped(world(), { location: sitemapLocationPort(partBase) });
        expect(problem.code).toBe('PART_BASE_INVALID');
      }
    }),
  );

  it.effect('does not build when the owner of the part location is down or refuses', () =>
    Effect.gen(function* down() {
      expect((yield* stopped(world(), { location: sitemapLocationDown })).code).toBe('PART_BASE_INVALID');
      const refused = yield* stopped(world(), { location: sitemapLocationRefused });
      expect([refused.code, refused.reason]).toEqual(['OWNER_REFUSED', 'OWNER_REFUSED_CONTEXT']);
    }),
  );

  it.effect('names the parts after the attempt so a later revision never reuses a part name', () =>
    Effect.gen(function* names() {
      const first = yield* built(world(), undefined, PROTOCOL_LIMITS, 1);
      const second = yield* built(world(), undefined, PROTOCOL_LIMITS, 2);
      const parts = [...first.outcome.artifacts, ...second.outcome.artifacts]
        .filter(({ kind }) => kind === 'SITEMAP_PART')
        .map(({ name }) => name);
      expect(new Set(parts).size).toBe(parts.length);
      for (const name of [INDEX_NAME, ...parts]) {
        expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u);
      }
    }),
  );
});

describe('Cutting a large sitemap (#1728)', () => {
  const small: SitemapLimits = { ...PROTOCOL_LIMITS, maxUrls: 2 };

  it.effect('starts another part at the count limit, lists every address once and lets the index list every part', () =>
    Effect.gen(function* cut() {
      const { outcome } = yield* built(many(5), undefined, small);
      const [index, ...parts] = outcome.artifacts;
      expect(parts.map((part) => locsOf(decode(part.bytes)).length)).toEqual([2, 2, 1]);
      expect(locsOf(decode(index?.bytes ?? new Uint8Array()))).toEqual(parts.map(({ name }) => `${BASE}/${name}`));
      const all = parts.flatMap((part) => locsOf(decode(part.bytes)));
      expect(new Set(all).size).toBe(5);
      expect(outcome.itemCount).toBe(5);
    }),
  );

  it.effect('starts another part at the byte limit instead of cutting an address', () =>
    Effect.gen(function* byteLimit() {
      const { outcome } = yield* built(many(8), undefined, { ...PROTOCOL_LIMITS, maxBytes: 400 });
      const parts = outcome.artifacts.filter(({ kind }) => kind === 'SITEMAP_PART');
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.every(({ bytes }) => bytes.byteLength <= 400)).toBe(true);
      expect(parts.flatMap((part) => locsOf(decode(part.bytes)))).toHaveLength(8);
    }),
  );

  it.effect('stops when the index itself would be larger than a file may be', () =>
    Effect.gen(function* index() {
      const problem = yield* stopped(many(8), undefined, { ...PROTOCOL_LIMITS, maxBytes: 250 });
      expect([problem.code, problem.reason]).toEqual(['LIMIT_EXCEEDED', 'ARTIFACT_LIMIT_EXCEEDED']);
    }),
  );

  it.effect('reports the limit and builds nothing when the index would list more files than allowed', () =>
    Effect.gen(function* limit() {
      const problem = yield* stopped(many(5), undefined, { ...small, maxSitemaps: 2 });
      expect([problem.code, problem.reason]).toEqual(['LIMIT_EXCEEDED', 'ARTIFACT_LIMIT_EXCEEDED']);
    }),
  );

  it.effect('stops on an address of 2,048 characters instead of shortening or dropping it', () =>
    Effect.gen(function* long() {
      const url = `${BASE}/${'a'.repeat(2048 - BASE.length - 1)}`;
      expect(url).toHaveLength(2048);
      const problem = yield* stopped({
        content: [{ language: 'cs', route: contentPage(1) }],
        inventory: [{ language: 'cs', route: contentPage(1), url }],
        scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
      });
      expect([problem.code, problem.reason]).toEqual(['LOC_TOO_LONG', 'ARTIFACT_LIMIT_EXCEEDED']);
    }),
  );

  it.effect('keeps an address of 2,047 characters', () =>
    Effect.gen(function* edge() {
      const url = `${BASE}/${'a'.repeat(2047 - BASE.length - 1)}`;
      const { outcome } = yield* built({
        content: [{ language: 'cs', route: contentPage(1) }],
        inventory: [{ language: 'cs', route: contentPage(1), url }],
        scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
      });
      expect(outcome.itemCount).toBe(1);
    }),
  );
});

describe('No eligible address and unproven sets (#1728)', () => {
  const only: SitemapWorld = {
    inventory: [{ language: 'cs', route: homepage, url: `${BASE}/` }],
    scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
  };
  const none: SitemapWorld = { inventory: [], scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }] };

  it.effect('builds one file, then nothing, then one file again as the eligible set goes 1, 0, 1', () =>
    Effect.gen(function* sequence() {
      const first = yield* built(only);
      expect(first.outcome.artifacts).toHaveLength(2);
      const empty = yield* stopped(none);
      expect([empty.code, empty.reason]).toEqual(['NO_ELIGIBLE_URL', 'NO_ELIGIBLE_ITEMS']);
      const again = yield* built(only, undefined, PROTOCOL_LIMITS, 3);
      expect(again.outcome.itemCount).toBe(1);
      expect(again.outcome.artifacts[1]?.name).toBe(partName(uuid(3), 1));
    }),
  );

  it.effect('does not build a set the owner has not stated complete, nor one with an unjudged candidate', () =>
    Effect.gen(function* unproven() {
      const incomplete = yield* stopped({ ...only, inventoryCompleteness: 'not-established' });
      expect(incomplete.reason).toBe('ELIGIBLE_SET_NOT_ESTABLISHED');
      const unjudged = yield* stopped({
        ...world(),
        disclosureDown: new Set([keyOf(product(1), 'cs')]),
      });
      expect([unjudged.code, unjudged.reason]).toEqual(['EVIDENCE_MISSING', 'MANDATORY_FACT_UNVERIFIABLE']);
    }),
  );

  it.effect('does not take the completeness of another owner for a proof that the set is empty', () =>
    Effect.gen(function* foreign() {
      // The owners list nothing, and the statement that the set is complete carries the evidence of Pricing.
      for (const wrong of [{ inventoryCompletenessBy: 'PRICING' }, { contentCompletenessBy: 'PRICING' }] as const) {
        const problem = yield* stopped({ ...none, ...wrong });
        expect(problem.reason).not.toBe('NO_ELIGIBLE_ITEMS');
        expect([problem.code, problem.reason]).toEqual(['INVENTORY_NOT_ESTABLISHED', 'ELIGIBLE_SET_NOT_ESTABLISHED']);
        expect(problem.evidence).toBeUndefined();
        expect(problem.diagnostics?.shortfalls.join(' ')).toContain('PRICING');
      }
      const answer = yield* OutputBuilders.pipe(
        Effect.flatMap((all) => all.build(request())),
        Effect.provide(builders({ ...none, inventoryCompletenessBy: 'PRICING' })),
      );
      expect(answered(answer)).toBe('ELIGIBLE_SET_NOT_ESTABLISHED');
    }),
  );

  it.effect('treats an address a complete owner set no longer lists as not eligible, not as a failure', () =>
    Effect.gen(function* removed() {
      const { outcome } = yield* built({
        ...world(),
        absent: new Map([[keyOf(category(1), 'cs'), 'NOT_PUBLIC' as const]]),
      });
      expect(outcome.itemCount).toBe(5);
    }),
  );
});

describe('The lifecycle seam (#1728)', () => {
  it.effect('answers a built set with its artifacts and the index first', () =>
    Effect.gen(function* seam() {
      const outcome = yield* OutputBuilders.pipe(Effect.flatMap((all) => all.build(request()))).pipe(
        Effect.provide(builders(world())),
      );
      expect(answered(outcome)).toBe(BUILT);
      expect(Predicate.isTagged(outcome, 'Built') ? outcome.artifacts[0].kind : '').toBe('SITEMAP_INDEX');
    }),
  );

  it.effect('answers NotBuilt with the reason for a feed context and for every stop', () =>
    Effect.gen(function* reasons() {
      expect(yield* ask(world(), undefined, feedContext())).toBe('CONTEXT_NOT_SERVED');
      expect(yield* ask({ inventory: [], scopes: BOTH })).toBe('NO_ELIGIBLE_ITEMS');
      expect(yield* ask({ ...world(), inventoryCompleteness: 'not-established' })).toBe('ELIGIBLE_SET_NOT_ESTABLISHED');
      expect(yield* ask(world(), { location: sitemapLocationDown })).toBe('MANDATORY_FACT_UNVERIFIABLE');
      expect(yield* ask(world(), { location: sitemapLocationRefused })).toBe('OWNER_REFUSED_CONTEXT');
    }),
  );

  it.effect('builds nothing with the production ports, which are unavailable until their owners are delivered', () =>
    Effect.gen(function* unavailable() {
      const production = SitemapOutputBuildersLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            sitemapWorldPorts(world()),
            SitemapChangePortUnavailable,
            SitemapLocationPortUnavailable,
            Digest.layerWebCrypto,
          ),
        ),
      );
      const outcome = yield* OutputBuilders.pipe(Effect.flatMap((all) => all.build(request()))).pipe(
        Effect.provide(production),
      );
      expect(answered(outcome)).toBe('MANDATORY_FACT_UNVERIFIABLE');
    }),
  );
});

describe('What a stop keeps for the operator (#1726, #1728)', () => {
  const only: SitemapWorld = {
    inventory: [{ language: 'cs', route: homepage, url: `${BASE}/` }],
    scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
  };
  const none: SitemapWorld = { inventory: [], scopes: only.scopes ?? [] };

  it.effect('tells a confirmed empty set from an unproven one and keeps the owners evidence of the first', () =>
    Effect.gen(function* emptiness() {
      const empty = yield* stopped(none);
      expect([empty.code, empty.reason]).toEqual(['NO_ELIGIBLE_URL', 'NO_ELIGIBLE_ITEMS']);
      const references = (empty.evidence ?? []).map(({ reference }) => reference);
      expect(references).toEqual(expect.arrayContaining(['scopes', 'inventory-complete', 'content-complete']));
      expect(empty.diagnostics?.ineligible.map(({ reason }) => reason)).toEqual(['ADDRESS_NOT_FOUND']);
      const unproven = yield* stopped({ ...only, inventoryCompleteness: 'not-established' });
      expect([unproven.code, unproven.reason]).toEqual(['INVENTORY_NOT_ESTABLISHED', 'ELIGIBLE_SET_NOT_ESTABLISHED']);
      expect(unproven.evidence).toBeUndefined();
      expect(unproven.diagnostics?.shortfalls.join(' ')).toContain('not stated complete');
      // The interface tells them apart: only the owners' proven empty set may end a published revision.
      const emptyAnswer = notBuiltOf(empty);
      const unprovenAnswer = notBuiltOf(unproven);
      expect([emptyAnswer.reason, unprovenAnswer.reason]).toEqual([
        'NO_ELIGIBLE_ITEMS',
        'ELIGIBLE_SET_NOT_ESTABLISHED',
      ]);
      expect(emptyAnswer.code).toBe('NO_ELIGIBLE_URL');
      expect(emptyAnswer.evidence.length).toBeGreaterThan(0);
      expect(unprovenAnswer.evidence).toEqual([]);
      expect(emptyAnswer.report?.ineligible).toEqual([{ key: expect.any(String), reason: 'ADDRESS_NOT_FOUND' }]);
    }),
  );

  it.effect('keeps the owner conflict of a candidate and its reason for diagnosis, and builds nothing', () =>
    Effect.gen(function* conflict() {
      const route = product(1);
      const lie = new Map([[keyOf(route, 'cs'), { route: product(2) }]]);
      const problem = yield* stopped({
        disclosed: new Set([keyOf(route, 'cs')]),
        inventory: [
          { language: 'cs', route: homepage, url: `${BASE}/` },
          { language: 'cs', route, url: `${BASE}/p/1` },
        ],
        lies: lie,
        scopes: only.scopes ?? [],
      });
      expect([problem.code, problem.reason]).toEqual(['EVIDENCE_MISSING', 'MANDATORY_FACT_UNVERIFIABLE']);
      expect(problem.diagnostics?.missing.map(({ key, reason }) => [key, reason])).toEqual([
        [keyOf(route, 'cs'), 'OWNER_CONFLICT'],
      ]);
      expect(problem.diagnostics?.missing[0]?.detail).toContain('another route target');
    }),
  );

  it.effect('reports what it could not judge and what it left out of a built sitemap', () =>
    Effect.gen(function* reported() {
      const { report } = yield* built(world());
      expect(report.missing).toEqual([]);
      expect(report.languages).toEqual(['cs', 'de']);
    }),
  );

  it.effect('does not let a defect of an owner port become an answer: it stays a defect for the outer seam', () =>
    Effect.gen(function* defect() {
      const dying = Layer.succeed(SitemapChangePort, { lastSignificantChange: () => Effect.die('a port bug') });
      const exit = yield* OutputBuilders.pipe(
        Effect.flatMap((all) => all.build(request())),
        Effect.provide(SitemapOutputBuildersLive.pipe(Layer.provide(Layer.merge(layers(world()), dying)))),
        Effect.exit,
      );
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
    }),
  );
});

describe('Owner answers the build rests on (#1726, #1728)', () => {
  it.effect('does not build on a disclosure, an absence or a part location that another owner states', () =>
    Effect.gen(function* bound() {
      const route = product(1);
      const key = keyOf(route, 'cs');
      const state = { ...world(), disclosed: new Set([keyOf(product(1), 'de'), keyOf(category(1), 'cs'), key]) };
      const disclosure = yield* stopped({ ...state, disclosureBy: new Map([[key, 'PRICING' as const]]) });
      expect([disclosure.code, disclosure.diagnostics?.missing[0]?.reason]).toEqual([
        'EVIDENCE_MISSING',
        'OWNER_CONFLICT',
      ]);
      const absent = yield* stopped({
        ...state,
        absent: new Map([[keyOf(category(1), 'cs'), 'NOT_PUBLIC' as const]]),
        absentBy: new Map([[keyOf(category(1), 'cs'), 'PRICING' as const]]),
      });
      expect([absent.code, absent.diagnostics?.missing[0]?.reason]).toEqual(['EVIDENCE_MISSING', 'OWNER_CONFLICT']);
      const location = yield* stopped(world(), { location: sitemapLocationPort(`${BASE}/`, 'PRICING') });
      expect([location.code, location.reason]).toEqual(['OWNER_CONFLICT', 'MANDATORY_FACT_UNVERIFIABLE']);
    }),
  );

  it.effect(
    'stops when a Content page is listed by the set but its published Read failed, and drops one that was withdrawn',
    () =>
      Effect.gen(function* contentRead() {
        const key = keyOf(contentPage(7), 'cs');
        const down = yield* stopped({ ...world(), contentRead: new Map([[key, 'down' as const]]) });
        expect(down.code).toBe('EVIDENCE_MISSING');
        const withdrawn = yield* built({ ...world(), contentRead: new Map([[key, 'absent' as const]]) });
        expect(withdrawn.outcome.itemCount).toBe(5);
        expect(locsOf(decode(withdrawn.outcome.artifacts[1]?.bytes ?? new Uint8Array()))).not.toContain(
          `${BASE}/terms`,
        );
      }),
  );

  it.effect('stops the build when the owner of the change dates refuses the context', () =>
    Effect.gen(function* refused() {
      const problem = yield* stopped(world(), { changes: 'refused' });
      expect([problem.code, problem.reason]).toEqual(['OWNER_REFUSED', 'OWNER_REFUSED_CONTEXT']);
    }),
  );

  it.effect('does not widen the evidence or the validity of the sitemap with a date statement it refused', () =>
    Effect.gen(function* refusedDates() {
      const key = keyOf(homepage, 'cs');
      const statement = (kind: string) =>
        new Map([
          [
            key,
            {
              kind,
              modifiedAt: DateTime.makeUnsafe('2026-12-01T00:00:00Z'),
              validUntil: DateTime.makeUnsafe('2026-12-11T10:00:01Z'),
            },
          ],
        ]);
      const refusedStatement = yield* built(world(), { changes: statement('URL_CHANGE') });
      expect(refusedStatement.outcome.validUntil).toBeUndefined();
      expect(refusedStatement.outcome.evidence.map(({ reference }) => reference)).not.toContain(`change-${key}`);
      expect(refusedStatement.report.withoutLastmod.flatMap(({ rejected }) => rejected)).toHaveLength(1);
      // The same statement, accepted, is evidence of the sitemap and bounds its validity.
      const accepted = yield* built(world(), { changes: statement('PUBLIC_TEXT') });
      expect(accepted.outcome.evidence.map(({ reference }) => reference)).toContain(`change-${key}`);
      expect(accepted.outcome.validUntil === undefined ? '' : DateTime.formatIso(accepted.outcome.validUntil)).toBe(
        '2026-12-11T10:00:01.000Z',
      );
    }),
  );
});

describe('The homepage and the site scope (#1726, #1728)', () => {
  const shop = { host: 'obchod.cz', languages: ['cs'], pathPrefix: '/shop' };
  const context = sitemapContext({ siteArea: { host: 'obchod.cz', pathPrefix: '/shop' } });
  const make = (homepageUrl: string, partBase = `${BASE}/shop/`) =>
    buildSitemap(request(1, context)).pipe(
      Effect.provide(
        layers(
          { inventory: [{ language: 'cs', route: homepage, url: homepageUrl }], scopes: [shop] },
          { location: sitemapLocationPort(partBase) },
        ),
      ),
    );

  it.effect('cannot list the homepage at the path prefix itself and says why, but lists it with a closing slash', () =>
    Effect.gen(function* prefix() {
      const bare = yield* make(`${BASE}/shop`).pipe(Effect.flip);
      expect([bare.code, bare.reason]).toEqual(['LOCATION_RULE', 'MANDATORY_FACT_UNVERIFIABLE']);
      expect(bare.detail).toContain('closing "/"');
      expect(bare.detail).toContain('never added here');
      const slash = yield* make(`${BASE}/shop/`);
      expect(slash.outcome.itemCount).toBe(1);
    }),
  );

  it.effect('lists the homepage although the complete inventory does not mention it', () =>
    Effect.gen(function* rooted() {
      const state: SitemapWorld = {
        addresses: [{ language: 'cs', route: homepage, url: `${BASE}/` }],
        inventory: [],
        scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
      };
      const { outcome } = yield* built(state);
      expect(outcome.itemCount).toBe(1);
    }),
  );
});

describe('The bound on the candidates (#1726)', () => {
  it.effect('stops, and never cuts the list, when the owners list more candidates than the build can hold', () =>
    Effect.gen(function* tooMany() {
      const problem = yield* stopped(many(MAX_CANDIDATES + 1));
      expect([problem.code, problem.reason]).toEqual(['LIMIT_EXCEEDED', 'ARTIFACT_LIMIT_EXCEEDED']);
    }),
  );
});

describe('The report is bounded in count, not only in text (#1726, #1728)', () => {
  it.effect(
    'keeps the first notes and counts the rest when 60,000 candidates are confirmed ineligible',
    () =>
      Effect.gen(function* many60k() {
        const ineligible = 60_000;
        const state: SitemapWorld = {
          inventory: [
            { language: 'cs', route: homepage, url: `${BASE}/` },
            ...Array.from({ length: ineligible }, (_unused, n) => ({
              language: 'cs',
              route: product(1000 + n),
              url: `${BASE}/p/${String(n)}`,
            })),
          ],
          scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
        };
        const answer = yield* OutputBuilders.pipe(
          Effect.flatMap((all) => all.build(request())),
          Effect.provide(builders(state)),
        );
        expect(Predicate.isTagged(answer, 'Built')).toBe(true);
        const report = Predicate.isTagged(answer, 'Built') ? answer.report : undefined;
        expect(report?.ineligible).toHaveLength(REPORT_MAX_ENTRIES);
        expect(report?.omitted?.ineligible).toBe(ineligible - REPORT_MAX_ENTRIES);
        expect(report?.omitted?.missing).toBeUndefined();
        expect(JSON.stringify(report).length).toBeLessThan(200_000);
      }),
    120_000,
  );
});

const countingInventory = (state: SitemapWorld, asked: { count: number }) =>
  Layer.effect(
    SiteScopesPort,
    Effect.gen(function* wrap() {
      const base = yield* SiteScopesPort;
      return {
        ...base,
        addressInventory: (...args: Parameters<typeof base.addressInventory>) => {
          asked.count += 1;
          return base.addressInventory(...args);
        },
      };
    }),
  ).pipe(Layer.provideMerge(layers(state)));

describe('The bound on the candidates is met while the owner pages are read (#1726)', () => {
  const pageSize = 10_000;
  const huge = (count: number): SitemapWorld => ({
    inventory: Array.from({ length: count }, (_unused, n) => ({
      language: 'cs',
      route: contentPage(100 + n),
      url: `${BASE}/page-${String(n)}`,
    })),
    pageSize,
    scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
  });
  it.effect(
    'stops at the page that crosses the bound and never reads the rest of a larger inventory',
    () =>
      Effect.gen(function* paging() {
        const asked = { count: 0 };
        const problem = yield* buildSitemap(request()).pipe(
          Effect.provide(countingInventory(huge(MAX_CANDIDATES + 30_000), asked)),
          Effect.flip,
        );
        expect([problem.code, problem.reason]).toEqual(['LIMIT_EXCEEDED', 'ARTIFACT_LIMIT_EXCEEDED']);
        // 120,001 items are listed by the thirteenth page of 10,000; the remaining two pages are never asked for.
        expect(asked.count).toBe(Math.ceil((MAX_CANDIDATES + 1) / pageSize));
      }),
    120_000,
  );

  it.effect(
    'lists every address of an inventory that is within the bound',
    () =>
      Effect.gen(function* within() {
        const asked = { count: 0 };
        // Only the pages are counted: one page short of the bound is read to its end and its set is judged.
        const problem = yield* selectCandidates(sitemapContext()).pipe(
          Effect.provide(countingInventory(huge(2 * pageSize), asked)),
          Effect.map(({ ineligible, missing, resolved }) => resolved.length + ineligible.length + missing.length),
        );
        expect(asked.count).toBe(2);
        expect(problem).toBe(2 * pageSize + 1);
      }),
    120_000,
  );
});

describe('The addresses the sitemap builder states for the public gate (#1725, #1728)', () => {
  it.effect(
    'lists the pages of its parts and the part addresses of its index, and its own documents pass the gate',
    () =>
      Effect.gen(function* stated() {
        const { outcome } = yield* built(world());
        expect(outcome.listedAddresses.toSorted()).toEqual(
          [
            `${BASE}/`,
            `${BASE}/de/`,
            `${BASE}/p/kettle`,
            `${BASE}/de/p/wasserkocher`,
            `${BASE}/c/kitchen`,
            `${BASE}/terms`,
          ].toSorted(),
        );
        expect(outcome.partAddresses).toEqual([`${BASE}/${partName(uuid(1), 1)}`]);
        expect(publicLeaksOf({ output: 'SITEMAP', siteHost: 'obchod.cz' }, outcome.artifacts, outcome)).toEqual([]);
      }),
  );

  it.effect('does not pass a document that lists one more address on the page host than the owners stated', () =>
    Effect.gen(function* hidden() {
      const { outcome } = yield* built(world());
      const [index, part] = outcome.artifacts;
      const altered = {
        bytes: new TextEncoder().encode(
          decode(part?.bytes ?? new Uint8Array()).replace(
            '</urlset>',
            '<url><loc>https://obchod.cz/skryty-alias</loc></url></urlset>',
          ),
        ),
        kind: 'SITEMAP_PART' as const,
      };
      const leaks = publicLeaksOf(
        { output: 'SITEMAP', siteHost: 'obchod.cz' },
        index === undefined ? [altered] : [index, altered],
        outcome,
      );
      expect(leaks.map(({ kind }) => kind)).toEqual(['ADDRESS_NOT_APPROVED']);
    }),
  );
});

describe('An address that may never be public keeps its own item out (#1725, #1728)', () => {
  const preview = `${BASE}/preview/kettle`;
  /** The world where the owner states a preview address for the Czech Product page. */
  const oneRefused = (): SitemapWorld => ({
    ...world(),
    inventory: (world().inventory ?? []).map((item) =>
      item.url === `${BASE}/p/kettle` ? { ...item, url: preview } : item,
    ),
  });
  const single: SitemapWorld = {
    disclosed: new Set([keyOf(product(1), 'cs')]),
    inventory: [
      { language: 'cs', route: homepage, url: `${BASE}/draft/` },
      { language: 'cs', route: product(1), url: `${BASE}/p/kettle?key=abc` },
    ],
    scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }],
  };

  it.effect('lists every other address and reports the refused one with what was refused', () =>
    Effect.gen(function* oneAddress() {
      const { outcome, report } = yield* built(oneRefused());
      expect(outcome.listedAddresses).toHaveLength(5);
      expect(outcome.listedAddresses).not.toContain(preview);
      expect(report.ineligible.map(({ detail, reason }) => [reason, detail])).toContainEqual([
        'ADDRESS_REFUSED',
        'PREVIEW_OR_INTERNAL_PATH',
      ]);
      const addresses = { listedAddresses: outcome.listedAddresses, partAddresses: outcome.partAddresses ?? [] };
      expect(publicLeaksOf({ output: 'SITEMAP', siteHost: 'obchod.cz' }, outcome.artifacts, addresses)).toEqual([]);
    }),
  );

  it.effect('is not a proven empty set when every address is refused', () =>
    Effect.gen(function* everyAddress() {
      const stop = yield* stopped(single);
      expect([stop.code, stop.reason, stop.evidence]).toEqual([
        'ALL_ADDRESSES_WITHHELD',
        'ALL_OFFERS_WITHHELD',
        undefined,
      ]);
      expect(notBuiltOf(stop).report?.ineligible?.map(({ reason }) => reason)).toEqual([
        'ADDRESS_REFUSED',
        'ADDRESS_REFUSED',
      ]);
      expect(notBuiltOf(stop).report?.withheld).toBeUndefined();
    }),
  );

  it.effect('says which items an owner took back, so no revision that lists them is kept', () =>
    Effect.gen(function* takenBack() {
      const stop = yield* stopped({ ...single, disclosed: new Set() });
      expect(stop.reason).toBe('ALL_OFFERS_WITHHELD');
      expect(notBuiltOf(stop).report?.withheld?.map(({ detail, reason }) => [reason, detail])).toEqual([
        ['OWNER_ABSENT', 'DISCLOSURE: NOT_DISCLOSED'],
      ]);
    }),
  );
});

it.effect('builds no sitemap of a site scope some of whose languages the owner does not tell (#1726)', () =>
  Effect.gen(function* partlyTold() {
    const scope = { host: 'obchod.cz', languages: ['cs'], pathPrefix: '/', ungrantedLanguages: ['de'] } as const;
    expect(yield* stopped({ ...world(), scopes: [scope] })).toMatchObject({
      code: 'EVIDENCE_MISSING',
      reason: 'MANDATORY_FACT_UNVERIFIABLE',
    });
  }),
);
