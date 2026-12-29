import { CsrfTokens } from '@app/storefront-foundation/bff';
import { CallLimits, CartRelay, StorefrontTokenProvider } from '@app/storefront-foundation/d24';
import { StorefrontConnection, StorefrontDeployment } from '@app/storefront-foundation/host/deployment';
import { fakeNetwork, json, problemAnswer, referenceDeployment } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { Effect, Layer, Logger, Option } from 'effect';
import type { Schema } from 'effect';
import { Digest, Kdf, Mac, SecureRandom } from 'effect/crypto';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { answerCartBff, cartRouteOf } from '../../src/bff/cart-bff.ts';
import { StorefrontSecurity } from '../../src/bff/storefront-security.ts';
import { answerOf, textOf } from '../support/cart-answers.ts';

const ORIGIN = 'https://shop.example.test';
const MARKET = '0198c000-0000-7000-8000-0000000000b1';
const SELLER = '0198c000-0000-7000-8000-0000000000a1';
const CART = '0198c000-0000-7000-8000-0000000000d1';
const LINE = '0198c000-0000-7000-8000-0000000000e1';
const PRODUCT = '0198c000-0000-7000-8000-0000000000f1';
const VARIANT = '0198c000-0000-7000-8000-0000000000f2';
const UNIT = '0198c000-0000-7000-8000-0000000000f3';
const GUEST = 'ccc:guest-session:0198c000-0000-7000-8000-0000000000c1';
const CUSTOMER = 'customer-session-value-123456';
const APP_TOKEN = 'app-token-secret-1';
const KEY = 'intent-key-1';
const COOKIE_MARKET = `ontos-market=${MARKET}:${SELLER}`;
const CART_PATH = '/_bff/carts/current';
const LINES_PATH = `${CART_PATH}/lines`;
const CSRF_COOKIE = '__Host-ontos-csrf';
const GUEST_COOKIE = '__Host-ontos-guest';
const REVISION_7 = '"7"';

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const issued = json(200, { access_token: APP_TOKEN, expires_in: 300, token_type: 'Bearer' });

const crypto = Layer.mergeAll(
  SecureRandom.layerWebCrypto,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
  Kdf.layerWebCrypto,
  Digest.layerWebCrypto,
);

const worldOver = (http: Layer.Layer<HttpClient.HttpClient>) => {
  const connection = Layer.effect(StorefrontConnection, StorefrontDeployment).pipe(
    Layer.provide(referenceDeployment()),
  );
  return CartRelay.connectionLayer.pipe(
    Layer.provideMerge(CsrfTokens.connectionLayer),
    Layer.provideMerge(StorefrontTokenProvider.connectionLayer),
    Layer.provideMerge(CallLimits.layer),
    Layer.provideMerge(Layer.mergeAll(http, connection, crypto, Layer.succeed(StorefrontSecurity, {}))),
  );
};

/** A scripted Storefront API that answers the Cart routes one after the other, the last one for all that follow. */
const worldOf = (...answers: readonly Response[]) => {
  const next = { index: 0 };
  const network = fakeNetwork([
    [isToken, issued],
    [
      () => true,
      (): Response => {
        const answer = answers[Math.min(next.index, answers.length - 1)] ?? new Response(null, { status: 599 });
        next.index += 1;
        return answer.clone();
      },
    ],
  ]);
  return { layer: worldOver(network.layer), network };
};

const cartCalls = (network: { readonly seen: readonly SeenRequest[] }) => network.seen.filter((seen) => !isToken(seen));

const get = (path: string, cookies = COOKIE_MARKET, host = 'shop.example.test') =>
  new Request(`${ORIGIN}${path}`, { headers: { cookie: cookies, host } });

/** The anti-forgery token the backend gives a page: what its script keeps and sends back with every change. */
const tokenOf = Effect.fn('tokenOf')(function* token(cookies = COOKIE_MARKET) {
  const response = Option.getOrThrow(yield* answerCartBff(get('/_bff/token', cookies)));
  return (yield* answerOf(response)).token ?? '';
});

