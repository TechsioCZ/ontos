import { Effect, Layer, Option, Predicate, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { RouteTargetSchema } from '../../../src/domain/items.ts';
import type { RouteTarget } from '../../../src/domain/items.ts';
import { SiteScopesPortUnavailable } from '../../../src/ports/site-scopes.ts';
import { ContentSelectionPortUnavailable } from '../../../src/ports/content-selection.ts';
import { selectCandidates } from '../../../src/sitemap/candidates.ts';
import { SitemapContentReadPortUnavailable } from '../../../src/sitemap/content-read.ts';
import { DisclosurePortUnavailable } from '../../../src/ports/disclosure.ts';
import {
  category,
  contentPage,
  evidenceOf,
  homepage,
  keyOf,
  product,
  routeKind,
  sitemapWorldPorts,
} from '../../support/sitemap-world.fixture.ts';
import type { SitemapWorld } from '../../support/sitemap-world.fixture.ts';
import { sitemapContext } from '../domain/fixtures.ts';

/*
 * #1726: which canonical addresses a sitemap target lists. Owners are test-only answers (`tests/support/sitemap-world.
 * fixture.ts`); every result is a D27-layer proof, never an integrated PASS with D25, Content or Assortment.
 */

const BASE = 'https://obchod.cz';
const home = (language = 'cs', url = `${BASE}/`) => ({ language, route: homepage, url });
const BOTH = [{ host: 'obchod.cz', languages: ['cs', 'de'], pathPrefix: '/' }] as const;

const select = Effect.fnUntraced(function* select(world: SitemapWorld, context = sitemapContext()) {
  const inputs = yield* Layer.build(sitemapWorldPorts(world));
  return yield* selectCandidates(context).pipe(Effect.provideContext(inputs));
});

const urlsOf = (selection: { readonly resolved: readonly { readonly url: string }[] }) =>
  selection.resolved.map(({ url }) => url);

describe('Which addresses are selected (#1726)', () => {
  it.effect('selects the one canonical of a Product however many variants and categories it has', () =>
    Effect.gen(function* oneCanonical() {
      const pdp = { language: 'cs', route: product(1), url: `${BASE}/p/kettle` };
      const selection = yield* select({
        disclosed: new Set([keyOf(product(1), 'cs')]),
        inventory: [home(), pdp, { language: 'cs', route: category(21), url: `${BASE}/c/kitchen` }],
      });
      // The category was not disclosed, so only the homepage and the Product are listed; the Product exactly once.
      expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/p/kettle`]);
      expect(selection.resolved.filter(({ route }) => Predicate.isTagged(route, 'ProductRoute'))).toHaveLength(1);
    }),
  );

  it.effect('has no route target for a variant, a filter, a search result, a preview or a tracking URL', () =>
    Effect.sync(() => {
      for (const tag of ['VariantRoute', 'FilterRoute', 'SearchRoute', 'PreviewRoute', 'TrackingRoute']) {
        expect(() => Schema.decodeUnknownSync(RouteTargetSchema)({ _tag: tag, id: 'x' })).toThrow();
      }
    }),
  );

  it.effect('selects the approved homepage of every approved language and invents no Catalog or Content resource', () =>
    Effect.gen(function* homepages() {
      const selection = yield* select({
        inventory: [home('cs'), home('de', `${BASE}/de/`)],
        scopes: BOTH,
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/de/`]);
      expect(selection.resolved.map(({ route }) => routeKind(route))).toEqual(['homepage', 'homepage']);
      expect(selection.missing).toEqual([]);
    }),
  );

  it.effect('selects the Product of two languages as two items of one target, each in its own language', () =>
    Effect.gen(function* twoLanguages() {
      const disclosed = new Set([keyOf(product(1), 'cs'), keyOf(product(1), 'de')]);
      const selection = yield* select({
        disclosed,
        inventory: [
          home('cs'),
          home('de', `${BASE}/de/`),
          { language: 'cs', route: product(1), url: `${BASE}/p/kettle` },
          { language: 'de', route: product(1), url: `${BASE}/de/p/wasserkocher` },
        ],
        scopes: BOTH,
      });
      const products = selection.resolved.filter(({ route }) => Predicate.isTagged(route, 'ProductRoute'));
      // Listed in the order of their addresses, each with the language the owner stated for it.
      expect(products.map(({ language, url }) => [language, url])).toEqual([
        ['de', `${BASE}/de/p/wasserkocher`],
        ['cs', `${BASE}/p/kettle`],
      ]);
      expect(new Set(products.map(({ key }) => key)).size).toBe(2);
    }),
  );

  it.effect(
    'keeps the item when its path is renamed: the new address replaces the old one and no second item appears',
    () =>
      Effect.gen(function* renamed() {
        const disclosed = new Set([keyOf(product(1), 'cs')]);
        const before = yield* select({
          disclosed,
          inventory: [home(), { language: 'cs', route: product(1), url: `${BASE}/p/kettle` }],
        });
        const after = yield* select({
          disclosed,
          inventory: [home(), { language: 'cs', revision: 2, route: product(1), url: `${BASE}/p/electric-kettle` }],
        });
        const item = (selection: typeof before) =>
          selection.resolved.find(({ route }) => Predicate.isTagged(route, 'ProductRoute'));
        expect(item(after)?.key).toBe(item(before)?.key);
        expect(urlsOf(after)).toEqual([`${BASE}/`, `${BASE}/p/electric-kettle`]);
      }),
  );

  it.effect('keeps the identity of an item while its page is temporarily hidden', () =>
    Effect.gen(function* hidden() {
      const route = product(1);
      const key = keyOf(route, 'cs');
      const shown = yield* select({
        disclosed: new Set([key]),
        inventory: [home(), { language: 'cs', route, url: `${BASE}/p/kettle` }],
      });
      const hiding = yield* select({
        absent: new Map([[key, 'NOT_PUBLIC']]),
        disclosed: new Set([key]),
        inventory: [home(), { language: 'cs', route, url: `${BASE}/p/kettle` }],
      });
      expect(shown.resolved.map((item) => item.key)).toContain(key);
      // Hidden, it is a confirmed ineligible item with the same identity, not a new or a removed one.
      expect(hiding.ineligible.map((item) => item.key)).toEqual([key]);
    }),
  );

  it.effect('selects B and never A after the owner changed the canonical from A to B', () =>
    Effect.gen(function* changed() {
      const route = product(1);
      const selection = yield* select({
        // The inventory was read before the change; the owner's current resolution is the newer revision at B.
        addresses: [home(), { language: 'cs', revision: 2, route, url: `${BASE}/p/b` }],
        disclosed: new Set([keyOf(route, 'cs')]),
        inventory: [home(), { language: 'cs', revision: 1, route, url: `${BASE}/p/a` }],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/p/b`]);
      expect(JSON.stringify(selection.resolved)).not.toContain('/p/a');
      expect(selection.missing).toEqual([]);
    }),
  );

  it.effect('does not take an address older than the inventory entry', () =>
    Effect.gen(function* stale() {
      const route = product(1);
      const selection = yield* select({
        addresses: [home(), { language: 'cs', revision: 1, route, url: `${BASE}/p/a` }],
        disclosed: new Set([keyOf(route, 'cs')]),
        inventory: [home(), { language: 'cs', revision: 2, route, url: `${BASE}/p/b` }],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['RESOLUTION_OLDER_THAN_INVENTORY']);
      expect(Option.isNone(selection.completeness)).toBe(true);
    }),
  );
});

describe('What is not selected (#1726)', () => {
  it.effect(
    'leaves out a page the owner confirms is not indexable and a redirect or alias it confirms is not canonical',
    () =>
      Effect.gen(function* excluded() {
        const selection = yield* select({
          absent: new Map([
            [keyOf(category(21), 'cs'), 'NOT_ELIGIBLE'],
            [keyOf(contentPage(31, 'old-terms'), 'cs'), 'NOT_FOUND'],
          ]),
          content: [
            { language: 'cs', route: contentPage(31, 'old-terms') },
            { language: 'cs', route: contentPage(32, 'terms') },
          ],
          disclosed: new Set([keyOf(category(21), 'cs')]),
          inventory: [
            home(),
            { language: 'cs', route: category(21), url: `${BASE}/c/kitchen?noindex=1` },
            { language: 'cs', route: contentPage(31, 'old-terms'), url: `${BASE}/old-terms` },
            { language: 'cs', route: contentPage(32, 'terms'), url: `${BASE}/terms` },
          ],
        });
        expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/terms`]);
        expect(selection.ineligible.map(({ reason }) => reason).toSorted()).toEqual([
          'ADDRESS_NOT_ELIGIBLE',
          'ADDRESS_NOT_FOUND',
        ]);
      }),
  );

  it.effect('does not expose a Product the owner has not disclosed, not even that it has an address', () =>
    Effect.gen(function* restricted() {
      const selection = yield* select({
        inventory: [home(), { language: 'cs', route: product(9), url: `${BASE}/p/secret-prototype` }],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.ineligible).toHaveLength(1);
      expect(selection.ineligible[0]?.reason).toBe('NOT_DISCLOSED');
      expect(JSON.stringify(selection)).not.toContain('secret-prototype');
    }),
  );

  it.effect(
    'invents no German page for Content that is published in Czech only, even if the owner has an address for it',
    () =>
      Effect.gen(function* missingLanguage() {
        const page = contentPage(31);
        const selection = yield* select({
          content: [{ language: 'cs', route: page }],
          inventory: [
            home('cs'),
            home('de', `${BASE}/de/`),
            { language: 'cs', route: page, url: `${BASE}/terms` },
            { language: 'de', route: page, url: `${BASE}/de/agb` },
          ],
          scopes: BOTH,
        });
        expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/de/`, `${BASE}/terms`]);
        expect(selection.ineligible.map(({ language, reason }) => [language, reason])).toEqual([
          ['de', 'CONTENT_NOT_PUBLISHED'],
        ]);
      }),
  );

  it.effect('does not give a Content page the result of another page use or another Content scope', () =>
    Effect.gen(function* otherUse() {
      const terms = contentPage(31, 'terms');
      const privacy = contentPage(31, 'privacy');
      const foreignStorefront = contentPage(33, 'about', {
        _tag: 'StorefrontContentScope',
        channel: 'B2C',
        storefrontAppId: 'shop-sk',
      });
      const otherChannel = contentPage(34, 'about', { _tag: 'ChannelContentScope', channel: 'B2B' });
      const selection = yield* select({
        content: [
          { language: 'cs', route: terms },
          { language: 'cs', route: foreignStorefront },
          { language: 'cs', route: otherChannel },
        ],
        inventory: [
          home(),
          { language: 'cs', route: terms, url: `${BASE}/terms` },
          { language: 'cs', route: privacy, url: `${BASE}/privacy` },
          { language: 'cs', route: foreignStorefront, url: `${BASE}/about-sk` },
          { language: 'cs', route: otherChannel, url: `${BASE}/about-b2b` },
        ],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/terms`]);
      expect(selection.ineligible.map(({ reason }) => reason).toSorted()).toEqual([
        'CONTENT_NOT_PUBLISHED',
        'CONTENT_SCOPE_MISMATCH',
        'CONTENT_SCOPE_MISMATCH',
      ]);
    }),
  );

  it.effect('takes no other scope of a subject in place of the selection one application withdrew (#1746)', () =>
    Effect.gen(function* noFallback() {
      const own = contentPage(31, 'terms', {
        _tag: 'StorefrontContentScope',
        channel: 'B2C',
        storefrontAppId: 'shop-cz',
      });
      const tenantWide = contentPage(31, 'terms');
      // The application's page is its own selection; the Tenant publishes the same subject and use for everyone.
      const inventory = [home(), { language: 'cs', route: own, url: `${BASE}/terms` }];
      const before = yield* select({
        content: [
          { language: 'cs', route: own },
          { language: 'cs', route: tenantWide },
        ],
        inventory,
      });
      expect(urlsOf(before)).toEqual([`${BASE}/`, `${BASE}/terms`]);
      const withdrawn = yield* select({ content: [{ language: 'cs', route: tenantWide }], inventory });
      expect(urlsOf(withdrawn)).toEqual([`${BASE}/`]);
      expect(withdrawn.resolved.map(({ route }) => routeKind(route))).toEqual(['homepage']);
    }),
  );

  it.effect('does not list a language the site scope does not approve', () =>
    Effect.gen(function* unapproved() {
      const selection = yield* select({
        inventory: [home(), { language: 'de', route: homepage, url: `${BASE}/de/` }],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.ineligible.map(({ reason }) => reason)).toEqual(['LANGUAGE_NOT_APPROVED']);
    }),
  );

  it.effect('leaves an address of another preferred host to its own target and never lists it here', () =>
    Effect.gen(function* movedHost() {
      const route = product(1);
      const selection = yield* select({
        addresses: [
          home(),
          home('de', 'https://shop.example.de/'),
          { language: 'de', route, url: 'https://shop.example.de/p/kocher' },
        ],
        disclosed: new Set([keyOf(route, 'de')]),
        inventory: [home('cs'), home('de', `${BASE}/de/`), { language: 'de', route, url: `${BASE}/de/p/kocher` }],
        scopes: BOTH,
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.ineligible.map(({ reason }) => reason)).toEqual(['OUTSIDE_SITE_SCOPE', 'OUTSIDE_SITE_SCOPE']);
    }),
  );

  it.effect('keeps two approved path boundaries of one host apart', () =>
    Effect.gen(function* boundaries() {
      const shop = sitemapContext({ siteArea: { host: 'obchod.cz', pathPrefix: '/shop' } });
      const selection = yield* select(
        {
          content: [{ language: 'cs', route: contentPage(31) }],
          inventory: [
            { language: 'cs', route: homepage, url: `${BASE}/shop/` },
            { language: 'cs', route: contentPage(31), url: `${BASE}/blog/terms` },
          ],
          scopes: [{ host: 'obchod.cz', languages: ['cs'], pathPrefix: '/shop' }],
        },
        shop,
      );
      // The blog page is another boundary of the same host: it is an answer for another scope, never listed here.
      expect(urlsOf(selection)).toEqual([`${BASE}/shop/`]);
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['OWNER_CONFLICT']);
      expect(Option.isNone(selection.completeness)).toBe(true);
    }),
  );
});

