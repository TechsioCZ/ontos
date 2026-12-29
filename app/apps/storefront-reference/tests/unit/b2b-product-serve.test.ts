import { B2B_PRODUCT_OPERATIONS } from '@app/storefront-foundation/d24';
import { Layer, Effect, FiberSet, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { Hono } from 'hono';

import { b2bProductBffPath } from '../../src/b2b/b2b-bff-paths.ts';
import { B2bProductWireSchema } from '../../src/b2b/b2b-wire.ts';
import { FrameworkScripts } from '../../src/bff/framework-scripts.ts';
import { NOT_AVAILABLE_STATE } from '../../src/bff/not-available-page.ts';
import { serveStorefrontRequest } from '../../src/entry.storefront-backend.ts';

import { B2B_HIDDEN_PRODUCT, B2B_PRODUCT, B2B_UNIT, B2B_VARIANT } from '../support/b2b-api.ts';
import { B2B_WORLD_HOST, b2bWorld } from '../support/b2b-world.ts';

type World = ReturnType<typeof b2bWorld>;

const PAGE = `/b2b/product/${B2B_PRODUCT}`;
const RENDERED = 'rendered by the framework';

/** One GET of the application's guard over the world; whatever the framework would render is the plain `RENDERED`. */
const serve = (world: World, path: string, host: string = B2B_WORLD_HOST) =>
  Effect.gen(function* serving() {
    const run = yield* FiberSet.makeRuntimePromise<Effect.Services<ReturnType<typeof serveStorefrontRequest>>>().pipe(
      Effect.provideContext(yield* Layer.build(Layer.merge(world.server, FrameworkScripts.layer))),
    );
    const app = new Hono();
    app.use('*', async (context, next) => Option.getOrUndefined(await run(serveStorefrontRequest(context, next))));
    app.all('*', () => new Response(RENDERED));
    const response = yield* Effect.promise(
      async () => await app.request(`https://${host}${path}`, { headers: { host } }),
    );
    return { response, text: yield* Effect.promise(async () => await response.text()) };
  }).pipe(Effect.scoped);

const pathsOf = (world: World) => world.reads().map((seen) => seen.url.pathname.replace(/^.*\/storefront\/v1/u, ''));

const decodeWire = Schema.decodeUnknownSync(Schema.fromJsonString(B2bProductWireSchema));

it.effect(
  'serves the B2B product address of a B2B deployment to the framework, never indexed, reading nothing itself',
  () => {
    const world = b2bWorld('B2B');
    return Effect.gen(function* page() {
      const { response, text } = yield* serve(world, PAGE);
      expect(response.status).toBe(200);
      expect(text).toBe(RENDERED);
      expect(response.headers.get('x-robots-tag')).toBe('noindex');
      expect(world.reads()).toHaveLength(0);
    });
  },
);

it.effect('does not serve the B2B product address of a B2C deployment: a 404, nothing read, nothing rendered', () => {
  const world = b2bWorld('B2C');
  return Effect.gen(function* page() {
    for (const path of [PAGE, '/b2b/product', `${b2bProductBffPath(B2B_PRODUCT)}?language=cs`]) {
      const { response, text } = yield* serve(world, path);
      expect(response.status).toBe(404);
      expect(text).not.toBe(RENDERED);
    }
    expect(world.reads()).toHaveLength(0);
  });
});

it.effect(
  'answers an address of the B2C page pipeline on a B2B deployment with the typed "not available" state',
  () => {
    const world = b2bWorld('B2B');
    return Effect.gen(function* pipeline() {
      for (const path of ['/', '/cs', '/cs/cs-product/vrtacka', '/cs/cs-content/o-nas', '/b2b/product/nope']) {
        const { response, text } = yield* serve(world, path);
        expect(response.status).toBe(404);
        expect(text).not.toBe(RENDERED);
        if (path !== '/b2b/product/nope') {
          expect(response.headers.get('x-storefront-state')).toBe(NOT_AVAILABLE_STATE);
          expect(text).toContain('Tato stránka není v tomto obchodě dostupná.');
        }
      }
      // Not one read of the B2C pipeline (nor any other): STOREFRONT_CHANNEL_FORBIDDEN is never asked for.
      expect(world.reads()).toHaveLength(0);
    });
  },
);

it.effect('lets the framework render the reserved paths of a B2B deployment without the B2C page read', () => {
  const world = b2bWorld('B2B', {}, ['/cart', '/sign-in']);
  return Effect.gen(function* reserved() {
    for (const path of ['/cart', '/sign-in']) {
      const { response, text } = yield* serve(world, path);
      expect(response.status).toBe(200);
      expect(text).toBe(RENDERED);
    }
    expect(world.reads()).toHaveLength(0);
  });
});

it.effect('serves reserved B2C client pages without a Content or Market read, even during an outage', () => {
  const paths = ['/cart', '/checkout', '/sign-in'];
  const world = b2bWorld('B2C', {}, paths);
  return Effect.gen(function* reserved() {
    for (const path of paths) {
      const { response, text } = yield* serve(world, path);
      expect(response.status).toBe(200);
      expect(text).toBe(RENDERED);
      expect(response.headers.get('x-robots-tag')).toBe('noindex');
      expect(response.headers.has('content-security-policy')).toBe(true);
    }
    const stranger = yield* serve(world, '/cart', 'other.example.test');
    expect(stranger.response.status).toBe(404);
    expect(stranger.text).not.toBe(RENDERED);
    expect(world.reads()).toHaveLength(0);
  });
});

it.effect('does not exempt an unreserved Cart, a Cart descendant or an unrelated reserved B2C path', () =>
  Effect.gen(function* addressed() {
    for (const path of ['/cart', '/cart/other', '/health']) {
      const world = b2bWorld('B2C', {}, path === '/cart' ? [] : ['/cart', '/health']);
      const { response, text } = yield* serve(world, path);
      expect(response.status).toBe(503);
      expect(text).not.toBe(RENDERED);
      expect(pathsOf(world)).toContain('/contents');
    }
  }),
);

it.effect('refuses a host the deployment does not approve, on a B2B deployment too', () => {
  const world = b2bWorld('B2B');
  return Effect.gen(function* stranger() {
    const { response } = yield* serve(world, PAGE, 'other.example.test');
    expect(response.status).toBe(404);
    expect(world.reads()).toHaveLength(0);
  });
});

it.effect('reads exactly the three B2B routes for the page, and shows the public price as the owners state it', () => {
  const world = b2bWorld('B2B');
  return Effect.gen(function* read() {
    const { response, text } = yield* serve(world, `${b2bProductBffPath(B2B_PRODUCT)}?language=en`);
    expect(response.status).toBe(200);
    const wire = decodeWire(text);
    expect(wire.product.name).toBe('Vrtačka');
    expect(wire.selected).toEqual({
      availability: 'AVAILABLE',
      price: {
        amount: '100',
        currencyCode: 'CZK',
        kind: 'PRICED',
        taxInclusive: { amount: '121', currencyCode: 'CZK' },
      },
      quantity: '1',
      unitId: B2B_UNIT,
      variantId: B2B_VARIANT,
    });
    // The Product first; its public price and availability are asked together, in either order.
    const [detailCall, ...purchaseCalls] = pathsOf(world);
    expect(detailCall).toBe(`/b2b-products/${B2B_PRODUCT}`);
    expect(purchaseCalls.toSorted()).toEqual([
      `/b2b-products/${B2B_PRODUCT}/variants/${B2B_VARIANT}/availability`,
      `/b2b-products/${B2B_PRODUCT}/variants/${B2B_VARIANT}/price`,
    ]);
    // The language of the page decides the Catalog locale the owners are asked in.
    expect(world.reads()[0]?.url.searchParams.get('locale')).toBe('en-GB');
    // The loader's operations are the B2B-allowed set and no other.
    expect(B2B_PRODUCT_OPERATIONS).toHaveLength(3);
    expect(pathsOf(world).every((path) => path.startsWith('/b2b-products/'))).toBe(true);
    expect(world.reads().every((seen) => seen.headers['ontos-channel'] === 'B2B')).toBe(true);
  });
});

it.effect('says a Product the owner does not disclose is not found, without a price or a second read', () => {
  const world = b2bWorld('B2B');
  return Effect.gen(function* hidden() {
    const { response } = yield* serve(world, b2bProductBffPath(B2B_HIDDEN_PRODUCT));
    expect(response.status).toBe(404);
    expect(world.reads()).toHaveLength(1);
  });
});

it.effect('says an outage is an outage: a 503 that carries no Product and no price', () => {
  const world = b2bWorld('B2B', { outage: true });
  return Effect.gen(function* outage() {
    const { response, text } = yield* serve(world, b2bProductBffPath(B2B_PRODUCT));
    expect(response.status).toBe(503);
    expect(text).not.toContain('Vrtačka');
    expect(text).not.toContain('amount');
  });
});
