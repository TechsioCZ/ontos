import { expect, it } from 'effect-rstest';

import {
  B2B_PRODUCT_OPERATIONS,
  CallLimits,
  D24_OPERATIONS,
  d24PageLayer,
  D24Reader,
  readB2bProduct,
  StorefrontTokenProvider,
} from '@app/storefront-foundation/d24';
import { b2bProductRouteOf } from '@app/storefront-foundation/host';
import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { Effect, Layer } from 'effect';

import { decodeProfile, deploymentLayer, profileInput } from '../support/deployment.ts';
import { exampleBody, productId, unitId, variantId } from '../support/page.ts';

const b2b = decodeProfile(profileInput({ d24: { ...profileInput().d24, channel: 'B2B' } }));
const b2c = decodeProfile();

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const issued = json(200, { access_token: 'token-1', expires_in: 300, token_type: 'Bearer' });
const pathOf = (seen: SeenRequest) => seen.url.pathname.replace(/^.*\/storefront\/v1/u, '');
const apiCalls = (network: ReturnType<typeof fakeNetwork>) => network.seen.filter((seen) => !isToken(seen));

const layer = (network: ReturnType<typeof fakeNetwork>, calls = 4) => {
  const base = Layer.merge(network.layer, deploymentLayer(b2b));
  const tokens = StorefrontTokenProvider.layer.pipe(Layer.provide(base));
  const reader = D24Reader.layer.pipe(Layer.provide(Layer.mergeAll(base, tokens, CallLimits.layer)));
  return Layer.merge(reader, d24PageLayer(calls, 'page-1'));
};

const readProduct = (network: ReturnType<typeof fakeNetwork>) =>
  Effect.flatMap(Layer.build(layer(network)), (services) =>
    Effect.provideContext(readB2bProduct(b2b, { locale: 'cs-CZ', productId }), services),
  );

const SERVED = { kind: 'SERVED', productId };

it('serves the B2B product address on a B2B deployment, by the Product UUID alone', () => {
  expect(b2bProductRouteOf(b2b, `/b2b/product/${productId}`)).toEqual(SERVED);
  expect(b2bProductRouteOf(b2b, `/b2b/product/${productId}/`)).toEqual(SERVED);
});

it('does not serve the B2B product address on a B2C deployment: it is no address there', () => {
  expect(b2bProductRouteOf(b2c, `/b2b/product/${productId}`)).toEqual({ kind: 'NOT_SERVED' });
  expect(b2bProductRouteOf(b2c, '/b2b/product')).toEqual({ kind: 'NOT_SERVED' });
});

it('refuses anything below the B2B product prefix that is not exactly one lower-case UUID', () => {
  for (const path of [
    '/b2b/product',
    '/b2b/product/',
    '/b2b/product/not-a-uuid',
    '/b2b/product/0198C000-0000-7000-8000-0000000000A1',
    `/b2b/product/${productId}/extra`,
    `/b2b/product/${productId}%2Fx`,
  ]) {
    expect(b2bProductRouteOf(b2b, path)).toEqual({ kind: 'NOT_SERVED' });
  }
});

it('leaves every other address to the address authority', () => {
  for (const path of ['/', '/cart', '/b2b', '/b2b-product/x', `/cs/b2b/product/${productId}`, '/b2bproduct']) {
    expect(b2bProductRouteOf(b2b, path)).toEqual({ kind: 'NONE' });
  }
});

it('lists exactly the three B2B-only reads as the operations of the B2B product page', () => {
  expect([...B2B_PRODUCT_OPERATIONS].toSorted()).toEqual([
    'products.b2b-availability',
    'products.b2b-detail',
    'products.b2b-price',
  ]);
  for (const operation of B2B_PRODUCT_OPERATIONS) {
    expect(D24_OPERATIONS).toContain(operation);
  }
});

it.effect('reads only the B2B routes: detail, then the public price and availability of the chosen Variant', () =>
  Effect.gen(function* page() {
    const detail = {
      ...exampleBody('products.b2b-detail', 200, { locale: 'cs-CZ' }),
      variants: [{ name: 'Velká', unitId, unitLabel: 'ks', variantId }],
    };
    const network = fakeNetwork([
      [isToken, issued],
      [(seen) => pathOf(seen) === `/b2b-products/${productId}`, json(200, detail)],
      [
        (seen) => pathOf(seen).endsWith('/price'),
        json(200, exampleBody('products.b2b-price', 200, { locale: 'sk-SK' })),
      ],
      [
        (seen) => pathOf(seen).endsWith('/availability'),
        json(200, exampleBody('products.b2b-availability', 200, { locale: 'sk-SK' })),
      ],
    ]);
    const answer = yield* readProduct(network);
    expect(answer).toMatchObject({
      outcome: 'FOUND',
      selected: { availability: 'AVAILABLE', price: { outcome: 'PRICED' }, quantity: '1', unitId, variantId },
    });
    const [detailCall, ...purchaseCalls] = apiCalls(network).map(pathOf);
    expect(detailCall).toBe(`/b2b-products/${productId}`);
    expect(purchaseCalls.toSorted()).toEqual([
      `/b2b-products/${productId}/variants/${variantId}/availability`,
      `/b2b-products/${productId}/variants/${variantId}/price`,
    ]);
    expect(apiCalls(network).every((seen) => seen.headers['ontos-channel'] === 'B2B')).toBe(true);
  }),
);

it.effect('says the Product is not disclosed when the owner does not disclose it, and reads nothing else', () =>
  Effect.gen(function* hidden() {
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, json(404, exampleBody('products.b2b-detail', 404))],
    ]);
    expect(yield* readProduct(network)).toMatchObject({ outcome: 'NOT_DISCLOSED' });
    expect(apiCalls(network)).toHaveLength(1);
  }),
);

it.effect('shows a Product with no Unit without asking a price or an availability', () =>
  Effect.gen(function* noUnit() {
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, json(200, exampleBody('products.b2b-detail', 200, { locale: 'cs-CZ' }))],
    ]);
    const answer = yield* readProduct(network);
    expect(answer).toMatchObject({ outcome: 'FOUND' });
    expect(answer).not.toHaveProperty('selected');
    expect(apiCalls(network)).toHaveLength(1);
  }),
);

it.effect('keeps a price and an availability that could not be read apart from the Product that was', () =>
  Effect.gen(function* unread() {
    const detail = {
      ...exampleBody('products.b2b-detail', 200, { locale: 'cs-CZ' }),
      variants: [{ unitId, variantId }],
    };
    const network = fakeNetwork([
      [isToken, issued],
      [(seen) => pathOf(seen) === `/b2b-products/${productId}`, json(200, detail)],
    ]);
    const answer = yield* readProduct(network);
    expect(answer).toMatchObject({ outcome: 'FOUND', selected: { variantId } });
    expect(answer).not.toHaveProperty('selected.price');
    expect(answer).not.toHaveProperty('selected.availability');
  }),
);
