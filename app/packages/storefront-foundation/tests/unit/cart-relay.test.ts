import { CallLimits, CartRelay, StorefrontTokenProvider } from '@app/storefront-foundation/d24';
import type { CartRelayAnswered, CartRelayInput, CartRelayResult } from '@app/storefront-foundation/d24';
import { StorefrontConnection } from '@app/storefront-foundation/host/deployment';
import { fakeNetwork, json, problemAnswer } from '@app/storefront-foundation/testing';
import type { SeenRequest } from '@app/storefront-foundation/testing';
import { Context, Effect, Layer, Redacted } from 'effect';
import type { Schema } from 'effect';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { clientIdText, decodeProfile, marketOne, secretText } from '../support/deployment.ts';

const isToken = (seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token');
const issued = json(200, { access_token: 'app-token-1', expires_in: 300, token_type: 'Bearer' });
const GUEST = 'ccc:guest-session:0198c000-0000-7000-8000-0000000000c1';
const CUSTOMER = 'customer-session-value-123456';
const KEY = 'intent-1';
const CART = '0198c000-0000-7000-8000-0000000000d1';
const LINE = '0198c000-0000-7000-8000-0000000000e1';
const PRODUCT = '0198c000-0000-7000-8000-0000000000f1';
const VARIANT = '0198c000-0000-7000-8000-0000000000f2';
const UNIT = '0198c000-0000-7000-8000-0000000000f3';
const PROFILE = '0198c000-0000-7000-8000-0000000000f4';
const REVISION_7 = '"7"';

const connection = Layer.succeed(StorefrontConnection, {
  credentials: { clientId: Redacted.make(clientIdText), clientSecret: Redacted.make(secretText) },
  profile: decodeProfile(),
});

const relayLayer = (network: ReturnType<typeof fakeNetwork>) =>
  CartRelay.connectionLayer.pipe(
    Layer.provideMerge(StorefrontTokenProvider.connectionLayer),
    Layer.provideMerge(CallLimits.layer),
    Layer.provideMerge(Layer.merge(connection, network.layer)),
  );

const run = (network: ReturnType<typeof fakeNetwork>, input: CartRelayInput) =>
  Layer.build(relayLayer(network)).pipe(
    Effect.map(Context.get(CartRelay)),
    Effect.flatMap((relay) => relay.relay(input)),
  );

/** The requests that left for the Cart routes; the token request is the application's own and is not counted. */
const cartRequests = (network: ReturnType<typeof fakeNetwork>) => network.seen.filter((seen) => !isToken(seen));

const openCart = {
  amounts: { currencyCode: 'CZK', lines: [{ amount: '300', lineId: LINE }], termsRef: 'terms-1', total: '300' },
  cartId: CART,
  lines: [{ lineId: LINE, productId: PRODUCT, quantity: { amount: '3', unitId: UNIT }, variantId: VARIANT }],
  readiness: { blockers: [], state: 'READY' },
  revision: 7,
  state: 'OPEN_CART',
} satisfies Schema.Json;

const changed = json(200, { cartId: CART, outcome: 'UPDATED', revision: 8 }, { etag: '"8"' });

const answeredOf = (result: CartRelayResult): Effect.Effect<CartRelayAnswered> =>
  result.outcome === 'ANSWERED' ? Effect.succeed(result) : Effect.die(`The relay answered ${result.outcome}`);

const base = { marketId: marketOne, route: 'read' } as const satisfies CartRelayInput;

it.effect('sends one request with the application token, the Channel, the Market and the customer session', () =>
  Effect.gen(function* read() {
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, json(200, openCart, { etag: REVISION_7 })],
    ]);
    const result = yield* answeredOf(
      yield* run(network, {
        ...base,
        correlation: 'page-1',
        customerSession: Redacted.make(CUSTOMER),
        subject: PROFILE,
      }),
    );
    const [sent, ...more] = cartRequests(network);
    expect(more).toHaveLength(0);
    expect(sent?.method).toBe('GET');
    expect(sent?.url.pathname).toBe('/commerce-storefront-api-api/storefront/v1/carts/current');
    expect(sent?.url.searchParams.get('marketId')).toBe(marketOne);
    expect(sent?.url.searchParams.get('subject')).toBe(PROFILE);
    expect(sent?.headers['authorization']).toBe('Bearer app-token-1');
    expect(sent?.headers['ontos-channel']).toBe('B2C');
    expect(sent?.headers['ontos-customer-session']).toBe(CUSTOMER);
    expect(sent?.headers['x-correlation-id']).toBe('page-1');
    expect(result.status).toBe(200);
    expect(result.entityTag).toBe(REVISION_7);
    expect(result.body).toBeDefined();
    expect(JSON.parse(result.body ?? '')).toEqual(openCart);
  }),
);