const write = (
  method: string,
  path: string,
  token: string,
  extra: Readonly<Record<string, string>>,
  body?: string,
  cookies = COOKIE_MARKET,
) =>
  new Request(`${ORIGIN}${path}`, {
    body: body ?? null,
    headers: {
      'content-type': 'application/json',
      cookie: `${cookies}; ${CSRF_COOKIE}=${token}`,
      host: 'shop.example.test',
      origin: ORIGIN,
      'x-csrf-token': token,
      ...extra,
    },
    method,
  });

const openCart = {
  amounts: { currencyCode: 'CZK', lines: [{ amount: '300', lineId: LINE }], termsRef: 'terms-1', total: '300' },
  cartId: CART,
  lines: [{ lineId: LINE, productId: PRODUCT, quantity: { amount: '3', unitId: UNIT }, variantId: VARIANT }],
  readiness: { blockers: [], state: 'READY' },
  revision: 7,
  state: 'OPEN_CART',
} satisfies Schema.Json;

const addBody = JSON.stringify({
  additions: [{ productId: PRODUCT, quantity: { amount: '1', unitId: UNIT }, variantId: VARIANT }],
});
const guestIssued = {
  cartId: CART,
  guest: { continuity: 'ISSUED', expiresAt: '2099-01-01T00:00:00.000Z', guestSessionRef: GUEST },
  outcome: 'CREATED',
  revision: 1,
} satisfies Schema.Json;

const answerFor = (request: Request) => Effect.map(answerCartBff(request), Option.getOrThrow);

const route = (method: string, path: string) => Option.getOrUndefined(cartRouteOf(method, path))?.route;

it('names the relayed route of a method and an address, and none for any other', () => {
  expect(route('GET', CART_PATH)).toBe('read');
  expect(route('POST', LINES_PATH)).toBe('add');
  expect(route('PATCH', `${LINES_PATH}/${LINE}`)).toBe('change');
  expect(route('DELETE', `${LINES_PATH}/${LINE}`)).toBe('remove');
  expect(route('POST', `${CART_PATH}/price-confirmation`)).toBe('confirm-price');
  expect(route('POST', `${CART_PATH}/choices`)).toBe('choice');
  expect(route('POST', `${CART_PATH}/repeat-order`)).toBe('repeat-order');
  expect(route('POST', `${CART_PATH}/transfer`)).toBe('transfer');
  expect(route('GET', `${CART_PATH}/transfer`)).toBeUndefined();
  expect(route('GET', `${CART_PATH}/checkout-entry`)).toBe('checkout-entry');
  expect(route('GET', '/_bff/me')).toBe('me');
  expect(route('PUT', CART_PATH)).toBeUndefined();
  expect(route('GET', '/carts/current')).toBeUndefined();
  expect(route('GET', `${LINES_PATH}/a/b`)).toBeUndefined();
});

it.effect('leaves every other address to the page: no call is made for it', () => {
  const world = worldOf(json(200, openCart));
  return Effect.gen(function* other() {
    expect(Option.isNone(yield* answerCartBff(get('/cs')))).toBe(true);
    expect(world.network.seen).toHaveLength(0);
  }).pipe(Effect.provide(world.layer));
});

it.effect(
  'a read is one request of the API with the token and the Market of the visitor, and no secret reaches the browser',
  () => {
    const world = worldOf(json(200, openCart, { etag: REVISION_7 }));
    return Effect.gen(function* read() {
      const response = yield* answerFor(
        get(`${CART_PATH}?subject=${CART}`, `${COOKIE_MARKET}; __Host-ontos-session=${CUSTOMER}`),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('etag')).toBe(REVISION_7);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const [sent, ...more] = cartCalls(world.network);
      expect(more).toHaveLength(0);
      expect(sent?.url.searchParams.get('marketId')).toBe(MARKET);
      expect(sent?.url.searchParams.get('subject')).toBe(CART);
      expect(sent?.headers['authorization']).toBe(`Bearer ${APP_TOKEN}`);
      expect(sent?.headers['ontos-customer-session']).toBe(CUSTOMER);
      const seen = JSON.stringify([...response.headers.entries()]) + (yield* textOf(response));
      for (const secret of [APP_TOKEN, CUSTOMER, GUEST]) {
        expect(seen).not.toContain(secret);
      }
    }).pipe(Effect.provide(world.layer));
  },
);