describe('Evidence and completeness (#1726)', () => {
  it.effect('states completeness only when both owners vouch for their sets and every candidate has an answer', () =>
    Effect.gen(function* established() {
      const selection = yield* select({ inventory: [home()] });
      expect(Option.isSome(selection.completeness)).toBe(true);
      expect(selection.shortfalls).toEqual([]);
      expect(selection.resolved).toHaveLength(1);
    }),
  );

  it.effect(
    'does not claim completeness when the inventory is only paged through, without the owner stating it complete',
    () =>
      Effect.gen(function* notStated() {
        const selection = yield* select({ inventory: [home()], inventoryCompleteness: 'not-established', pageSize: 1 });
        expect(Option.isNone(selection.completeness)).toBe(true);
        expect(selection.shortfalls).toHaveLength(1);
        // What the owner did list is true; what it did not list is not turned into a removal.
        expect(urlsOf(selection)).toEqual([`${BASE}/`]);
        expect(selection.ineligible).toEqual([]);
      }),
  );

  it.effect(
    'reads every page of the inventory and counts the final page only after the owner states completeness',
    () =>
      Effect.gen(function* paged() {
        const disclosed = new Set([1, 2, 3, 4].map((n) => keyOf(product(n), 'cs')));
        const inventory = [
          home(),
          ...[1, 2, 3, 4].map((n) => ({ language: 'cs', route: product(n), url: `${BASE}/p/${String(n)}` })),
        ];
        const selection = yield* select({ disclosed, inventory, pageSize: 2 });
        expect(selection.resolved).toHaveLength(5);
        expect(Option.isSome(selection.completeness)).toBe(true);
      }),
  );

  it.effect('discards the items of a traversal that broke off and names no removal', () =>
    Effect.gen(function* interrupted() {
      const selection = yield* select({
        disclosed: new Set([keyOf(product(1), 'cs')]),
        inventory: [
          home(),
          { language: 'cs', route: product(1), url: `${BASE}/p/1` },
          { language: 'cs', route: product(2), url: `${BASE}/p/2` },
        ],
        inventoryTraversal: 'incomplete-after-first',
        pageSize: 1,
      });
      expect(Option.isNone(selection.completeness)).toBe(true);
      expect(selection.shortfalls).toHaveLength(1);
      expect(selection.ineligible).toEqual([]);
      // Only the homepage, which needs no inventory entry, is judged; nothing read before the break is trusted.
      expect(selection.resolved.map(({ route }) => routeKind(route))).toEqual(['homepage']);
    }),
  );

  it.effect(
    'keeps a candidate whose public use nobody could verify out of the set and out of the removals, and the set unproven',
    () =>
      Effect.gen(function* unresolved() {
        const selection = yield* select({
          disclosed: new Set([keyOf(product(1), 'cs')]),
          disclosureDown: new Set([keyOf(product(2), 'cs')]),
          inventory: [
            home(),
            { language: 'cs', route: product(1), url: `${BASE}/p/1` },
            { language: 'cs', route: product(2), url: `${BASE}/p/2` },
          ],
        });
        expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/p/1`]);
        expect(selection.missing.map(({ reason }) => reason)).toEqual(['OWNER_UNAVAILABLE']);
        expect(selection.ineligible).toEqual([]);
        expect(Option.isNone(selection.completeness)).toBe(true);
        expect(JSON.stringify(selection.missing)).not.toContain('/p/2');
      }),
  );

  it.effect('keeps resolved, confirmed ineligible and missing evidence apart for every candidate', () =>
    Effect.gen(function* apart() {
      const selection = yield* select({
        disclosed: new Set([keyOf(product(1), 'cs')]),
        disclosureDown: new Set([keyOf(product(3), 'cs')]),
        inventory: [
          home(),
          { language: 'cs', route: product(1), url: `${BASE}/p/1` },
          { language: 'cs', route: product(2), url: `${BASE}/p/2` },
          { language: 'cs', route: product(3), url: `${BASE}/p/3` },
        ],
      });
      expect(selection.resolved.map(({ route }) => routeKind(route))).toEqual(['homepage', 'product']);
      expect(selection.ineligible.map(({ reason }) => reason)).toEqual(['NOT_DISCLOSED']);
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['OWNER_UNAVAILABLE']);
      const keys = [...selection.resolved, ...selection.ineligible, ...selection.missing].map(({ key }) => key);
      expect(new Set(keys).size).toBe(keys.length);
    }),
  );

  it.effect('does not count the Content set as proven when its owner did not state it complete', () =>
    Effect.gen(function* contentUnproven() {
      const page = contentPage(31);
      const selection = yield* select({
        content: [{ language: 'cs', route: page }],
        contentCompleteness: 'not-established',
        inventory: [home(), { language: 'cs', route: page, url: `${BASE}/terms` }],
      });
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['CONTENT_SET_NOT_ESTABLISHED']);
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(Option.isNone(selection.completeness)).toBe(true);
    }),
  );

  it.effect('selects nothing for two route targets that claim one address and names no winner', () =>
    Effect.gen(function* conflict() {
      const selection = yield* select({
        disclosed: new Set([keyOf(product(1), 'cs'), keyOf(product(2), 'cs')]),
        inventory: [
          home(),
          { language: 'cs', route: product(1), url: `${BASE}/p/same` },
          { language: 'cs', route: product(2), url: `${BASE}/p/same` },
        ],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['ADDRESS_CONFLICT', 'ADDRESS_CONFLICT']);
      expect(Option.isNone(selection.completeness)).toBe(true);
    }),
  );

  it.effect('selects nothing when the resolution and the inventory give two addresses at one revision', () =>
    Effect.gen(function* split() {
      const route = product(1);
      const selection = yield* select({
        addresses: [home(), { language: 'cs', route, url: `${BASE}/p/x` }],
        disclosed: new Set([keyOf(route, 'cs')]),
        inventory: [home(), { language: 'cs', route, url: `${BASE}/p/y` }],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['ADDRESS_CONFLICT']);
    }),
  );

  it.effect('does not list an address that the owner states but its complete inventory does not cover', () =>
    Effect.gen(function* uncovered() {
      const page = contentPage(5);
      const selection = yield* select({
        addresses: [home(), { language: 'cs', route: page, url: `${BASE}/terms` }],
        content: [{ language: 'cs', route: page }],
        inventory: [home()],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['INVENTORY_DOES_NOT_COVER']);
      expect(Option.isNone(selection.completeness)).toBe(true);
    }),
  );

  it.effect(
    'lists the approved homepage although a complete inventory does not list it, and still judges a claim it makes',
    () =>
      Effect.gen(function* rooted() {
        // The homepage is the approved presentation root of the application, not an assignment of the inventory (#1726).
        const unlisted = yield* select({ addresses: [home()], inventory: [] });
        expect(urlsOf(unlisted)).toEqual([`${BASE}/`]);
        expect(unlisted.missing).toEqual([]);
        expect(Option.isSome(unlisted.completeness)).toBe(true);
        const split = yield* select({ addresses: [home()], inventory: [home('cs', `${BASE}/other/`)] });
        expect(split.missing.map(({ reason }) => reason)).toEqual(['ADDRESS_CONFLICT']);
      }),
  );

  it.effect('lists no homepage in a language the owner has no address for, and invents none', () =>
    Effect.gen(function* noGerman() {
      const selection = yield* select({ inventory: [home('cs')], scopes: BOTH });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.ineligible.map(({ language, reason }) => [language, reason])).toEqual([
        ['de', 'ADDRESS_NOT_FOUND'],
      ]);
    }),
  );

  it.effect('lists a Product Category only with its owner disclosure, exactly as a Product', () =>
    Effect.gen(function* categories() {
      const open = category(21);
      const closed = category(22);
      const selection = yield* select({
        disclosed: new Set([keyOf(open, 'cs')]),
        inventory: [
          home(),
          { language: 'cs', route: open, url: `${BASE}/c/kitchen` },
          { language: 'cs', route: closed, url: `${BASE}/c/hidden` },
        ],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/c/kitchen`]);
      expect(selection.ineligible.map(({ reason }) => reason)).toEqual(['NOT_DISCLOSED']);
    }),
  );
});