it.effect('sends the Guest session reference only when there is no customer session, never both', () =>
  Effect.gen(function* identity() {
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, json(200, openCart)],
    ]);
    yield* run(network, { ...base, guestSession: Redacted.make(GUEST) });
    yield* run(network, { ...base, customerSession: Redacted.make(CUSTOMER), guestSession: Redacted.make(GUEST) });
    const [guest, customer] = cartRequests(network);
    expect(guest?.headers['ontos-guest-session']).toBe(GUEST);
    expect(guest?.headers['ontos-customer-session']).toBeUndefined();
    expect(customer?.headers['ontos-customer-session']).toBe(CUSTOMER);
    expect(customer?.headers['ontos-guest-session']).toBeUndefined();
  }),
);

it.effect('passes Idempotency-Key and If-Match through unchanged and sends the body the contract accepts, once', () =>
  Effect.gen(function* change() {
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, changed],
    ]);
    const result = yield* answeredOf(
      yield* run(network, {
        ...base,
        body: JSON.stringify({ quantity: { amount: '5', unitId: UNIT } }),
        idempotencyKey: KEY,
        ifMatch: REVISION_7,
        lineId: LINE,
        route: 'change',
      }),
    );
    const [sent, ...more] = cartRequests(network);
    expect(more).toHaveLength(0);
    expect(sent?.method).toBe('PATCH');
    expect(sent?.url.pathname.endsWith(`/carts/current/lines/${LINE}`)).toBe(true);
    expect(sent?.headers['idempotency-key']).toBe(KEY);
    expect(sent?.headers['if-match']).toBe(REVISION_7);
    expect(JSON.parse(sent?.body ?? '')).toEqual({ quantity: { amount: '5', unitId: UNIT } });
    expect(result.entityTag).toBe('"8"');
  }),
);

it.effect('answers a removal with 204 and no body, and carries the new revision', () =>
  Effect.gen(function* remove() {
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, new Response(null, { headers: { etag: '"9"' }, status: 204 })],
    ]);
    const result = yield* answeredOf(
      yield* run(network, { ...base, idempotencyKey: KEY, ifMatch: '"8"', lineId: LINE, route: 'remove' }),
    );
    expect(result.status).toBe(204);
    expect(result.body).toBeUndefined();
    expect(result.entityTag).toBe('"9"');
  }),
);

it.effect('relays the declared refusals with their status, each as the API worded it', () =>
  Effect.gen(function* refusals() {
    const answers = [
      [yield* problemAnswer({ code: 'SELECTION_REQUIRED', parameter: 'subject' }), 409, 'SELECTION_REQUIRED'],
      [yield* problemAnswer({ code: 'ACTION_REVISION_CONFLICT', status: 412 }), 412, 'ACTION_REVISION_CONFLICT'],
      [yield* problemAnswer({ code: 'ACTION_REVISION_REQUIRED' }), 428, 'ACTION_REVISION_REQUIRED'],
      [yield* problemAnswer({ code: 'ACTION_INVALID_INPUT', status: 422 }), 422, 'ACTION_INVALID_INPUT'],
      [
        yield* problemAnswer({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 }),
        503,
        'ACTION_SERVICE_UNAVAILABLE',
      ],
    ] as const;
    for (const [answer, status, code] of answers) {
      const network = fakeNetwork([
        [isToken, issued],
        [() => true, answer],
      ]);
      const result = yield* answeredOf(
        yield* run(network, { ...base, idempotencyKey: KEY, ifMatch: REVISION_7, lineId: LINE, route: 'remove' }),
      );
      expect(result.status).toBe(status);
      expect(result.problem?.code).toBe(code);
    }
  }),
);