it.effect('relays the Guest’s voucher outcome and exact basis, never a raw code from the owner response', () =>
  Effect.gen(function* read() {
    const applied = { discount: { amount: '36.3', amountBasis: 'GROSS', currencyCode: 'CZK' }, kind: 'APPLIED' };
    for (const voucher of [applied, { kind: 'NOT_APPLIED' }]) {
      const cart = {
        ...openCart,
        amounts: {
          ...openCart.amounts,
          displayMode: 'GROSS',
          tax: { amount: '63', currencyCode: 'CZK', kind: 'TAX_AMOUNT' },
          voucher,
        },
        choices: { vouchers: { cartVoucherId: '0198c000-0000-7000-8000-0000000000a2', product: [] } },
      };
      const answer = {
        ...cart,
        amounts: { ...cart.amounts, voucher: { ...voucher, voucherCode: 'UNDISCLOSED-CODE' } },
      };
      const world = worldOf(json(200, answer, { etag: REVISION_7 }));
      const cookies = `${COOKIE_MARKET}; ${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
      const response = yield* answerFor(get(CART_PATH, cookies)).pipe(Effect.provide(world.layer));
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(JSON.parse(yield* textOf(response))).toEqual(cart);
      expect(cartCalls(world.network)[0]?.headers['ontos-guest-session']).toBe(GUEST);
    }
  }),
);

it.effect('gives the page its anti-forgery token and the cookie it is compared with, and asks the API nothing', () => {
  const world = worldOf(json(200, openCart));
  return Effect.gen(function* token() {
    const response = yield* answerFor(get('/_bff/token'));
    expect(response.status).toBe(200);
    expect((yield* answerOf(response)).token).toBeDefined();
    const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${CSRF_COOKIE}=`)) ?? '';
    expect(cookie).not.toMatch(/httponly/iu);
    expect(cookie).toMatch(/secure/iu);
    expect(world.network.seen).toHaveLength(0);
  }).pipe(Effect.provide(world.layer));
});

it.effect(
  'a Market the script states is refused, and a visitor without a Market is asked to choose one, with no call',
  () => {
    const world = worldOf(json(200, openCart));
    return Effect.gen(function* market() {
      expect((yield* answerFor(get(`${CART_PATH}?marketId=${MARKET}`))).status).toBe(400);
      const none = yield* answerFor(get(CART_PATH, 'unrelated=1'));
      expect(none.status).toBe(409);
      expect((yield* answerOf(none)).code).toBe('MARKET_SELECTION_REQUIRED');
      expect(world.network.seen).toHaveLength(0);
    }).pipe(Effect.provide(world.layer));
  },
);

it.effect(
  'refuses a host that is not approved, a change without an approved origin or its anti-forgery token, with no call',
  () => {
    const world = worldOf(json(200, openCart, { etag: '"1"' }));
    return Effect.gen(function* boundary() {
      expect((yield* answerFor(get(CART_PATH, COOKIE_MARKET, 'other.example.test'))).status).toBe(404);
      const token = yield* tokenOf();
      const foreign = write('POST', LINES_PATH, token, { origin: 'https://evil.example.test' }, addBody);
      const forged = write('POST', LINES_PATH, 'v2.forged.1.forged', {}, addBody);
      for (const request of [foreign, forged]) {
        const refused = yield* answerFor(request);
        expect(refused.status).toBe(403);
        expect((yield* answerOf(refused)).code).toBe('ORIGIN_NOT_ALLOWED');
      }
      expect(cartCalls(world.network)).toHaveLength(0);
    }).pipe(Effect.provide(world.layer));
  },
);

