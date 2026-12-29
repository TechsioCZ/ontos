import { referenceApiRules, referenceContentProblem } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { Effect, FiberSet, Layer, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { Hono } from 'hono';

import { FrameworkScripts } from '../../src/bff/framework-scripts.ts';
import { decideStorefrontRequest, guardStorefrontRequest } from '../../src/bff/storefront-guard.ts';
import { productWorld, variantId } from '../support/product-page-world.ts';
import { isContent, storefrontWorld } from '../support/world.ts';

type GuardServices = Effect.Services<ReturnType<typeof guardStorefrontRequest>>;

const PAGE = '<html><body>about us, as it was published</body></html>';

/**
 * A framework that has rendered this page before and would answer any conditional request for it with a 304 and any
 * range with a partial body, streaming what it sends: everything a stale copy could be served by. Nothing tells the guard
 * anything changed: the owner's answer to the next read is the only change.
 */
const serveSequence = (
  world: Pick<ReturnType<typeof storefrontWorld>, 'layer'>,
  requests: readonly (readonly [string, RequestInit])[],
) =>
  Effect.gen(function* sequence() {
    const run = yield* FiberSet.makeRuntimePromise<GuardServices>().pipe(
      Effect.provideContext(yield* Layer.build(world.layer)),
    );
    const rendered: string[] = [];
    const app = new Hono();
    app.use('*', async (context, next) => Option.getOrUndefined(await run(guardStorefrontRequest(context, next))));
    app.all('*', (context) => {
      rendered.push(`${context.req.method} ${context.req.url}`);
      const headers = {
        'cache-control': 'public, max-age=600',
        'content-type': 'text/html; charset=UTF-8',
        etag: '"page"',
        'last-modified': 'Fri, 11 Dec 2026 10:00:00 GMT',
      };
      if (context.req.header('if-none-match') !== undefined || context.req.header('if-modified-since') !== undefined) {
        return new Response(null, { headers, status: 304 });
      }
      if (context.req.header('range') !== undefined) {
        return new Response(PAGE.slice(0, 8), {
          headers: { ...headers, 'content-range': 'bytes 0-7/50' },
          status: 206,
        });
      }
      const encoder = new TextEncoder();
      const chunks = [PAGE.slice(0, 20), PAGE.slice(20)];
      return new Response(
        new ReadableStream({
          pull(controller) {
            const next = chunks.shift();
            if (next === undefined) {
              controller.close();
            } else {
              controller.enqueue(encoder.encode(next));
            }
          },
        }),
        { headers, status: 200 },
      );
    });
    const answers: { readonly body: string; readonly response: Response }[] = [];
    for (const [path, init] of requests) {
      const response = yield* Effect.promise(
        async () =>
          await app.request(`https://shop.example.test${path}`, { headers: { host: 'shop.example.test' }, ...init }),
      );
      answers.push({ body: yield* Effect.promise(() => response.text()), response });
    }
    return { answers, rendered };
  });

/** The Content owner answers the first read as published and every later read as `later`. */
const ownerThat = (later: () => Response) => {
  const [token, context, [, published]] = referenceApiRules;
  return storefrontWorld({}, [
    token,
    context,
    [isContent, (_seen: SeenRequest, attempt: number) => (attempt === 1 ? published.clone() : later())],
  ]);
};

const requests = (path = '/cs') =>
  [
    [path, { method: 'GET' }],
    [path, { headers: { host: 'shop.example.test', 'if-none-match': '"page"' }, method: 'GET' }],
    [
      path,
      { headers: { host: 'shop.example.test', 'if-modified-since': 'Fri, 11 Dec 2026 10:00:00 GMT' }, method: 'GET' },
    ],
    [path, { headers: { host: 'shop.example.test', range: 'bytes=0-7' }, method: 'GET' }],
    [path, { method: 'HEAD' }],
    [path, { method: 'GET' }],
  ] as const;

/** Every answer is the refusal itself: nothing of a page, no validator and nothing a cache may keep. */
const expectNothingOfThePage = (
  answers: readonly { readonly body: string; readonly response: Response }[],
  status: number,
) => {
  for (const { body, response } of answers) {
    expect(response.status).toBe(status);
    expect(body).not.toContain('about us');
    expect(response.headers.get('cache-control')).toBe('no-store');
    for (const validator of ['etag', 'last-modified', 'content-range', 'age']) {
      expect(response.headers.get(validator)).toBeNull();
    }
  }
};

// D2-F27, B20, B21: the owner's Current evidence is read again for every GET, HEAD, conditional and ranged request
for (const [name, later, status] of [
  ['withdrawn or not disclosed (404)', () => referenceContentProblem(404), 404],
  [
    'no longer permitted (403), which the page can only say as an uncertain context (503)',
    () => referenceContentProblem(403),
    503,
  ],
  ['unavailable (503)', () => referenceContentProblem(503), 503],
] as const) {
  it.effect(
    `gives nothing of the old page to a GET, HEAD, conditional or ranged request when the owner says ${name}, whichever signal was lost`,
    () =>
      Effect.gen(function* lost() {
        const world = ownerThat(later);
        const { answers, rendered } = yield* serveSequence(world, requests());
        const [first, ...rest] = answers;
        expect(first?.response.status).toBe(200);
        expect(first?.body).toBe(PAGE);
        expect(rendered).toHaveLength(1);
        expectNothingOfThePage(rest, status);
        // the framework was never asked again, so no stale copy had the chance to be streamed
        expect(rendered).toHaveLength(1);
        // and every request made its own read of the owner
        expect(world.network.seen.filter(isContent)).toHaveLength(requests().length);
      }),
  );
}

it.effect(
  'releases a whole page with no validator and no shared cache to a conditional or ranged request (R2-10)',
  () =>
    Effect.gen(function* derived() {
      const world = storefrontWorld();
      const { answers } = yield* serveSequence(world, requests());
      for (const { response } of answers) {
        // neither a 304 nor a partial page is possible: the guard passes on no conditional and no `Range` header
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        for (const validator of ['etag', 'last-modified']) {
          expect(response.headers.get(validator)).toBeNull();
        }
      }
      expect(answers.filter(({ body }) => body === PAGE)).toHaveLength(requests().length - 1);
      expect(answers[4]?.body).toBe('');
      expect(world.network.seen.filter(isContent)).toHaveLength(requests().length);
    }),
);

it.effect(
  'streams the page only after the owner was read for that very request, and a later outage stops the next stream (B20)',
  () =>
    Effect.gen(function* streamed() {
      const world = ownerThat(() => referenceContentProblem(503));
      const { answers, rendered } = yield* serveSequence(world, [
        ['/cs', { method: 'GET' }],
        ['/cs', { method: 'GET' }],
      ]);
      expect(answers[0]?.body).toBe(PAGE);
      expect(answers[1]?.response.status).toBe(503);
      expect(answers[1]?.body).toBe('Service unavailable');
      expect(rendered).toHaveLength(1);
    }),
);

// D2-F10: a Product page is shown only while the Storefront API's Current detail read discloses the Product; an earlier
// page, an earlier read and the stored address are none of them that proof
for (const [name, ownerStatus, status] of [
  ['no longer visible (404)', 404, 404],
  ['unavailable (503)', 503, 503],
] as const) {
  it.effect(`gives nothing of an old Product page to any request once its Product is ${name}`, () =>
    Effect.gen(function* withdrawn() {
      const world = productWorld({ languages: ['cs'], uses: [] });
      const served = { layer: world.layer.pipe(Layer.provideMerge(FrameworkScripts.layer)) };
      const shown = yield* serveSequence(served, requests(world.productPath).slice(0, 1));
      expect(shown.answers[0]?.body).toBe(PAGE);
      expect(shown.rendered).toHaveLength(1);
      world.refuseProduct(ownerStatus);
      const readBefore = world.reads().length;
      const { answers, rendered } = yield* serveSequence(served, requests(world.productPath));
      expectNothingOfThePage(answers, status);
      expect(rendered).toHaveLength(0);
      // D24 checks disclosure before returning an address, including on conditional requests.
      const asked = world
        .reads()
        .slice(readBefore)
        .filter(({ url }) => url.pathname.endsWith(`/products/${encodeURIComponent(world.productPath)}`));
      expect(asked.length).toBeGreaterThanOrEqual(answers.length);
    }),
  );
}

/** What the next request of this Product page is answered with, as the view the head and body are written from. */
const shownPage = (world: ReturnType<typeof productWorld>) =>
  decideStorefrontRequest({
    headers: new Headers({ host: 'shop.example.test' }),
    method: 'GET',
    rawPath: world.productPath,
    rawQuery: `variant=${variantId}`,
  }).pipe(Effect.map((decision) => (decision.kind === 'RENDER' ? decision.view.page : undefined)));

const productEntryOf = (page: Effect.Success<ReturnType<typeof shownPage>>) =>
  page?.head.jsonLd.find((entry) => entry['@type'] === 'Product');

/** The later page states the stock the owner answers now, not the one it answered before. */
const expectStockRestated = (
  before: Effect.Success<ReturnType<typeof shownPage>>,
  after: Effect.Success<ReturnType<typeof shownPage>>,
) => {
  expect(before?.product?.purchase?.availability.kind).not.toBe('UNAVAILABLE');
  expect(after?.product?.purchase?.availability.kind).toBe('UNAVAILABLE');
};

// D2-F14, D2-F22, AC8: a price, an availability or a Catalog name that changes is read again by the next request and moves no address
it.effect('states a new name and price at the same canonical address, with no redirect', () => {
  const world = productWorld({ languages: ['cs'], uses: [] });
  return Effect.gen(function* restated() {
    const services = yield* Layer.build(world.layer);
    const before = yield* shownPage(world).pipe(Effect.provideContext(services));
    world.restate({ amount: '999.00', name: 'Aku šroubovák', stock: 'UNAVAILABLE' });
    const after = yield* shownPage(world).pipe(Effect.provideContext(services));
    expect(after?.product?.name).toBe('Aku šroubovák cs');
    expect(after?.product?.purchase?.price).toMatchObject({ amount: '999.00' });
    expectStockRestated(before, after);
    expect(after?.head.canonical).toBe(before?.head.canonical);
    expect(after?.head.canonical).toContain(world.productPath);
    // Open Graph and structured data are restated with the page, and neither keeps the former name or states an offer
    expect(before?.head.openGraph?.title).toContain('Vrtačka cs');
    expect(after?.head.openGraph?.title).toContain('Aku šroubovák cs');
    expect(after?.head.openGraph?.url).toBe(after?.head.canonical);
    expect(productEntryOf(after)).toMatchObject({ name: 'Aku šroubovák cs', url: after?.head.canonical });
    expect(JSON.stringify(after?.head)).not.toContain('Vrtačka cs');
    expect(JSON.stringify(after?.head)).not.toContain('Offer');
  });
});

// D2-F22: after a move, canonical, Open Graph, structured data and alternates all name the new address only
it.effect('states a moved Product address in Open Graph and structured data as in the canonical', () => {
  const world = productWorld({ languages: ['cs', 'en'], movedTo: 'aku-sroubovak', uses: [] });
  return Effect.gen(function* moved() {
    const services = yield* Layer.build(world.layer);
    const page = yield* shownPage(world).pipe(Effect.provideContext(services));
    const canonical = `https://shop.example.test${world.productPath}`;
    expect(page?.head.canonical).toBe(canonical);
    expect(page?.head.openGraph?.url).toBe(canonical);
    expect(productEntryOf(page)).toMatchObject({ url: canonical });
    expect(page?.head.alternates.map(({ href }) => href)).toContain(canonical);
    expect(JSON.stringify(page?.head)).not.toContain('aku-vrtacka');
  });
});