it.effect('does not pass on an answer its contract does not declare for the route', () =>
  Effect.gen(function* undeclared() {
    // A code the route never declares, a voucher code that leaked into a body of no contract, and an answer of no contract.
    const answers = [
      yield* problemAnswer({ code: 'INVITATION_EXPIRED' }),
      json(200, { cartId: CART, voucherCode: 'SECRET-CODE' }),
      new Response('<html>', { status: 502 }),
    ];
    for (const answer of answers) {
      const network = fakeNetwork([
        [isToken, issued],
        [() => true, answer],
      ]);
      expect(yield* run(network, base)).toEqual({ outcome: 'OFF_CONTRACT' });
    }
  }),
);

const refusedCases: readonly (readonly [CartRelayInput, string])[] = [
  [{ route: 'read' }, 'MARKET_REQUIRED'],
  [{ ...base, ifMatch: 'W/"7"', lineId: LINE, route: 'remove' }, 'HEADER_INVALID'],
  [{ ...base, idempotencyKey: 'a\nb', lineId: LINE, route: 'remove' }, 'HEADER_INVALID'],
  [{ ...base, route: 'remove' }, 'LINE_REQUIRED'],
  [{ ...base, body: JSON.stringify({ additions: [], extra: 1 }), route: 'add' }, 'BODY_INVALID'],
  [{ ...base, body: 'not json', route: 'add' }, 'BODY_INVALID'],
  [{ ...base, body: '{}', route: 'read' }, 'BODY_INVALID'],
  [{ ...base, subject: 'a b' }, 'PARAMETER_INVALID'],
];

it.effect(
  'refuses before anything is sent: a Market is required, a header or body that is not the contract’s is refused',
  () =>
    Effect.gen(function* refused() {
      const network = fakeNetwork([
        [isToken, issued],
        [() => true, changed],
      ]);
      for (const [input, reason] of refusedCases) {
        expect(yield* run(network, input)).toEqual({ outcome: 'REFUSED', reason });
      }
      expect(network.seen).toHaveLength(0);
    }),
);

const addBody = JSON.stringify({
  additions: [{ productId: PRODUCT, quantity: { amount: '1', unitId: UNIT }, variantId: VARIANT }],
});

const lostNetwork = HttpClient.make((request) =>
  request.url.endsWith('/auth/oauth2/token')
    ? Effect.succeed(HttpClientResponse.fromWeb(request, issued.clone()))
    : Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) })),
);

it.effect(
  'says a request was sent and not answered when the transport fails, and that none was sent when the token fails',
  () =>
    Effect.gen(function* lost() {
      const sent = yield* run(
        { layer: Layer.succeed(HttpClient.HttpClient, lostNetwork), seen: [] },
        { ...base, body: addBody, idempotencyKey: KEY, route: 'add' },
      );
      expect(sent).toEqual({ outcome: 'LOST' });
      const noToken = yield* run(fakeNetwork([[isToken, json(503, {})]]), base);
      expect(noToken).toEqual({ outcome: 'NOT_SENT', reason: 'TOKEN' });
    }),
);

it.effect('never puts the Guest session or the customer session in the request URL or the body', () =>
  Effect.gen(function* quiet() {
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, changed],
    ]);
    yield* run(network, {
      ...base,
      body: JSON.stringify({ kind: 'CLEAR_CART_VOUCHER' }),
      customerSession: Redacted.make(CUSTOMER),
      guestSession: Redacted.make(GUEST),
      idempotencyKey: KEY,
      ifMatch: REVISION_7,
      route: 'choice',
    });
    const [sent] = cartRequests(network);
    expect(sent?.url.href).not.toContain(CUSTOMER);
    expect(sent?.url.href).not.toContain(GUEST);
    expect(sent?.body).not.toContain(CUSTOMER);
    expect(sent?.body).not.toContain(GUEST);
  }),
);