it.effect(
  'a first add as a Guest is one request, its Guest reference goes to an HttpOnly cookie and never to the browser',
  () => {
    const world = worldOf(json(200, guestIssued, { etag: '"1"' }));
    return Effect.gen(function* add() {
      const token = yield* tokenOf();
      const response = yield* answerFor(write('POST', LINES_PATH, token, { 'idempotency-key': KEY }, addBody));
      expect(response.status).toBe(200);
      expect(response.headers.get('etag')).toBe('"1"');
      const body = yield* textOf(response);
      expect(body).not.toContain(GUEST);
      expect(JSON.parse(body)).toEqual({
        cartId: CART,
        guest: { continuity: 'ISSUED' },
        outcome: 'CREATED',
        revision: 1,
      });
      const cookie = response.headers.getSetCookie().find((value) => value.startsWith(`${GUEST_COOKIE}=`)) ?? '';
      expect(cookie).toContain(encodeURIComponent(GUEST));
      expect(cookie).toMatch(/httponly/iu);
      expect(cookie).toMatch(/secure/iu);
      const [sent, ...more] = cartCalls(world.network);
      expect(more).toHaveLength(0);
      expect(sent?.method).toBe('POST');
      expect(sent?.headers['idempotency-key']).toBe(KEY);
      expect(JSON.parse(sent?.body ?? '')).toEqual(JSON.parse(addBody));
    }).pipe(Effect.provide(world.layer));
  },
);

it.effect(
  'sends the Guest reference of its cookie, and the revision and key of a change as the browser stated them',
  () => {
    const world = worldOf(
      json(200, openCart),
      json(200, { cartId: CART, outcome: 'UPDATED', revision: 8 }, { etag: '"8"' }),
    );
    return Effect.gen(function* change() {
      const guestCookies = `${COOKIE_MARKET}; ${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
      const token = yield* tokenOf(guestCookies);
      yield* answerFor(get(CART_PATH, guestCookies));
      yield* answerFor(
        write(
          'PATCH',
          `${LINES_PATH}/${LINE}`,
          token,
          { 'idempotency-key': KEY, 'if-match': REVISION_7 },
          JSON.stringify({ quantity: { amount: '5', unitId: UNIT } }),
          guestCookies,
        ),
      );
      const [read, changed] = cartCalls(world.network);
      expect(read?.headers['ontos-guest-session']).toBe(GUEST);
      expect(changed?.headers['ontos-guest-session']).toBe(GUEST);
      expect(changed?.headers['if-match']).toBe(REVISION_7);
      expect(changed?.headers['idempotency-key']).toBe(KEY);
    }).pipe(Effect.provide(world.layer));
  },
);

it.effect('a customer session that is present and unusable is never served as a Guest: nothing is sent', () => {
  const world = worldOf(json(200, openCart));
  return Effect.gen(function* broken() {
    const cookies = `${COOKIE_MARKET}; __Host-ontos-session=bad value;; ${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
    const response = yield* answerFor(get(CART_PATH, cookies));
    expect(response.status).toBe(401);
    expect((yield* answerOf(response)).code).toBe('CUSTOMER_SESSION_INVALID');
    // The dead session is forgotten by the browser; the Guest's own cookie is left as it was.
    expect(response.headers.getSetCookie().join('\n')).toContain('__Host-ontos-session=;');
    expect(response.headers.getSetCookie().join('\n')).not.toContain(GUEST_COOKIE);
    expect(world.network.seen).toHaveLength(0);
  }).pipe(Effect.provide(world.layer));
});

it.effect('keeps the typed refusals of the owner: selection required, revision, refused, unavailable', () =>
  Effect.gen(function* typed() {
    const causes = [
      [{ code: 'SELECTION_REQUIRED', parameter: 'subject' }, 409],
      [{ code: 'ACTION_REVISION_CONFLICT', status: 412 }, 412],
      [{ code: 'ACTION_REVISION_REQUIRED' }, 428],
      [{ code: 'ACTION_INVALID_INPUT', status: 422 }, 422],
      [{ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 }, 503],
    ] as const;
    for (const [cause, status] of causes) {
      const world = worldOf(yield* problemAnswer(cause));
      const response = yield* Effect.gen(function* removing() {
        const token = yield* tokenOf();
        return yield* answerFor(
          write('DELETE', `${LINES_PATH}/${LINE}`, token, { 'idempotency-key': KEY, 'if-match': REVISION_7 }),
        );
      }).pipe(Effect.provide(world.layer));
      expect(response.status).toBe(status);
      const body = yield* answerOf(response);
      expect(body.code).toBe(cause.code);
      expect(body.parameter).toBe('parameter' in cause ? cause.parameter : undefined);
    }
  }),
);

it.effect(
  'answers a fault of the application’s own, and an answer off the contract, as an unavailable Cart, never as the owner’s words',
  () =>
    Effect.gen(function* faults() {
      const answers = [
        yield* problemAnswer({ code: 'STOREFRONT_AUTHENTICATION_FAILED' }),
        json(200, { cartId: CART, voucherCode: 'SECRET-CODE' }),
      ];
      for (const answer of answers) {
        const world = worldOf(answer);
        const response = yield* answerFor(get(CART_PATH)).pipe(Effect.provide(world.layer));
        expect(response.status).toBe(503);
        const text = yield* textOf(response);
        expect(text).not.toContain('SECRET-CODE');
        expect(text).not.toContain('STOREFRONT_AUTHENTICATION_FAILED');
        expect((yield* answerOf(response)).code).toBe('ACTION_SERVICE_UNAVAILABLE');
      }
    }),
);

const lostTransport = HttpClient.make((request) =>
  request.url.endsWith('/auth/oauth2/token')
    ? Effect.succeed(HttpClientResponse.fromWeb(request, issued.clone()))
    : Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) })),
);

