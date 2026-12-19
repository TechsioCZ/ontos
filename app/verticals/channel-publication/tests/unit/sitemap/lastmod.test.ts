import { readFileSync, readdirSync } from 'node:fs';

import { DateTime, Effect, Layer, Option } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { formatLastmod, SitemapChangePortUnavailable, withLastmod } from '../../../src/sitemap/change-evidence.ts';
import { selectCandidates } from '../../../src/sitemap/candidates.ts';
import { homepage, keyOf, product, sitemapChangePort, sitemapWorldPorts } from '../../support/sitemap-world.fixture.ts';
import type { SitemapWorld, WorldChange } from '../../support/sitemap-world.fixture.ts';
import { sitemapContext } from '../domain/fixtures.ts';

/*
 * #1727: the actual language of a representation and its optional `lastmod`. Owners are test-only answers; every result
 * is a D27-layer proof, never an integrated PASS with D25 or Content.
 */

const BASE = 'https://obchod.cz';
const BOTH = [{ host: 'obchod.cz', languages: ['cs', 'de'], pathPrefix: '/' }] as const;
const at = (iso: string) => DateTime.makeUnsafe(iso);
const { application } = sitemapContext();

const dated = (world: SitemapWorld, changes: ReadonlyMap<string, WorldChange> | 'down' | 'refused') =>
  Effect.gen(function* dating() {
    const selection = yield* selectCandidates(sitemapContext());
    return yield* withLastmod(application, selection.resolved);
  }).pipe(Effect.provide(Layer.merge(sitemapWorldPorts(world), sitemapChangePort(changes))));

const world = (): SitemapWorld => ({
  disclosed: new Set([keyOf(product(1), 'cs'), keyOf(product(1), 'de')]),
  inventory: [
    { language: 'cs', route: homepage, url: `${BASE}/` },
    { language: 'de', route: homepage, url: `${BASE}/de/` },
    { language: 'cs', route: product(1), url: `${BASE}/p/kettle` },
    { language: 'de', route: product(1), url: `${BASE}/de/p/wasserkocher` },
  ],
  scopes: BOTH,
});

const lastmodOf = (items: Effect.Success<ReturnType<typeof dated>>, url: string) =>
  items.find(({ candidate }) => candidate.url === url)?.lastmod ?? Option.none();

describe('Language of a representation (#1727)', () => {
  it.effect('takes the language the owner states for an address and never reads it from the address', () =>
    Effect.gen(function* stated() {
      const selection = yield* selectCandidates(sitemapContext()).pipe(
        Effect.provide(
          sitemapWorldPorts({
            inventory: [{ language: 'cs', route: homepage, url: `${BASE}/de/` }],
          }),
        ),
      );
      expect(selection.resolved.map(({ language }) => language)).toEqual(['cs']);
    }),
  );

  it.effect('gives each of two languages its own item and no relation between them', () =>
    Effect.gen(function* separate() {
      const items = yield* dated(world(), new Map());
      const languages = items.map(({ candidate }) => [candidate.language, candidate.url]);
      expect(languages).toEqual([
        ['cs', `${BASE}/`],
        ['de', `${BASE}/de/`],
        ['de', `${BASE}/de/p/wasserkocher`],
        ['cs', `${BASE}/p/kettle`],
      ]);
    }),
  );
});

