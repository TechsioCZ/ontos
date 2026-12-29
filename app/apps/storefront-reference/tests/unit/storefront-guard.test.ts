import { MarketFacts, StorefrontUrlResolution, resolutionOfRefusal } from '@app/storefront-foundation/resolution';
import type { PublicUrlRequest } from '@app/storefront-foundation/resolution';
import { referenceApiRules, referenceContentProblem, urlResolutionDouble } from '@app/storefront-foundation/testing';
import { StorefrontMarketChoicesSchema } from '@app/storefront-url-contracts';
import { Context, ConfigProvider, Duration, Effect, FiberSet, Layer, Logger, Option, References, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Hono } from 'hono';

import { guardStorefrontRequest } from '../../src/bff/storefront-guard.ts';
import type { GuardContext } from '../../src/bff/storefront-guard.ts';
import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';
import { isContent, isToken, storefrontWorld } from '../support/world.ts';

type GuardServices = Effect.Services<ReturnType<typeof guardStorefrontRequest>>;

const PAGE = '<html><body>homepage</body></html>';

/** Serves one request through the guard, in front of a framework that renders PAGE with its own revealing headers. */
const serve = (world: ReturnType<typeof storefrontWorld>, init: RequestInit = {}, path = '/cs', times = 1) =>
  Effect.gen(function* serveOnce() {
    const run = yield* FiberSet.makeRuntimePromise<GuardServices>().pipe(
      Effect.provideContext(yield* Layer.build(world.layer)),
    );
    const rendered: string[] = [];
    const app = new Hono();
    app.use('*', async (context, next) => Option.getOrUndefined(await run(guardStorefrontRequest(context, next))));
    app.all('*', (context) => {
      rendered.push(context.req.url);
      if (context.req.header('if-none-match') !== undefined) {
        return new Response(null, { headers: { etag: '"page"' }, status: 304 });
      }
      return new Response(PAGE, {
        headers: {
          'cache-control': 'public, max-age=600',
          'content-type': 'text/html; charset=UTF-8',
          etag: '"page"',
          server: 'modern',
          'x-powered-by': 'Modern.js',
        },
      });
    });
    const request = () =>
      Effect.promise(
        async () =>
          await app.request(`https://shop.example.test${path}`, { headers: { host: 'shop.example.test' }, ...init }),
      );
    const responses = yield* Effect.all(Array.from({ length: times }, request), { concurrency: 1 });
    return { rendered, response: responses.at(-1) ?? new Response(null, { status: 599 }) };
  });

it.effect('renders a page only after every mandatory read succeeded, and leaves with the safe headers only', () =>
  Effect.gen(function* released() {
    const world = storefrontWorld();
    const { rendered, response } = yield* serve(world);
    expect(response.status).toBe(200);
    expect(rendered).toHaveLength(1);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    for (const revealing of ['etag', 'server', 'x-powered-by']) {
      expect(response.headers.get(revealing)).toBeNull();
    }
    expect(yield* Effect.promise(() => response.text())).toBe(PAGE);
    expect(world.network.seen.map((seen) => seen.url.pathname.split('/').at(-1))).toEqual([
      'token',
      'context',
      'token',
      'about-us',
    ]);
  }),
);

it.effect('forwards nothing of the browser to the Storefront API: no cookie, origin, referer or authorization', () =>
  Effect.gen(function* isolated() {
    const world = storefrontWorld();
    yield* serve(world, {
      headers: {
        authorization: 'Bearer browser-token',
        cookie: 'ontos-session=visitor',
        host: 'shop.example.test',
        origin: 'https://evil.example',
        referer: 'https://evil.example/',
        'x-forwarded-host': 'evil.example',
      },
    });
    const calls = world.network.seen.filter((seen) => !isToken(seen));
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.headers['authorization']).toBe('Bearer token-1');
      expect(call.headers['ontos-channel']).toBe('B2C');
      expect(call.headers['ontos-customer-session']).toBeUndefined();
      for (const browser of ['cookie', 'origin', 'referer', 'x-forwarded-host']) {
        expect(call.headers[browser]).toBeUndefined();
      }
    }
  }),
);

it.effect('asks the issuer once for each Selling Legal Entity it reads for, however many pages it serves', () =>
  Effect.gen(function* oneToken() {
    const world = storefrontWorld();
    yield* serve(world, {}, '/cs', 3);
    expect(world.network.seen.filter(isToken)).toHaveLength(2);
    expect(world.network.seen.filter(isContent)).toHaveLength(3);
  }),
);

it.effect('answers 404 and renders nothing when the owner does not disclose a mandatory Content use', () =>
  Effect.gen(function* refused() {
    const world = storefrontWorld({}, [
      referenceApiRules[0],
      referenceApiRules[1],
      [isContent, referenceContentProblem(404)],
    ]);
    const { rendered, response } = yield* serve(world);
    expect(response.status).toBe(404);
    expect(rendered).toEqual([]);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(yield* Effect.promise(() => response.text())).toBe('Not found');
  }),
);