describe('Another application, another owner (#1726)', () => {
  it.effect('rejects an inventory that lists an address of another host as an answer for another scope', () =>
    Effect.gen(function* foreign() {
      const selection = yield* select({
        content: [{ language: 'cs', route: contentPage(31) }],
        inventory: [home(), { language: 'cs', route: contentPage(31), url: 'https://other-shop.example/terms' }],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`]);
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['OWNER_CONFLICT']);
      expect(JSON.stringify(selection)).not.toContain('other-shop.example');
    }),
  );

  it.effect('rejects an answer for another route target, another language or another owner than the one asked', () =>
    Effect.gen(function* echo() {
      const asked = product(1);
      const world = (lie: {
        readonly language?: string;
        readonly owner?: 'CONTENT';
        readonly route?: RouteTarget;
      }) => ({
        disclosed: new Set([keyOf(asked, 'cs')]),
        inventory: [home(), { language: 'cs', route: asked, url: `${BASE}/p/1` }],
        lies: new Map([[keyOf(asked, 'cs'), lie]]),
        scopes: BOTH,
      });
      for (const lie of [{ route: product(2) }, { language: 'de' }, { owner: 'CONTENT' as const }]) {
        const selection = yield* select(world(lie));
        expect(selection.missing.map(({ reason }) => reason)).toEqual(['OWNER_CONFLICT']);
        expect(urlsOf(selection)).not.toContain(`${BASE}/p/1`);
      }
    }),
  );

  it.effect('stops when the owner does not list the site scope as approved', () =>
    Effect.gen(function* notApproved() {
      const stopped = yield* select({
        inventory: [home()],
        scopes: [{ host: 'obchod.sk', languages: ['sk'], pathPrefix: '/' }],
      }).pipe(Effect.flip);
      expect(stopped.reason).toBe('CONTEXT_NOT_VERIFIED');
      expect(stopped.code).toBe('SCOPE_NOT_APPROVED');
    }),
  );

  it.effect('stops when the owner refuses the context, at its scopes or at its inventory', () =>
    Effect.gen(function* refused() {
      for (const world of [{ scopes: 'refused' as const }, { inventoryTraversal: 'refused' as const }]) {
        const stopped = yield* select(world).pipe(Effect.flip);
        expect(stopped.reason).toBe('OWNER_REFUSED_CONTEXT');
      }
    }),
  );

  it.effect('stops with a missing fact when the scopes cannot be read', () =>
    Effect.gen(function* scopesDown() {
      const stopped = yield* select({ scopes: 'down' }).pipe(Effect.flip);
      expect(stopped.reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
    }),
  );

  it.effect('reads nothing and stops when no owner contract is admitted (the production composition)', () =>
    Effect.gen(function* unavailable() {
      const stopped = yield* selectCandidates(sitemapContext()).pipe(
        Effect.provideContext(
          yield* Layer.build(
            Layer.mergeAll(
              SiteScopesPortUnavailable,
              ContentSelectionPortUnavailable,
              DisclosurePortUnavailable,
              SitemapContentReadPortUnavailable,
            ),
          ),
        ),
        Effect.flip,
      );
      expect(stopped.reason).toBe('MANDATORY_FACT_UNVERIFIABLE');
      expect(stopped.code).toBe('EVIDENCE_MISSING');
    }),
  );

  it.effect('does not depend on a price, an availability or a feed exclusion of the page', () =>
    Effect.gen(function* optional() {
      // Pricing, availability and the Catalog sellable list all answer an outage or are never read: the page still lists.
      const route = product(1);
      const selection = yield* select({
        disclosed: new Set([keyOf(route, 'cs')]),
        inventory: [home(), { language: 'cs', route, url: `${BASE}/p/1` }],
      });
      expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/p/1`]);
    }),
  );

  it.effect('gives the same selection for the same facts in any order of the owner lists', () =>
    Effect.gen(function* deterministic() {
      const disclosed = new Set([1, 2, 3].map((n) => keyOf(product(n), 'cs')));
      const entries = [1, 2, 3].map((n) => ({ language: 'cs', route: product(n), url: `${BASE}/p/${String(n)}` }));
      const forward = yield* select({ disclosed, inventory: [home(), ...entries] });
      const backward = yield* select({ disclosed, inventory: [...entries.toReversed(), home()], pageSize: 2 });
      expect(urlsOf(backward)).toEqual(urlsOf(forward));
    }),
  );
});

