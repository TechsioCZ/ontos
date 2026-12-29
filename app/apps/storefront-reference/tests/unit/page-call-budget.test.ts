import { CUSTOMER_SESSION_COOKIE } from '@app/storefront-foundation/bff';
import { PURCHASE_MEDIA_TYPE, PURCHASE_QUANTITY_HEADER } from '../../src/storefront/purchase-media-type.ts';
import { MAXIMUM_CHECKED_LINKS } from '@app/storefront-foundation/render';
import type { RenderProduct } from '@app/storefront-foundation/render/view';
import { Layer, Effect, FiberSet, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { Hono } from 'hono';

import { answerPurchase } from '../../src/bff/purchase-response.ts';
import { FrameworkScripts } from '../../src/bff/framework-scripts.ts';
import { releasedPageOf } from '../../src/bff/page-handoff.ts';
import { serveStorefrontRequest } from '../../src/entry.storefront-backend.ts';

import {
  fullContentPageCalls,
  fullHomepageCalls,
  fullPageCalls,
  fullProductPageCalls,
  PAGE_CALL_HARD_LIMIT,
  pageCallBudget,
  pageFitsLimit,
  RETRY_HEADROOM,
} from '../../src/bff/page-call-budget.ts';
import { checkStorefrontStartup } from '../../src/bff/startup-checks.ts';
import { decideWithin } from '../../src/bff/storefront-guard.ts';
import { productWorld, unconfirmedVariantId, variantId } from '../support/product-page-world.ts';
import type { ProductWorldOptions } from '../support/product-page-world.ts';

const UNBOUNDED = 10_000;
const DEEP_LINK = `variant=${variantId}`;

/** A Market the owner offers and the deployment does not state, so it is the visitor's own choice. */
const CHOSEN_MARKET = 'ontos-market=33333333-3333-4333-8333-333333333333:55555555-5555-4555-8555-555555555555';

const ask = (rawPath: string, rawQuery: string, cookie?: string) => ({
  headers: new Headers(cookie === undefined ? { host: 'shop.example.test' } : { cookie, host: 'shop.example.test' }),
  method: 'GET',
  rawPath,
  rawQuery,
});

/** One request of a page, the Product page unless another is named, with the world's owners and the calls it is given. */
const request = (options: ProductWorldOptions, calls: number, rawQuery: string, path?: string, cookie?: string) => {
  const world = productWorld(options);
  return Effect.flatMap(Layer.build(world.layer), (services) =>
    Effect.provideContext(decideWithin(calls)(ask(path ?? world.productPath, rawQuery, cookie)), services),
  ).pipe(Effect.map((decision) => ({ decision, profile: world.profile, reads: world.reads() })));
};

/** Every API read inside decideWithin. The production entrypoint supplies the composed answer directly. */
const callsOf = ({ reads }: { readonly reads: readonly unknown[] }) => reads.length;

/** The Market of a visitor who chose one: what the owner offers, then theirs. */
const CHOSEN = 2;
/** A target proved a page: the gate and its owner's one read. */
const TARGET = 2;
/** The checks of the links of one text that holds as many as are checked. */

const countOf = (seen: readonly { readonly url: URL }[], tail: string) =>
  seen.filter(({ url }) => url.pathname.endsWith(tail)).length;

interface Scenario {
  readonly deep: boolean;
  readonly homepageUses?: readonly string[];
  readonly languages: NonNullable<ProductWorldOptions['languages']>;
  readonly links: number;
  readonly name: string;
  readonly uses: readonly string[];
}

const SCENARIOS: readonly Scenario[] = [
  { deep: false, languages: ['cs'], links: 0, name: 'one language, no Content, no deep link', uses: [] },
  { deep: true, languages: ['cs'], links: 0, name: 'one language and a deep link', uses: [] },
  { deep: false, languages: ['cs', 'en'], links: 0, name: 'two languages', uses: [] },
  { deep: false, languages: ['cs'], links: 0, name: 'one Content use with no links', uses: ['product-description'] },
  {
    deep: true,
    languages: ['cs', 'en'],
    links: 3,
    name: 'two languages, Content with 3 links, deep link',
    uses: ['product-description'],
  },
  {
    deep: true,
    languages: ['cs', 'en'],
    links: MAXIMUM_CHECKED_LINKS,
    name: 'the reference deployment at its fullest',
    uses: ['product-description'],
  },
  {
    deep: true,
    homepageUses: ['home'],
    languages: ['cs', 'en', 'de', 'sk'],
    links: MAXIMUM_CHECKED_LINKS,
    name: 'four languages and a verified homepage breadcrumb',
    uses: ['product-description'],
  },
  {
    deep: true,
    languages: ['cs', 'en', 'de'],
    links: MAXIMUM_CHECKED_LINKS,
    name: 'three languages and two Content uses at their fullest',
    uses: ['product-description', 'product-guide'],
  },
];

// C2-F24, M1: the budget is the measured cost of the fullest page, and a page never costs more than it says
it.effect('measures what a Product page spends, and the formula of the budget is that measure', () =>
  Effect.gen(function* measure() {
    const spent: Record<string, number> = {};
    for (const scenario of SCENARIOS) {
      const done = yield* request(scenario, UNBOUNDED, scenario.deep ? DEEP_LINK : '');
      expect(done.decision.kind).toBe('RENDER');
      const calls = callsOf(done);
      spent[scenario.name] = calls;
      const expected = 2 + TARGET + (scenario.deep ? TARGET + 2 : 0) + scenario.uses.length;
      expect(done.reads.filter(({ url }) => url.pathname.includes('/products/%2F')).length, scenario.name).toBe(1);
      expect({ calls, name: scenario.name }).toEqual({ calls: expected, name: scenario.name });
      // The deployment's own formula covers every scenario, and is exact for the fullest one.
      expect(fullProductPageCalls(done.profile)).toBeGreaterThanOrEqual(calls + 1);
    }
    expect(Object.keys(spent)).toHaveLength(SCENARIOS.length);
    expect(spent['the reference deployment at its fullest']).toBe(9);
    const reference = productWorld({ languages: ['cs', 'en'] }).profile;
    expect(fullProductPageCalls(reference)).toBe(10);
    expect(fullPageCalls(reference)).toBe(10);
    expect(pageCallBudget(reference)).toBe(10 + RETRY_HEADROOM);
    expect(pageCallBudget(reference)).toBeLessThanOrEqual(PAGE_CALL_HARD_LIMIT);
  }),
);

// #2232: the price and the availability are one call each, only for a named Variant, and never for a page without one
it.effect(
  'spends exactly one call on the price and one on the availability of a named Variant, and none otherwise',
  () =>
    Effect.gen(function* purchaseCalls() {
      const named = yield* request({ languages: ['cs'] }, UNBOUNDED, DEEP_LINK);
      expect(countOf(named.reads, '/price')).toBe(1);
      expect(countOf(named.reads, '/availability')).toBe(1);
      const plain = yield* request({ languages: ['cs'] }, UNBOUNDED, '');
      expect(countOf(plain.reads, '/price')).toBe(0);
      expect(countOf(plain.reads, '/availability')).toBe(0);
      // Exact Variant selection verifies the target before reading price and availability.
      expect(callsOf(named) - callsOf(plain)).toBe(TARGET + 2);
    }),
);

// The budget is for every visitor: one who chose a Market costs the read of what the owner offers, and then theirs
it.effect('covers the fullest page of a visitor who chose a Market of their own', () =>
  Effect.gen(function* chosen() {
    const options = { languages: ['cs', 'en'], links: MAXIMUM_CHECKED_LINKS } as const;
    const plain = yield* request(options, UNBOUNDED, DEEP_LINK);
    const done = yield* request(options, UNBOUNDED, DEEP_LINK, undefined, CHOSEN_MARKET);
    expect(done.decision.kind).toBe('RENDER');
    expect(
      countOf(
        done.reads.filter(({ url }) => !url.searchParams.has('view')),
        '/context',
      ),
    ).toBe(2);
    expect(callsOf(done)).toBe(callsOf(plain) + 1);
    expect(fullProductPageCalls(done.profile)).toBe(callsOf(done));
    const budgeted = yield* request(options, pageCallBudget(done.profile), DEEP_LINK, undefined, CHOSEN_MARKET);
    expect(budgeted.decision.kind).toBe('RENDER');
  }),
);

// M1: a page that has fewer calls than it needs is an outage; it is never a page missing the part that came late
it.effect('never releases a page missing a part for want of calls: it is whole or it is a 503', () =>
  Effect.gen(function* starve() {
    const worlds: readonly ProductWorldOptions[] = [
      // Every optional part comes last (the Content, its links, the price and the availability).
      { languages: ['cs'], links: 3 },
      // The alternate languages are asked beside the page's own facts.
      { languages: ['cs', 'en'], links: 3 },
    ];
    for (const options of worlds) {
      const whole = yield* request(options, UNBOUNDED, DEEP_LINK);
      expect(whole.decision.kind).toBe('RENDER');
      const needed = callsOf(whole);
      const view = whole.decision.kind === 'RENDER' ? whole.decision.view.page : undefined;
      expect(view?.head.alternates).toHaveLength(options.languages?.length === 2 ? 2 : 0);
      expect(view?.contents).toHaveLength(1);
      expect(view?.product?.purchase?.price).toBeDefined();
      for (let calls = 0; calls <= needed; calls += 1) {
        const answered = yield* request(options, calls, DEEP_LINK);
        if (calls < needed) {
          expect({ calls, kind: answered.decision.kind }).toEqual({ calls, kind: 'ANSWER' });
          expect(answered.decision.kind === 'ANSWER' && answered.decision.response.status).toBe(503);
        } else {
          expect(answered.decision.kind === 'RENDER' && answered.decision.view.page).toEqual(view);
        }
      }
    }
  }),
);

it('keeps the hard limit above what the reference deployment needs, and finds the deployment that exceeds it', () => {
  const reference = productWorld({ languages: ['cs', 'en'] }).profile;
  expect(pageFitsLimit(reference)).toBe(true);
  const oversized = productWorld({
    languages: ['cs', 'en', 'de'],
    uses: Array.from({ length: 42 }, (_, n) => `use-${n}`),
  }).profile;
  expect(fullProductPageCalls(oversized)).toBe(CHOSEN + 1 + 2 * TARGET + 2 + 42);
  expect(pageFitsLimit(oversized)).toBe(false);
  expect(pageCallBudget(oversized)).toBe(PAGE_CALL_HARD_LIMIT);
});

it.effect('does not spend requests for enabled languages without assigned addresses', () =>
  Effect.gen(function* sparseLanguages() {
    const world = productWorld({ languages: ['cs'], unassigned: 199, uses: ['a', 'b'] });
    expect(world.profile.languages).toHaveLength(200);
    const services = yield* Layer.build(world.layer);
    yield* checkStorefrontStartup.pipe(Effect.provideContext(services));
    const decision = yield* decideWithin(pageCallBudget(world.profile))(ask(world.productPath, '')).pipe(
      Effect.provideContext(services),
    );
    expect(decision.kind === 'RENDER' && decision.view.page.head.alternates).toEqual([]);
    const addresses = world
      .reads()
      .filter(({ url }) => url.pathname.endsWith(`/products/${encodeURIComponent(world.productPath)}`));
    expect(addresses).toHaveLength(1);
    expect(addresses[0]?.url.searchParams.has('path')).toBe(false);
  }),
);

it.effect('retains the primary without emitting a partial set when the edge reaches its limit', () =>
  Effect.gen(function* incomplete() {
    const done = yield* request(
      { alternateStatus: 'LIMIT_REACHED', unassigned: 49, xDefaultLanguage: 'en' },
      PAGE_CALL_HARD_LIMIT,
      '',
    );
    expect(done.decision.kind === 'RENDER' && done.decision.view.page.head.alternates).toEqual([]);
    expect(done.decision.kind === 'RENDER' && done.decision.view.page.head.xDefault).toBeUndefined();
  }),
);

const HOMEPAGE = '/cs';
const ARTICLE = '/cs/cs-c/o-nas';

interface PageScenario {
  readonly options: ProductWorldOptions;
  readonly path: string;
}

/** The fullest page of the two kinds that are not a Product page, in deployments whose Product page is small. */
const OTHER_PAGES: readonly (PageScenario & { readonly calls: number; readonly name: string })[] = [
  {
    calls: 1 + 1 + 3,
    name: 'a homepage with one Content use',
    options: { homepageUses: ['about-us'], languages: ['cs'], links: MAXIMUM_CHECKED_LINKS, uses: [] },
    path: HOMEPAGE,
  },
  {
    calls: 1 + 1 + 2 * 4,
    name: 'a homepage with two Content uses in two languages',
    options: {
      homepageUses: ['about-us', 'news'],
      languages: ['cs', 'en'],
      links: MAXIMUM_CHECKED_LINKS,
      uses: [],
    },
    path: HOMEPAGE,
  },
  {
    calls: 1 + 1 + 2 * TARGET,
    name: 'an article in one language',
    options: { languages: ['cs'], links: MAXIMUM_CHECKED_LINKS, uses: [] },
    path: ARTICLE,
  },
  {
    calls: 1 + 1 + 2 * TARGET,
    name: 'an article in three languages',
    options: { languages: ['cs', 'en', 'de'], links: MAXIMUM_CHECKED_LINKS, uses: [] },
    path: ARTICLE,
  },
];

// M1: a page of any kind is served under the budget of its deployment, however many links its texts hold
it.effect.each(OTHER_PAGES)('serves $name at its fullest under the budget of its deployment', (page) =>
  Effect.gen(function* measure() {
    const whole = yield* request(page.options, UNBOUNDED, '', page.path);
    expect(whole.decision.kind).toBe('RENDER');
    expect(callsOf(whole)).toBe(page.calls);
    expect(fullPageCalls(whole.profile)).toBeGreaterThanOrEqual(page.calls);
    const budgeted = yield* request(page.options, pageCallBudget(whole.profile), '', page.path);
    expect(budgeted.decision.kind).toBe('RENDER');
    // one call fewer than it needs is an outage, not a page with a link missing
    const starved = yield* request(page.options, page.calls - 1, '', page.path);
    expect(starved.decision.kind === 'ANSWER' && starved.decision.response.status).toBe(503);
  }),
);

it('sizes the budget from the worst page of every kind, and refuses the deployment whose homepage exceeds it', () => {
  const homepage = productWorld({
    homepageUses: Array.from({ length: 16 }, (_, n) => `use-${n}`),
    languages: ['cs'],
    uses: [],
  }).profile;
  expect(fullHomepageCalls(homepage)).toBe(CHOSEN + 1 + 16 * 3);
  expect(fullPageCalls(homepage)).toBe(fullHomepageCalls(homepage));
  expect(pageFitsLimit(homepage)).toBe(false);
  const articleOnly = productWorld({ languages: ['cs'], uses: [] }).profile;
  expect(fullContentPageCalls()).toBe(CHOSEN + 1 + 2 * TARGET);
  expect(fullPageCalls(articleOnly)).toBe(fullProductPageCalls(articleOnly));
});

it.effect('refuses an unsupported Category address for no more calls than proving a target takes', () =>
  Effect.gen(function* category() {
    const world = { languages: ['cs'], uses: [] } as const;
    const answered = yield* request(world, UNBOUNDED, '', '/cs/cs-g/naradi');
    expect(answered.decision.kind === 'ANSWER' && answered.decision.response.status).toBe(404);
    expect(callsOf(answered)).toBeLessThanOrEqual(1 + 1 + TARGET);
  }),
);

it.effect('serves framework assets without spending shared API calls', () => {
  const world = productWorld();
  return Effect.gen(function* assets() {
    const run = yield* FiberSet.makeRuntimePromise<Effect.Services<ReturnType<typeof serveStorefrontRequest>>>().pipe(
      Effect.provideContext(yield* Layer.build(Layer.merge(world.layer, FrameworkScripts.layer))),
    );
    const app = new Hono();
    app.use('*', async (context, next) => Option.getOrUndefined(await run(serveStorefrontRequest(context, next))));
    app.all('*', () => new Response('asset'));
    for (const path of ['/static/main.js', '/favicon.ico']) {
      const response = yield* Effect.promise(
        async () => await app.request(`https://shop.example.test${path}`, { headers: { host: 'shop.example.test' } }),
      );
      expect(response.status).toBe(200);
    }
    expect(world.reads()).toHaveLength(0);
  });
});

/** One request through the server's own entry, and what the Storefront API was asked for it. */
const serveOnce = (options: ProductWorldOptions, query: string, path?: string) => {
  const world = productWorld(options);
  return Effect.gen(function* serve() {
    const run = yield* FiberSet.makeRuntimePromise<Effect.Services<ReturnType<typeof serveStorefrontRequest>>>().pipe(
      Effect.provideContext(yield* Layer.build(Layer.merge(world.server, FrameworkScripts.layer))),
    );
    const app = new Hono();
    app.use('*', async (context, next) => Option.getOrUndefined(await run(serveStorefrontRequest(context, next))));
    let product: RenderProduct | undefined;
    app.all('*', async (context) => {
      product = Option.getOrUndefined(await run(releasedPageOf(context)))?.product;
      return new Response('rendered');
    });
    const response = yield* Effect.promise(
      async () =>
        await app.request(`https://shop.example.test${path ?? world.productPath}${query}`, {
          headers: { host: 'shop.example.test' },
        }),
    );
    return { location: response.headers.get('location'), product, reads: world.reads(), status: response.status };
  });
};

it.effect('refuses a plain product response to a localized request without retrying discovery', () =>
  Effect.gen(function* missingContext() {
    const response = yield* serveOnce({ plainProduct: true }, '');
    expect(response).toMatchObject({ location: null, status: 503 });
    expect(response.reads).toHaveLength(1);
  }),
);

// #2372: what a link says wrong of a Variant is told only once the API disclosed the Product, for the same one read
it.effect.each([
  { name: 'an empty Variant', query: '?variant=' },
  { name: 'a repeated Variant', query: `?${DEEP_LINK}&${DEEP_LINK}` },
  { name: 'a value that is no identifier', query: '?variant=nope' },
])('refuses $name after the one read of the Product, which it does not ask about the Variant', ({ query }) =>
  Effect.gen(function* invalid() {
    for (const path of [undefined, '/cs/cs-p/old']) {
      // The API sees no selection and returns FOUND. Only the storefront can refuse the link.
      const refused = yield* serveOnce({}, query, path);
      expect(refused).toMatchObject({ location: null, status: 404 });
      expect(refused.reads).toHaveLength(1);
      expect(refused.reads[0]?.url.searchParams.has('variantId')).toBe(false);
      expect(yield* serveOnce({ addressOutage: true }, query, path)).toMatchObject({ location: null, status: 503 });
    }
  }),
);

it.effect('refuses an answer that does not confirm the exact Variant it was asked for', () =>
  Effect.gen(function* unconfirmed() {
    for (const path of [undefined, '/cs/cs-p/old']) {
      const answered = yield* serveOnce({}, `?variant=${unconfirmedVariantId}`, path);
      expect(answered).toMatchObject({ location: null, status: 503 });
      expect(answered.reads).toHaveLength(1);
      expect(answered.reads[0]?.url.searchParams.get('variantId')).toBe(unconfirmedVariantId);
    }
  }),
);

it.effect.each(['APPLIED', 'NOT_APPLIED'] as const)('serves the Product for a navigation hint that was %s', (hint) =>
  Effect.gen(function* hinted() {
    const answer = yield* serveOnce({ navigationHint: hint }, '');
    expect(answer.status).toBe(200);
    expect(answer.product).toBeDefined();
    expect(answer.product?.preselectedVariantId).toBeUndefined();
    expect(answer.product?.purchase).toBeUndefined();
    expect(answer.reads).toHaveLength(1);
  }),
);

it.effect('selects only by the configured Variant parameter confirmed by the Registry', () =>
  Effect.gen(function* configured() {
    const options = { variantParameter: 'varianta' };
    const plain = yield* serveOnce(options, `?${DEEP_LINK}`);
    expect(plain.status).toBe(200);
    expect(plain.product?.variantParameter).toBe('varianta');
    expect(plain.product?.preselectedVariantId).toBeUndefined();
    expect(plain.product?.purchase).toBeUndefined();
    expect(plain.reads[0]?.url.searchParams.has('variantId')).toBe(false);
    const selected = yield* serveOnce(options, `?varianta=${variantId}`);
    expect(selected.product?.preselectedVariantId).toBe(variantId);
    expect(yield* serveOnce(options, '?varianta=nope')).toMatchObject({ location: null, status: 404 });
  }),
);

for (const [kind, query, visitor, quantity] of [
  ['product', '', 'guest', null],
  ['product', `?${DEEP_LINK}`, 'guest', '1'],
  ['product', `?${DEEP_LINK}`, 'purchase', '3'],
  ['product', `?${DEEP_LINK}`, 'signed in', null],
  ['homepage', '', 'guest', null],
  ['article', '', 'guest', null],
] as const) {
  it.effect(
    `serves a localized ${kind}${query} for ${visitor} with a single authenticated read and no discovery`,
    () => {
      const world = productWorld({ homepageUses: ['about-us', 'news'], languages: ['cs', 'en'], uses: ['note'] });
      return Effect.gen(function* serve() {
        const run = yield* FiberSet.makeRuntimePromise<
          Effect.Services<ReturnType<typeof serveStorefrontRequest>>
        >().pipe(Effect.provideContext(yield* Layer.build(Layer.merge(world.server, FrameworkScripts.layer))));
        const app = new Hono();
        app.use('*', async (context, next) => Option.getOrUndefined(await run(serveStorefrontRequest(context, next))));
        app.use('*', async (context, next) => Option.getOrUndefined(await run(answerPurchase(context, next))));
        app.all('*', () => new Response('rendered'));
        const path = { article: world.articlePath, homepage: '/cs', product: world.productPath }[kind];
        const headers = new Headers({ host: 'shop.example.test' });
        if (visitor === 'signed in') {
          headers.set('cookie', `${CUSTOMER_SESSION_COOKIE}=opaque-reference`);
        }
        if (visitor === 'purchase') {
          headers.set('accept', PURCHASE_MEDIA_TYPE);
          headers.set(PURCHASE_QUANTITY_HEADER, '3');
        }
        const response = yield* Effect.promise(
          async () => await app.request(`https://shop.example.test${path}${query}`, { headers }),
        );
        expect(response.status).toBe(200);
        if (visitor === 'purchase') {
          const facts = yield* Effect.promise(async () => await response.text());
          expect(facts).toContain(`"variantId":"${variantId}"`);
          expect(facts).toContain('"quantity":"3"');
        }
        expect(world.reads()[0]?.url.searchParams.get('host')).toBe('shop.example.test');
        expect(world.reads()[0]?.url.searchParams.get('path')).toBe(kind === 'homepage' ? path : null);
        expect(world.reads()[0]?.url.searchParams.get('includeHomepage')).toBe(kind === 'homepage' ? null : 'true');
        expect(world.reads()[0]?.url.searchParams.get('productUses')).toBe(kind === 'product' ? 'TENANT:note' : null);
        const key = encodeURIComponent(path);
        const endpoint = { article: `contents/${key}`, homepage: 'contents', product: `products/${key}` }[kind];
        expect(world.reads().map(({ url }) => url.pathname)).toEqual([
          `/commerce-storefront-api-api/storefront/v1/${endpoint}`,
        ]);
        expect(world.reads()[0]?.url.searchParams.get('variantId')).toBe(query === '' ? null : variantId);
        expect(world.reads()[0]?.url.searchParams.get('quantity')).toBe(quantity);
        expect(world.reads()[0]?.headers['ontos-customer-session']).toBeUndefined();
        expect(world.reads()[0]?.headers['authorization']).toBe('Bearer token-1');
        expect(world.reads()[0]?.url.searchParams.get(kind === 'homepage' ? 'uses' : 'homepageUses')).toBe(
          'TENANT:about-us,TENANT:news',
        );
      });
    },
  );
}