it.effect('answers 503 without any detail and renders nothing when the owner is down', () =>
  Effect.gen(function* down() {
    const world = storefrontWorld({}, [
      referenceApiRules[0],
      referenceApiRules[1],
      [isContent, referenceContentProblem(503)],
    ]);
    const { rendered, response } = yield* serve(world);
    expect(response.status).toBe(503);
    expect(rendered).toEqual([]);
    const body = yield* Effect.promise(() => response.text());
    expect(body).toBe('Service unavailable');
  }),
);

it.effect('answers 503 for a token issuer that refuses the deployment, and never shows its credential', () =>
  Effect.gen(function* rejected() {
    const world = storefrontWorld({}, [[isToken, Response.json({ error: 'invalid_client' }, { status: 401 })]]);
    const { rendered, response } = yield* serve(world);
    expect(response.status).toBe(503);
    expect(rendered).toEqual([]);
    const text = yield* Effect.promise(() => response.text());
    expect(text).not.toContain('invalid_client');
    expect(JSON.stringify([...response.headers])).not.toContain('Basic');
  }),
);

it.effect('answers a state-changing method with 405 and renders nothing', () =>
  Effect.gen(function* post() {
    const world = storefrontWorld();
    const { rendered, response } = yield* serve(world, { method: 'POST' });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
    expect(rendered).toEqual([]);
    expect(world.network.seen).toEqual([]);
  }),
);

it.effect('answers a HEAD as a GET without the body', () =>
  Effect.gen(function* head() {
    const world = storefrontWorld();
    const { response } = yield* serve(world, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }),
);

it.effect('refuses an address the resolution does not know, without calling the Storefront API', () =>
  Effect.gen(function* unknown() {
    const world = storefrontWorld({}, referenceApiRules, urlResolutionDouble());
    const { rendered, response } = yield* serve(world, {}, '/nope');
    expect(response.status).toBe(404);
    expect(rendered).toEqual([]);
    expect(world.network.seen).toEqual([]);
  }),
);

it.effect('never lets the framework answer 304 for a copy the browser holds', () =>
  Effect.gen(function* conditional() {
    const world = storefrontWorld();
    const { response } = yield* serve(world, {
      headers: { host: 'shop.example.test', 'if-modified-since': 'x', 'if-none-match': '"page"' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('etag')).toBeNull();
  }),
);

const choices = Schema.decodeUnknownSync(StorefrontMarketChoicesSchema)([
  { marketId: 'cz', sellingLegalEntityId: '0198c000-0000-7000-8000-0000000000a1' },
]);
const chosen = '0198c000-0000-7000-8000-0000000000a1';

// IC-01 (review M2): a required Market choice is a 409 that is never indexed and names no target; the framework renders none
it.effect('keeps a required Market choice the fixed 409 where the Markets cannot be named, and renders nothing', () =>
  Effect.gen(function* selection() {
    const world = storefrontWorld(
      {},
      referenceApiRules,
      urlResolutionDouble(resolutionOfRefusal({ choices, reason: 'SELECTION_REQUIRED' })),
    );
    for (const method of ['GET', 'HEAD']) {
      const { rendered, response } = yield* serve(world, { method }, '/cs/produkt/aku-vrtacka');
      expect(response.status).toBe(409);
      expect(response.headers.get('x-robots-tag')).toBe('noindex');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(rendered).toEqual([]);
      expect(yield* Effect.promise(() => response.text())).toBe(method === 'GET' ? 'Market selection required' : '');
    }
    // Only the Market directory is asked, to label the choices: nothing of the address that was asked for.
    expect(
      world.network.seen.filter((seen) => !isToken(seen)).every(({ url }) => url.pathname.endsWith('/markets')),
    ).toBe(true);
  }),
);

// IC-01 (review M2): the Market the visitor chose in their cookie reaches the resolution and the homepage's own read
it.effect('carries the Market the visitor chose to the resolution and to the homepage read', () =>
  Effect.gen(function* chosenMarket() {
    const asked: PublicUrlRequest[] = [];
    const selections: unknown[] = [];
    const base = storefrontWorld();
    const recording = Layer.mergeAll(
      Layer.effect(
        StorefrontUrlResolution,
        Effect.gen(function* wrapped() {
          const inner = yield* StorefrontUrlResolution;
          return {
            resolve: (request: PublicUrlRequest) =>
              Effect.sync(() => asked.push(request)).pipe(Effect.andThen(inner.resolve(request))),
          };
        }),
      ).pipe(Layer.provide(base.layer)),
      Layer.succeed(MarketFacts, {
        read: ({ selection }) => {
          selections.push(selection);
          return Effect.succeed({ outcome: 'NOT_DISCLOSED' } as const);
        },
      }),
    );
    const world = { ...base, layer: Layer.mergeAll(base.layer, recording) };
    yield* serve(world, { headers: { cookie: `ontos-market=cz:${chosen}`, host: 'shop.example.test' } });
    const expected = { marketId: 'cz', sellingLegalEntityId: chosen };
    expect(asked.map(({ marketSelection }) => marketSelection)).toEqual([expected]);
    expect(selections).toEqual([expected]);
  }),
);

const CorrelationIdSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{24}$/u)).pipe(
  Schema.brand('CorrelationId'),
);

// review M3: every request is one correlation id on the server's records of it, and no two requests share one
it.effect('puts one correlation id on the records of a request and none on the response', () =>
  Effect.gen(function* correlated() {
    const ids: unknown[] = [];
    const logger = Logger.make(({ fiber }) => {
      ids.push(fiber.getRef(References.CurrentLogAnnotations)['requestId']);
    });
    const talking = Layer.succeed(StorefrontUrlResolution, {
      resolve: () => Effect.logInfo('resolving').pipe(Effect.as(resolutionOfRefusal({ reason: 'ADDRESS_UNKNOWN' }))),
    });
    const world = storefrontWorld({}, referenceApiRules, talking);
    const first = yield* serve(world, {}, '/nope').pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    );
    yield* serve(world, {}, '/nope').pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])));
    expect(ids).toHaveLength(2);
    expect(ids.every(Schema.is(CorrelationIdSchema))).toBe(true);
    expect(new Set(ids).size).toBe(2);
    expect(JSON.stringify([...first.response.headers])).not.toContain(String(ids[0]));
  }),
);