describe('Evidence of an owner answer', () => {
  it.effect('names the evidence of every answer the selection rests on', () =>
    Effect.gen(function* evidence() {
      const selection = yield* select({ inventory: [home()] });
      const references = selection.evidence.map(({ reference }) => reference);
      expect(references).toContain('scopes');
      expect(references).toContain('inventory-complete');
      expect(references).toContain('content-complete');
      expect(selection.evidence.every(({ owner }) => owner.length > 0)).toBe(true);
      expect(evidenceOf('STOREFRONT_ADDRESSES').owner).toBe('STOREFRONT_ADDRESSES');
    }),
  );
});

describe('Which owner may state which answer (#1726)', () => {
  const product1 = product(1);
  const world = (override: SitemapWorld): SitemapWorld => ({
    disclosed: new Set([keyOf(product1, 'cs')]),
    inventory: [home(), { language: 'cs', route: product1, url: `${BASE}/p/1` }],
    ...override,
  });

  it.effect('does not take a disclosure of another owner for the disclosure of Assortment', () =>
    Effect.gen(function* disclosure() {
      // Pricing "discloses" the Product: its word is no disclosure, so the Product is not listed and the set is not proven.
      const given = yield* select(world({ disclosureBy: new Map([[keyOf(product1, 'cs'), 'PRICING']]) }));
      expect(urlsOf(given)).toEqual([`${BASE}/`]);
      expect(given.missing.map(({ reason }) => reason)).toEqual(['OWNER_CONFLICT']);
      expect(Option.isNone(given.completeness)).toBe(true);
      // And Pricing "refusing" it is no confirmed absence either: nothing is quietly dropped.
      const refused = yield* select(
        world({ disclosed: new Set(), disclosureBy: new Map([[keyOf(product1, 'cs'), 'PRICING']]) }),
      );
      expect(refused.ineligible).toEqual([]);
      expect(refused.missing.map(({ reason }) => reason)).toEqual(['OWNER_CONFLICT']);
    }),
  );

  it.effect('does not take the absence an owner of another kind states for an absent address', () =>
    Effect.gen(function* absent() {
      const selection = yield* select(
        world({
          absent: new Map([[keyOf(product1, 'cs'), 'NOT_PUBLIC' as const]]),
          absentBy: new Map([[keyOf(product1, 'cs'), 'PRICING' as const]]),
        }),
      );
      expect(selection.ineligible).toEqual([]);
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['OWNER_CONFLICT']);
      expect(Option.isNone(selection.completeness)).toBe(true);
    }),
  );
});