it.effect(
  'a change whose answer is lost is reported as unconfirmed and keeps the retry command; no secret reaches the log',
  () => {
    const lines: string[] = [];
    const logger = Logger.make(({ message }) => {
      lines.push(JSON.stringify(message));
    });
    return Effect.gen(function* lost() {
      const token = yield* tokenOf();
      const guestCookies = `${COOKIE_MARKET}; ${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
      const response = yield* answerFor(
        write('POST', LINES_PATH, token, { 'idempotency-key': KEY }, addBody, guestCookies),
      );
      expect(response.status).toBe(503);
      const body = yield* answerOf(response);
      expect(body.code).toBe('ACTION_COMMIT_UNCONFIRMED');
      expect(body.retryCommand).toBe(true);
      for (const secret of [APP_TOKEN, GUEST, KEY]) {
        expect(lines.join('\n')).not.toContain(secret);
      }
    }).pipe(
      Effect.provide(
        Layer.mergeAll(worldOver(Layer.succeed(HttpClient.HttpClient, lostTransport)), Logger.layer([logger])),
      ),
    );
  },
);

it.effect(
  'relays the transfer one to one with both cookies as the API' +
    "'" +
    's own headers, and no secret or Guest reference reaches the browser (#1934, #1975)',
  () => {
    const world = worldOf(json(200, { cartId: CART, outcome: 'CHOICE_REQUIRED', revision: 7 }, { etag: REVISION_7 }));
    return Effect.gen(function* transfer() {
      const cookies = `${COOKIE_MARKET}; __Host-ontos-session=${CUSTOMER}; ${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
      const token = yield* tokenOf(cookies);
      const response = yield* answerFor(
        write(
          'POST',
          `${CART_PATH}/transfer`,
          token,
          { 'idempotency-key': KEY },
          JSON.stringify({ choice: 'USE_GUEST' }),
          cookies,
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('etag')).toBe(REVISION_7);
      const body = yield* textOf(response);
      expect(JSON.parse(body)).toEqual({ cartId: CART, outcome: 'CHOICE_REQUIRED', revision: 7 });
      const seen = JSON.stringify([...response.headers.entries()]) + body;
      for (const secret of [APP_TOKEN, CUSTOMER, GUEST]) {
        expect(seen).not.toContain(secret);
      }
      const [sent, ...more] = cartCalls(world.network);
      expect(more).toHaveLength(0);
      expect(sent?.method).toBe('POST');
      expect(sent?.url.pathname.endsWith('/storefront/v1/carts/current/transfer')).toBe(true);
      expect(sent?.url.searchParams.get('marketId')).toBe(MARKET);
      expect(sent?.headers['ontos-customer-session']).toBe(CUSTOMER);
      expect(sent?.headers['ontos-guest-session']).toBe(GUEST);
      expect(sent?.headers['idempotency-key']).toBe(KEY);
      expect(JSON.parse(sent?.body ?? '')).toEqual({ choice: 'USE_GUEST' });
    }).pipe(Effect.provide(world.layer));
  },
);

for (const [name, held] of [
  ['a pure Guest', `${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`],
  ['a signed-in customer without a Guest session', `__Host-ontos-session=${CUSTOMER}`],
  ['a visitor with no session', ''],
] as const) {
  it.effect(`asks the API for no transfer of ${name}: there is nothing to move (E29 #1934)`, () => {
    const world = worldOf(json(401, { code: 'CUSTOMER_SESSION_REQUIRED', status: 401 }));
    return Effect.gen(function* nothingToMove() {
      const cookies = [COOKIE_MARKET, held].filter((cookie) => cookie !== '').join('; ');
      const token = yield* tokenOf(cookies);
      const response = yield* answerFor(
        write('POST', `${CART_PATH}/transfer`, token, { 'idempotency-key': KEY }, '{}', cookies),
      );
      expect(response.status).toBe(200);
      expect(JSON.parse(yield* textOf(response))).toEqual({ outcome: 'NOTHING_TO_TRANSFER' });
      expect(cartCalls(world.network)).toHaveLength(0);
    }).pipe(Effect.provide(world.layer));
  });
}

it.effect('refuses a transfer without its anti-forgery token before any call', () => {
  const world = worldOf(json(200, { outcome: 'NOTHING_TO_TRANSFER' }));
  return Effect.gen(function* forged() {
    const response = yield* answerFor(
      write('POST', `${CART_PATH}/transfer`, 'v2.forged.1.forged', { 'idempotency-key': KEY }, '{}'),
    );
    expect(response.status).toBe(403);
    expect(cartCalls(world.network)).toHaveLength(0);
  }).pipe(Effect.provide(world.layer));
});

const repeatBody = JSON.stringify({
  orderId: 'order-1',
  profileId: SELLER,
  replaceOpenCart: { cartId: CART, revision: 7 },
});
const repeated = {
  cartId: CART,
  closedCartId: SELLER,
  lines: [
    { lineId: LINE, outcome: 'ADDED', sourceLineId: 'l1' },
    { outcome: 'SKIPPED', reason: 'CONFIGURATION_CHANGED', sourceLineId: 'l2' },
  ],
  outcome: 'CREATED',
  revision: 1,
} satisfies Schema.Json;

it.effect(
  'relays a repeat of an Order as one request of the API, with the customer session and the key, no Guest reference',
  () => {
    const world = worldOf(json(200, repeated, { etag: '"1"' }));
    return Effect.gen(function* repeat() {
      const cookies = `${COOKIE_MARKET}; __Host-ontos-session=${CUSTOMER}`;
      const token = yield* tokenOf(cookies);
      const response = yield* answerFor(
        write('POST', `${CART_PATH}/repeat-order`, token, { 'idempotency-key': KEY }, repeatBody, cookies),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('etag')).toBe('"1"');
      expect(JSON.parse(yield* textOf(response))).toEqual(repeated);
      const [sent, ...more] = cartCalls(world.network);
      expect(more).toHaveLength(0);
      expect(sent?.method).toBe('POST');
      expect(sent?.url.pathname.endsWith('/carts/current/repeat-order')).toBe(true);
      expect(sent?.url.searchParams.get('marketId')).toBe(MARKET);
      expect(sent?.headers['ontos-customer-session']).toBe(CUSTOMER);
      expect(sent?.headers['idempotency-key']).toBe(KEY);
      expect(JSON.parse(sent?.body ?? '')).toEqual(JSON.parse(repeatBody));
    }).pipe(Effect.provide(world.layer));
  },
);

it.effect(
  'refuses a repeat without an approved origin or its anti-forgery token, and one with a body it does not know, with no call',
  () => {
    const world = worldOf(json(200, repeated));
    return Effect.gen(function* refusals() {
      const token = yield* tokenOf();
      const foreign = write(
        'POST',
        `${CART_PATH}/repeat-order`,
        token,
        { origin: 'https://evil.example.test' },
        repeatBody,
      );
      expect((yield* answerFor(foreign)).status).toBe(403);
      const priced = write(
        'POST',
        `${CART_PATH}/repeat-order`,
        token,
        { 'idempotency-key': KEY },
        JSON.stringify({ orderId: 'order-1', price: '1', profileId: SELLER }),
      );
      expect((yield* answerFor(priced)).status).toBeGreaterThanOrEqual(400);
      expect(cartCalls(world.network)).toHaveLength(0);
    }).pipe(Effect.provide(world.layer));
  },
);

for (const code of ['CUSTOMER_SESSION_EXPIRED', 'CUSTOMER_SESSION_INVALID'] as const) {
  it.effect(`has the browser forget the session when the owner answers ${code} (E29 #1998)`, () =>
    Effect.gen(function* answered() {
      const world = worldOf(yield* problemAnswer({ code }));
      const cookies = `${COOKIE_MARKET}; __Host-ontos-session=${CUSTOMER}`;
      const response = yield* answerFor(get(CART_PATH, cookies)).pipe(Effect.provide(world.layer));
      expect(response.status).toBe(401);
      expect((yield* answerOf(response)).code).toBe(code);
      expect(response.headers.getSetCookie().join('\n').includes('__Host-ontos-session=;')).toBe(true);
    }),
  );
}

it.effect(
  'tells a visitor whose session another part of the page forgot that it ended, and sends nothing as a Guest',
  () => {
    const { layer, network } = worldOf(json(200, guestIssued));
    return Effect.gen(function* endedSession() {
      const cookies = `${COOKIE_MARKET}; __Host-ontos-session-ended=1; ${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
      const token = yield* tokenOf(cookies);
      const add = { 'idempotency-key': KEY };
      const refused = yield* answerFor(write('POST', LINES_PATH, token, add, addBody, cookies));
      expect(refused.status).toBe(401);
      expect((yield* answerOf(refused)).code).toBe('CUSTOMER_SESSION_EXPIRED');
      expect(cartCalls(network)).toEqual([]);
      // Said once: the next decision is the visitor's own, as the Guest they now are.
      expect(refused.headers.getSetCookie().join('\n')).toContain('__Host-ontos-session-ended=; Max-Age=0');
      const told = `${COOKIE_MARKET}; ${GUEST_COOKIE}=${encodeURIComponent(GUEST)}`;
      const again = yield* answerFor(write('POST', LINES_PATH, yield* tokenOf(told), add, addBody, told));
      expect(again.status).toBe(200);
      expect(cartCalls(network)).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  },
);

it.effect('serves a signed-in customer whatever an earlier session came to', () => {
  const { layer, network } = worldOf(json(200, openCart, { etag: REVISION_7 }));
  return Effect.gen(function* signedInAgain() {
    const cookies = `${COOKIE_MARKET}; __Host-ontos-session-ended=1; __Host-ontos-session=${CUSTOMER}`;
    expect((yield* answerFor(get(CART_PATH, cookies))).status).toBe(200);
    expect(cartCalls(network)[0]?.headers['ontos-customer-session']).toBe(CUSTOMER);
  }).pipe(Effect.provide(layer));
});
