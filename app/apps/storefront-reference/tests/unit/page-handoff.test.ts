import type { PageView } from '@app/storefront-foundation/render/view';
import { Layer, Effect, FiberSet, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { Hono } from 'hono';

import { releasedPageOf } from '../../src/bff/page-handoff.ts';
import { guardStorefrontRequest } from '../../src/bff/storefront-guard.ts';
import { storefrontWorld } from '../support/world.ts';

type GuardServices = Effect.Services<ReturnType<typeof guardStorefrontRequest>>;

/** What the framework's route saw of the gate when it asked for the page, for one request through the guard. */
const seenByRoute = (path: string, host = 'shop.example.test') =>
  Effect.gen(function* serveOnce() {
    const run = yield* FiberSet.makeRuntimePromise<GuardServices>().pipe(
      Effect.provideContext(yield* Layer.build(storefrontWorld().layer)),
    );
    const seen: Option.Option<PageView>[] = [];
    const app = new Hono();
    app.use('*', async (context, next) => Option.getOrUndefined(await run(guardStorefrontRequest(context, next))));
    app.all('*', async (context) => {
      seen.push(await run(releasedPageOf(context)));
      return new Response('<html><body>page</body></html>', { headers: { 'content-type': 'text/html' } });
    });
    const response = yield* Effect.promise(
      async () => await app.request(`https://${host}${path}`, { headers: { host } }),
    );
    return { response, seen };
  });

it.effect('hands the route the one verified view the gate released, made from the resolver’s own outcome', () =>
  Effect.gen(function* released() {
    const { response, seen } = yield* seenByRoute('/cs');
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    const view = Option.getOrThrow(seen[0] ?? Option.none());
    expect(view.kind).toBe('HOMEPAGE');
    expect(view.revision).toBe(1);
    expect(view.head.canonical).toBe('https://shop.example.test/cs');
    expect(view.head.robots).toBe('index,follow');
    expect(view.contents.length).toBeGreaterThan(0);
  }),
);

it.effect('hands the route no page when the gate answered the request itself', () =>
  Effect.gen(function* refused() {
    const { response, seen } = yield* seenByRoute('/cs', 'other.example.test');
    expect(response.status).toBe(404);
    expect(seen.every(Option.isNone)).toBe(true);
  }),
);

it.effect('hands the route no page for a reserved path, which is no address of the storefront', () =>
  Effect.gen(function* reserved() {
    const { seen } = yield* seenByRoute('/health');
    expect(seen).toHaveLength(1);
    expect(seen.every(Option.isNone)).toBe(true);
  }),
);