describe('The published read of a Content page (#1726 rule 12)', () => {
  const page = contentPage(5);
  const key = keyOf(page, 'cs');
  const world = (override: SitemapWorld = {}): SitemapWorld => ({
    content: [{ language: 'cs', route: page }],
    inventory: [home(), { language: 'cs', route: page, url: `${BASE}/terms` }],
    ...override,
  });

  it.effect('lists a page the Content set lists only after its published Read succeeded, and names that evidence', () =>
    Effect.gen(function* read() {
      const selection = yield* select(world());
      expect(urlsOf(selection)).toEqual([`${BASE}/`, `${BASE}/terms`]);
      expect(selection.evidence.map(({ reference }) => reference)).toContain(`read-${key}`);
    }),
  );

  it.effect(
    'does not list a page whose Read failed or whose text is not published, and never fills it in from the set',
    () =>
      Effect.gen(function* failed() {
        const down = yield* select(world({ contentRead: new Map([[key, 'down' as const]]) }));
        expect(urlsOf(down)).toEqual([`${BASE}/`]);
        expect(down.missing.map(({ reason }) => reason)).toEqual(['OWNER_UNAVAILABLE']);
        expect(Option.isNone(down.completeness)).toBe(true);
        const withdrawn = yield* select(world({ contentRead: new Map([[key, 'absent' as const]]) }));
        expect(urlsOf(withdrawn)).toEqual([`${BASE}/`]);
        expect(withdrawn.ineligible.map(({ reason }) => reason)).toEqual(['CONTENT_NOT_PUBLISHED']);
        expect(Option.isSome(withdrawn.completeness)).toBe(true);
        const foreign = yield* select(world({ contentRead: new Map([[key, 'another-owner' as const]]) }));
        expect(foreign.missing.map(({ reason }) => reason)).toEqual(['OWNER_CONFLICT']);
      }),
  );

  it.effect('stops when the Content owner refuses the Read of the context', () =>
    Effect.gen(function* refused() {
      const stopped = yield* select(world({ contentRead: new Map([[key, 'refused' as const]]) })).pipe(Effect.flip);
      expect([stopped.code, stopped.reason]).toEqual(['OWNER_REFUSED', 'OWNER_REFUSED_CONTEXT']);
    }),
  );

  it.effect('leaves every Content page unproven while no Read is admitted (the production composition)', () =>
    Effect.gen(function* unavailable() {
      const selection = yield* selectCandidates(sitemapContext()).pipe(
        Effect.provideContext(
          yield* Layer.build(Layer.merge(sitemapWorldPorts(world()), SitemapContentReadPortUnavailable)),
        ),
      );
      expect(selection.missing.map(({ reason }) => reason)).toEqual(['CAPABILITY_MISSING']);
      expect(Option.isNone(selection.completeness)).toBe(true);
    }),
  );
});