it.effect(
  'relays the transfer one to one: both authorities as headers, the choice as the body, the key as stated (#1934, #1975)',
  () =>
    Effect.gen(function* transfer() {
      const network = fakeNetwork([
        [isToken, issued],
        [() => true, json(200, { cartId: CART, outcome: 'TRANSFERRED', revision: 4 }, { etag: '"4"' })],
      ]);
      const result = yield* answeredOf(
        yield* run(network, {
          ...base,
          body: JSON.stringify({ choice: 'USE_GUEST' }),
          customerSession: Redacted.make(CUSTOMER),
          guestSession: Redacted.make(GUEST),
          idempotencyKey: KEY,
          route: 'transfer',
        }),
      );
      const [sent, ...more] = cartRequests(network);
      expect(more).toHaveLength(0);
      expect(sent?.method).toBe('POST');
      expect(sent?.url.pathname.endsWith('/storefront/v1/carts/current/transfer')).toBe(true);
      expect(sent?.url.searchParams.get('marketId')).toBe(marketOne);
      // The transfer's two authorities, and only for the transfer: the Guest session beside the customer's.
      expect(sent?.headers['ontos-customer-session']).toBe(CUSTOMER);
      expect(sent?.headers['ontos-guest-session']).toBe(GUEST);
      expect(sent?.headers['idempotency-key']).toBe(KEY);
      expect(JSON.parse(sent?.body ?? '')).toEqual({ choice: 'USE_GUEST' });
      expect(JSON.parse(result.body ?? '')).toEqual({ cartId: CART, outcome: 'TRANSFERRED', revision: 4 });
      expect(result.entityTag).toBe('"4"');
    }),
);

it.effect('refuses a transfer body the contract does not state, and passes on the transfer refusals it declares', () =>
  Effect.gen(function* transferRefusals() {
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, json(200, { cartId: CART, outcome: 'KEPT_TARGET', revision: 2 })],
    ]);
    const refused = yield* run(network, {
      ...base,
      body: JSON.stringify({ choice: 'MERGE' }),
      customerSession: Redacted.make(CUSTOMER),
      guestSession: Redacted.make(GUEST),
      route: 'transfer',
    });
    expect(refused).toEqual({ outcome: 'REFUSED', reason: 'BODY_INVALID' });
    expect(cartRequests(network)).toHaveLength(0);
    // An empty request is the contract's own first ask, when no choice was made yet.
    const first = yield* answeredOf(
      yield* run(network, {
        ...base,
        body: JSON.stringify({}),
        customerSession: Redacted.make(CUSTOMER),
        guestSession: Redacted.make(GUEST),
        route: 'transfer',
      }),
    );
    expect(first.status).toBe(200);
    expect(cartRequests(network)).toHaveLength(1);
  }),
);

it.effect('relays a repeat of an Order once, with the key as stated and the body the contract accepts', () =>
  Effect.gen(function* repeatOrder() {
    const repeated = {
      cartId: CART,
      lines: [{ lineId: LINE, outcome: 'ADDED', sourceLineId: 'l1' }],
      outcome: 'CREATED',
      revision: 1,
    } satisfies Schema.Json;
    const network = fakeNetwork([
      [isToken, issued],
      [() => true, json(200, repeated, { etag: '"1"' })],
    ]);
    const body = JSON.stringify({ orderId: 'order-1', profileId: PROFILE });
    const result = yield* answeredOf(
      yield* run(network, {
        ...base,
        body,
        customerSession: Redacted.make(CUSTOMER),
        idempotencyKey: KEY,
        route: 'repeat-order',
      }),
    );
    const [sent, ...more] = cartRequests(network);
    expect(more).toHaveLength(0);
    expect(sent?.method).toBe('POST');
    expect(sent?.url.pathname.endsWith('/carts/current/repeat-order')).toBe(true);
    expect(sent?.headers['idempotency-key']).toBe(KEY);
    expect(JSON.parse(sent?.body ?? '')).toEqual(JSON.parse(body));
    expect(JSON.parse(result.body ?? '')).toEqual(repeated);
    expect(result.entityTag).toBe('"1"');
    // a body with a field the contract does not state (a price, say) never leaves
    const refused = yield* run(network, {
      ...base,
      body: JSON.stringify({ orderId: 'order-1', price: '1', profileId: PROFILE }),
      idempotencyKey: KEY,
      route: 'repeat-order',
    });
    expect(refused).toEqual({ outcome: 'REFUSED', reason: 'BODY_INVALID' });
    expect(cartRequests(network)).toHaveLength(1);
  }),
);