describe('lastmod (#1727)', () => {
  const cs = keyOf(product(1), 'cs');
  const de = keyOf(product(1), 'de');

  it.effect('gives the German page nothing when only the Czech one changed', () =>
    Effect.gen(function* onlyCzech() {
      const items = yield* dated(world(), new Map([[cs, { modifiedAt: at('2026-12-10T08:30:00Z') }]]));
      expect(lastmodOf(items, `${BASE}/p/kettle`)).toEqual(Option.some('2026-12-10T08:30:00Z'));
      expect(lastmodOf(items, `${BASE}/de/p/wasserkocher`)).toEqual(Option.none());
    }),
  );

  it.effect('refuses a date the owner states for the other language of the page', () =>
    Effect.gen(function* wrongLanguage() {
      const items = yield* dated(world(), new Map([[de, { language: 'cs', modifiedAt: at('2026-12-10T08:30:00Z') }]]));
      expect(lastmodOf(items, `${BASE}/de/p/wasserkocher`)).toEqual(Option.none());
      expect(
        items.find(({ candidate }) => candidate.language === 'de' && candidate.url.includes('/p/'))?.omitted,
      ).toEqual(Option.some('STATEMENT_FOR_OTHER_REPRESENTATION'));
    }),
  );

  it.effect('keeps the verified date when the same sitemap is built again, and uses no time of the build', () =>
    Effect.gen(function* repeated() {
      const changes = new Map([[cs, { modifiedAt: at('2026-12-10T08:30:00Z') }]]);
      const first = yield* dated(world(), changes);
      yield* TestClock.adjust('3 days');
      const second = yield* dated(world(), changes);
      expect(lastmodOf(second, `${BASE}/p/kettle`)).toEqual(lastmodOf(first, `${BASE}/p/kettle`));
    }),
  );

  it.effect('does not change the date when only the address moved', () =>
    Effect.gen(function* moved() {
      const changes = new Map([[cs, { modifiedAt: at('2026-12-10T08:30:00Z') }]]);
      const before = yield* dated(world(), changes);
      const after = yield* dated(
        {
          ...world(),
          inventory: [
            { language: 'cs', route: homepage, url: `${BASE}/` },
            { language: 'de', route: homepage, url: `${BASE}/de/` },
            { language: 'cs', revision: 2, route: product(1), url: `${BASE}/produkt/kettle` },
            { language: 'de', route: product(1), url: `${BASE}/de/p/wasserkocher` },
          ],
        },
        changes,
      );
      expect(lastmodOf(before, `${BASE}/p/kettle`)).toEqual(Option.some('2026-12-10T08:30:00Z'));
      expect(lastmodOf(after, `${BASE}/produkt/kettle`)).toEqual(Option.some('2026-12-10T08:30:00Z'));
    }),
  );

  it.effect('dates a language that has just become eligible only by evidence of its own text (#2244)', () =>
    Effect.gen(function* newLanguage() {
      const enabledAt = at('2026-12-15T09:00:00Z');
      // Before the language is served, its addresses are not approved and nothing of it is listed or dated.
      const without = yield* dated(
        { ...world(), scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/' }] },
        new Map([[cs, { modifiedAt: at('2026-12-10T08:30:00Z') }]]),
      );
      expect(without.map(({ candidate }) => candidate.language)).toEqual(['cs', 'cs']);
      // Enabled: the time of the enabling, of the address and of the signal is no date of the page.
      const enabled = yield* dated(
        world(),
        new Map([
          [de, { kind: 'LANGUAGE_ENABLED', modifiedAt: enabledAt }],
          [cs, { modifiedAt: at('2026-12-10T08:30:00Z') }],
        ]),
      );
      expect(lastmodOf(enabled, `${BASE}/de/p/wasserkocher`)).toEqual(Option.none());
      expect(lastmodOf(enabled, `${BASE}/p/kettle`)).toEqual(Option.some('2026-12-10T08:30:00Z'));
      // The owner's evidence of the published German text dates it, and the date is that of the text.
      const evidenced = yield* dated(world(), new Map([[de, { modifiedAt: at('2026-12-09T07:00:00Z') }]]));
      expect(lastmodOf(evidenced, `${BASE}/de/p/wasserkocher`)).toEqual(Option.some('2026-12-09T07:00:00Z'));
    }),
  );

  it.effect('writes a date with a day precision as a day and never a finer time than the evidence', () =>
    Effect.gen(function* precision() {
      const items = yield* dated(
        world(),
        new Map([
          [cs, { modifiedAt: at('2026-12-10T23:59:59Z'), precision: 'DATE' as const }],
          [de, { modifiedAt: at('2026-12-09T10:00:00.250Z') }],
        ]),
      );
      expect(lastmodOf(items, `${BASE}/p/kettle`)).toEqual(Option.some('2026-12-10'));
      expect(lastmodOf(items, `${BASE}/de/p/wasserkocher`)).toEqual(Option.some('2026-12-09T10:00:00Z'));
    }),
  );

  it.effect('leaves the date out, and keeps the URL, when no change is verified', () =>
    Effect.gen(function* none() {
      for (const changes of [new Map(), 'down' as const]) {
        const items = yield* dated(world(), changes);
        expect(items.map(({ candidate }) => candidate.url)).toHaveLength(4);
        expect(items.every(({ lastmod }) => Option.isNone(lastmod))).toBe(true);
      }
    }),
  );

  it.effect('does not take a private or internal change for a change of the page', () =>
    Effect.gen(function* internal() {
      for (const kind of [
        'PRIVATE_B2B_PRICE',
        'INTERNAL_STOCK_UPDATE',
        'URL_CHANGE',
        'HOST_CHANGE',
        'LANGUAGE_ENABLED',
        'SITE_SCOPE_CHANGE',
        'GENERATION',
        'SIGNAL_DELIVERY',
      ]) {
        const items = yield* dated(world(), new Map([[cs, { kind, modifiedAt: at('2026-12-10T08:30:00Z') }]]));
        expect(lastmodOf(items, `${BASE}/p/kettle`)).toEqual(Option.none());
      }
    }),
  );

  it.effect('writes the UTC date of a change when the precision is a day, never a converted calendar day', () =>
    Effect.sync(() => {
      // 01:00 at +02:00 is 23:00 UTC of the day before: D27 never converts a time zone, so the written day is the UTC one.
      expect(formatLastmod(at('2026-12-02T01:00:00+02:00'), 'DATE')).toBe('2026-12-01');
      expect(formatLastmod(at('2026-12-02T01:00:00+02:00'), 'DATETIME')).toBe('2026-12-01T23:00:00Z');
    }),
  );

  it.effect('stops the build when the owner of the change dates refuses the context, like every other owner', () =>
    Effect.gen(function* refused() {
      const stopped = yield* dated(world(), 'refused').pipe(Effect.flip);
      expect([stopped.code, stopped.reason]).toEqual(['OWNER_REFUSED', 'OWNER_REFUSED_CONTEXT']);
    }),
  );

  it.effect('keeps the evidence of a refused statement out of the evidence of the sitemap', () =>
    Effect.gen(function* rejected() {
      const items = yield* dated(
        world(),
        new Map([
          [cs, { kind: 'URL_CHANGE', modifiedAt: at('2026-12-10T08:30:00Z'), validUntil: at('2026-12-11T10:00:01Z') }],
        ]),
      );
      const item = items.find(({ candidate }) => candidate.url === `${BASE}/p/kettle`);
      expect(item?.lastmod).toEqual(Option.none());
      expect(item?.evidence).toEqual([]);
      expect(item?.rejected.map(({ reference }) => reference)).toEqual([`change-${cs}`]);
    }),
  );

  it.effect('does not date a change after the evidence that states it', () =>
    Effect.gen(function* future() {
      const items = yield* dated(
        world(),
        new Map([[cs, { modifiedAt: at('2026-12-12T00:00:00Z'), observedAt: at('2026-12-11T10:00:00Z') }]]),
      );
      expect(lastmodOf(items, `${BASE}/p/kettle`)).toEqual(Option.none());
    }),
  );

  it.effect('lists every URL without a date when no change owner is admitted (the production composition)', () =>
    Effect.gen(function* unavailable() {
      const selection = yield* selectCandidates(sitemapContext()).pipe(Effect.provide(sitemapWorldPorts(world())));
      const items = yield* withLastmod(application, selection.resolved).pipe(
        Effect.provide(SitemapChangePortUnavailable),
      );
      expect(items).toHaveLength(4);
      expect(items.every(({ lastmod }) => Option.isNone(lastmod))).toBe(true);
    }),
  );

  it.effect('never reads a change signal: its port dies when it is read', () =>
    Effect.gen(function* signals() {
      // The test world's change-signal port dies on any read, so a date taken from a signal would fail this test.
      const items = yield* dated(world(), new Map([[cs, { modifiedAt: at('2026-12-10T08:30:00Z') }]]));
      expect(items).toHaveLength(4);
    }),
  );

  it('has no clock and no change-signal reader anywhere in the sitemap sources', () => {
    const directory = new URL('../../../src/sitemap/', import.meta.url);
    const sources = readdirSync(directory).filter((name) => name.endsWith('.ts'));
    expect(sources.length).toBeGreaterThan(3);
    for (const name of sources) {
      const code = readFileSync(new URL(name, directory), 'utf-8')
        .split('\n')
        .filter((line) => !/^\s*(?:\/?\*|\/\/)/u.test(line))
        .join('\n');
      expect(code).not.toMatch(
        /DateTime\.now|Date\.now|new Date\(|Clock\b|clockWith|currentTime|performance\.now|hrtime|ChangeSignalsPort|change-signals\.ts/u,
      );
    }
  });
});