// review N6: the id on the server's records of a request is the id the Storefront API is told, so the two logs can be joined
it.effect('states the correlation id of the log to the Storefront API in every read of the page', () =>
  Effect.gen(function* joined() {
    const ids: unknown[] = [];
    const logger = Logger.make(({ fiber }) => {
      ids.push(fiber.getRef(References.CurrentLogAnnotations)['requestId']);
    });
    const base = storefrontWorld();
    const talking = Layer.effect(
      StorefrontUrlResolution,
      Effect.gen(function* wrapped() {
        const inner = yield* StorefrontUrlResolution;
        return {
          resolve: (request: PublicUrlRequest) =>
            Effect.logInfo('resolving').pipe(Effect.andThen(inner.resolve(request))),
        };
      }),
    ).pipe(Layer.provide(base.layer));
    const world = { ...base, layer: Layer.mergeAll(base.layer, talking) };
    yield* serve(world).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])));
    const stated = world.network.seen.filter((seen) => !isToken(seen)).map((seen) => seen.headers['x-correlation-id']);
    expect(ids).toHaveLength(1);
    expect(stated.length).toBeGreaterThan(0);
    expect(new Set(stated)).toEqual(new Set(ids));
  }),
);

// review M3 (D-4): a page the framework did not render is answered 503 and says so on the server's log
it.effect('records a render that did not complete, under the request’s correlation id', () =>
  Effect.gen(function* unrendered() {
    const logged: { readonly record: string; readonly requestId: unknown }[] = [];
    const logger = Logger.make(({ fiber, message }) => {
      logged.push({
        record: Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(message),
        requestId: fiber.getRef(References.CurrentLogAnnotations)['requestId'],
      });
    });
    const context: GuardContext = {
      get: () => {},
      req: { raw: new Request('https://shop.example.test/cs', { headers: { host: 'shop.example.test' } }) },
      res: new Response(),
      set: () => {},
    };
    yield* guardStorefrontRequest(context, () => Promise.reject(new Error('the render broke'))).pipe(
      Effect.provideContext(yield* Layer.build(storefrontWorld().layer)),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    );
    expect(context.res.status).toBe(503);
    const unanswered = logged.filter(({ record }) => record.includes('"failure":"RENDER_FAILED"'));
    expect(unanswered).toHaveLength(1);
    expect(unanswered[0]?.record).not.toContain('the render broke');
    expect(Schema.is(CorrelationIdSchema)(unanswered[0]?.requestId)).toBe(true);
  }),
);

/** The floor a deployment whose environment is `env` starts with. */
const floorOf = (env: Record<string, string>) =>
  Layer.build(StorefrontSecurity.layer).pipe(
    Effect.map(Context.get(StorefrontSecurity)),
    Effect.map(({ notFoundFloor }) => notFoundFloor),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
  );

it.effect('states a floor under every absent answer unless the deployment states its own', () =>
  Effect.gen(function* stated() {
    expect(yield* floorOf({})).toEqual(Duration.seconds(2));
    expect(yield* floorOf({ ONTOS_STOREFRONT_NOT_FOUND_FLOOR: '3 seconds' })).toEqual(Duration.seconds(3));
  }),
);

it.live('holds an absent answer back until the floor of the deployment', () =>
  Effect.gen(function* floored() {
    const security = { notFoundFloor: Duration.millis(300) };
    const world = storefrontWorld({}, referenceApiRules, urlResolutionDouble(), [], security);
    const [took, { response }] = yield* Effect.timed(serve(world, {}, '/nope'));
    expect(response.status).toBe(404);
    expect(Duration.toMillis(took)).toBeGreaterThanOrEqual(290);
  }),
);
