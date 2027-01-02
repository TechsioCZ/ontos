import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { channelRouteOwnerAttempts } from '../../api/ingress/channel-routes.ts';
import { purchaseOwner } from './localized-purchase-owner.ts';
import { STOREFRONT_ORIGIN, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

/*
 * Demo divergence (demo/sales-crm only): the demo storefronts' Merchandise reads through the governed
 * `storefront-merchandise` routes (contract `storefront-merchandise.ts`).
 */

const RECORDS_PATH = '/merchandise-api/reads/records';
const MEDIA_PATH = '/merchandise-api/reads/media';
const ACCOUNT_PATH = '/commerce-customer-context-api/api/portal-auth/customer-account';
const SESSION = 'commerce-portal.session_token=session-secret-value';
const accountId = 'customer-account-1';

const page = { orders: [], products: [], revision: 7, total: 0 };
const image = { contentBase64: 'aGk=', contentSha256: 'a'.repeat(64), mimeType: 'image/png' };

const ask = (
  path: string,
  body: NonNullable<Sent['body']>,
  headers: Readonly<Record<string, string | null>> = {},
): Sent => ({
  body,
  channel: 'B2C',
  headers: { origin: STOREFRONT_ORIGIN, ...headers },
  method: 'POST',
  path,
});

const customerOrders = (query: string, headers: Readonly<Record<string, string | null>>): Sent => ({
  channel: 'B2C',
  headers: { origin: STOREFRONT_ORIGIN, ...headers },
  method: 'GET',
  path: `/merchandise/customer-orders${query}`,
});

const owners: Owners = ({ pathname }) => {
  if (pathname === RECORDS_PATH) {
    return json(200, { ...page, staffOnly: 'never answered' });
  }
  if (pathname === MEDIA_PATH) {
    return json(200, image);
  }
  return pathname === ACCOUNT_PATH
    ? json(200, { account: { id: accountId, partyId: 'party-1' }, state: 'authenticated' })
    : undefined;
};

const audiencesOf = (delegations: readonly unknown[]) =>
  delegations.map((asked) => Schema.decodeUnknownSync(Schema.Struct({ audience: Schema.String }))(asked).audience);

describe('Storefront Merchandise reads (demo)', () => {
  it.live('asks for the owner credential beside the admission of the storefront, once, and never for a held one', () =>
    Effect.gen(function* credentialAhead() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const view = { storefront: true, storefrontCatalog: { fields: 'card', page: 1 } };
      const read = ask('/currency-aware/merchandise/records', { view });
      const foreign = yield* wire.send({ ...read, headers: { origin: 'https://evil.example' } });
      expect(foreign.status).toBe(403);
      // The credential was begun before Storefront Registry was asked, and the owner was not called with it.
      expect(audiencesOf(wire.delegations)).toStrictEqual(['merchandise', 'storefront-registry']);
      expect(wire.calls).toStrictEqual([]);
      expect((yield* wire.send(read)).status).toBe(200);
      expect(audiencesOf(wire.delegations).slice(2)).toStrictEqual(['merchandise']);
      expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([RECORDS_PATH]);
    }),
  );

  it.live('asks for the Merchandise credential while the realm proves the account, once per read', () =>
    Effect.gen(function* credentialBesideProof() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      yield* wire.send(ask('/merchandise/records', { view: { storefront: true } }));
      const before = { calls: wire.calls.length, delegations: wire.delegations.length };
      expect((yield* wire.send(customerOrders('', { 'ontos-customer-session': SESSION }))).status).toBe(200);
      expect(audiencesOf(wire.delegations.slice(before.delegations))).toStrictEqual([
        'merchandise',
        'commerce-customer-context',
      ]);
      expect(wire.calls.slice(before.calls).map(({ pathname }) => pathname)).toStrictEqual([
        ACCOUNT_PATH,
        RECORDS_PATH,
      ]);
    }),
  );

  it.live('RD-01 RD-06 preserves market currency and account proof on currency-aware reads', () =>
    Effect.gen(function* currencyReads() {
      const market = { configured: true, currency: 'GBP', marketId: '11111111-1111-4111-8111-111111111111' };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) =>
        call.pathname === RECORDS_PATH ? json(200, { ...page, market, staffOnly: true }) : owners(call),
      );
      const view = { storefront: true, storefrontCatalog: { fields: 'card', page: 1 } };
      const catalog = yield* wire.send(ask('/currency-aware/merchandise/records', { view }));
      expect(decodeJson(catalog.text)).toStrictEqual({ ...page, market });
      const path = '/currency-aware/merchandise/customer-orders';
      const refused = yield* wire.send({ ...customerOrders('', { 'ontos-customer-session': null }), path });
      expect(refused.status).toBe(401);
      expect(wire.calls).toHaveLength(1);
      const answer = yield* wire.send({ ...customerOrders('', { 'ontos-customer-session': SESSION }), path });
      expect(decodeJson(answer.text)).toStrictEqual({ ...page, market });
      expect(wire.calls.at(-1)?.body).toMatchObject({
        view: { storefrontCustomerOrders: { customerAccountId: accountId } },
      });
      const legacy = yield* wire.send(customerOrders('', { 'ontos-customer-session': SESSION }));
      expect(legacy.status).toBe(503);
      expect(decodeJson(legacy.text)).toMatchObject({ code: 'PRODUCT_DATA_UNAVAILABLE' });
    }),
  );

  it.live('RD-01 answers a catalog page of the records read with only its storefront fields', () =>
    Effect.gen(function* catalogPage() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const view = { storefront: true, storefrontCatalog: { fields: 'card', page: 1 } };
      const answer = yield* wire.send(ask('/merchandise/records', { view }));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(page);
      expect(wire.calls.map(({ body, pathname }) => ({ body, pathname }))).toStrictEqual([
        { body: { view }, pathname: RECORDS_PATH },
      ]);
    }),
  );

  it.live('answers published currencies unchanged and refuses a fourth currency without repricing', () =>
    Effect.gen(function* marketCurrency() {
      for (const currency of ['CZK', 'EUR', 'PLN', 'USD']) {
        const market = { configured: true, currency, marketId: '50000000-0000-4000-8000-000000000001' };
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, () => json(200, { ...page, market }));
        const view = { storefront: true, storefrontCatalog: { fields: 'card', page: 1 } };
        const answer = yield* wire.send(ask('/merchandise/records', { view }));
        expect(answer.status).toBe(currency === 'USD' ? 503 : 200);
        expect(decodeJson(answer.text)).toMatchObject(
          currency === 'USD' ? { code: 'PRODUCT_DATA_UNAVAILABLE' } : { market },
        );
      }
    }),
  );

  it.live('RD-02 answers one product image', () =>
    Effect.gen(function* productImage() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(
        ask('/merchandise/media', { image: 'media:asset-1', productId: 'product-1', rendition: 'thumbnail' }),
      );
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(image);
    }),
  );

  it.live('RD-09 answers an order document only through the order and its secret submission id', () =>
    Effect.gen(function* orderDocument() {
      const pdf = {
        contentBase64: 'JVBERi0=',
        contentSha256: 'b'.repeat(64),
        filename: 'FV-1.pdf',
        mimeType: 'application/pdf',
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) => {
        if (request.pathname !== MEDIA_PATH) {
          return owners(request);
        }
        // Merchandise finds the document only for the order's own secret submission id.
        return JSON.stringify(request.body).includes('sf-proof-0001')
          ? json(200, pdf)
          : json(404, { _tag: 'MediaNotFoundProblem', status: 404 });
      });
      const document = { kind: 'INVOICE', number: 'FV-1', orderId: 'order-0001' };
      const answer = yield* wire.send(
        ask('/merchandise/order-document', { ...document, clientRequestId: 'sf-proof-0001' }),
      );
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(pdf);
      expect(wire.calls[0]?.body).toStrictEqual({ orderDocument: { ...document, clientRequestId: 'sf-proof-0001' } });
      const guessed = yield* wire.send(
        ask('/merchandise/order-document', { ...document, clientRequestId: 'sf-guess-0001' }),
      );
      expect(guessed.status).toBe(404);
      expect(decodeJson(guessed.text)).toMatchObject({ code: 'CONTENT_NOT_FOUND' });
      const unproven = yield* wire.send(ask('/merchandise/order-document', document));
      expect(unproven.status).toBe(400);
    }),
  );

  it.live('RD-06 reads the orders of the account the portal session proves, never one the storefront names', () =>
    Effect.gen(function* ownOrders() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const naming = yield* wire.send(
        customerOrders('?customerAccountId=someone-else', { 'ontos-customer-session': SESSION }),
      );
      expect(naming.status).toBe(400);
      expect(wire.calls).toStrictEqual([]);
      const answer = yield* wire.send(customerOrders('?offset=10', { 'ontos-customer-session': SESSION }));
      expect(answer.status).toBe(200);
      const account = wire.calls.find(({ pathname }) => pathname === ACCOUNT_PATH);
      expect(account?.headers).toMatchObject({ cookie: SESSION, origin: STOREFRONT_ORIGIN });
      expect(wire.calls.find(({ pathname }) => pathname === RECORDS_PATH)?.body).toStrictEqual({
        view: { storefront: true, storefrontCustomerOrders: { customerAccountId: accountId, offset: 10 } },
      });
    }),
  );

  it.live(
    'ID-03 ID-04 RD-08 refuses without a token, from an unlisted origin, and without or with a refused session',
    () =>
      Effect.gen(function* refused() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const view = { storefront: true };
        const missing = yield* wire.send(ask('/merchandise/records', { view }, { authorization: null }));
        const foreign = yield* wire.send(ask('/merchandise/records', { view }, { origin: 'https://evil.example' }));
        const withoutSession = yield* wire.send(customerOrders('', { 'ontos-customer-session': null }));
        expect([missing.status, foreign.status, withoutSession.status]).toStrictEqual([401, 403, 401]);
        expect(decodeJson(withoutSession.text)).toMatchObject({ code: 'CUSTOMER_SESSION_REQUIRED' });
        expect(wire.calls).toStrictEqual([]);

        const refusing = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) =>
          request.pathname === ACCOUNT_PATH ? json(401, { _tag: 'Unauthorized', status: 401 }) : owners(request),
        );
        const invalid = yield* refusing.send(customerOrders('', { 'ontos-customer-session': SESSION }));
        expect(decodeJson(invalid.text)).toMatchObject({ code: 'CUSTOMER_SESSION_INVALID' });
        expect(refusing.calls.map(({ pathname }) => pathname)).toStrictEqual([ACCOUNT_PATH]);
      }),
  );

  it.live('never reads a customer-orders view through the records question', () =>
    Effect.gen(function* noCustomerView() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      yield* wire.send(
        ask('/merchandise/records', {
          view: { storefront: true, storefrontCustomerOrders: { customerAccountId: 'someone-else' } },
        }),
      );
      for (const { body } of wire.calls) {
        expect(JSON.stringify(body)).not.toContain('someone-else');
      }
    }),
  );
});

const SECTIONS_PATH = '/merchandise-api/reads/resolved-homepage-sections';
const CONTEXT_PATH = '/commerce-customer-context-api/reads/storefront-purchasing-context';

it.live(
  'RD-11 resolves the homepage sections of this application for a guest or the proven account, each time anew',
  () =>
    Effect.gen(function* homepageSections() {
      const marketId = '50000000-0000-4000-8000-000000000001';
      expect(channelRouteOwnerAttempts('storefront-merchandise.homepage-sections')).toBe(4);
      const contextOwner = purchaseOwner('sroub');
      const resolved = {
        configured: true,
        resolvedAt: '2027-01-01T08:00:00.000Z',
        sections: [
          {
            cards: [
              {
                detailPath: '/produkt/sroub?variantDetail=m6x40',
                parameters: [],
                productName: 'Šroub',
                variant: { productId: 'sroub', variantId: 'm6x40' },
                variantCode: 'S-40',
              },
            ],
            id: '60000000-0000-4000-8000-000000000001',
            name: 'Nejprodávanější',
          },
        ],
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) =>
        request.pathname === SECTIONS_PATH
          ? json(200, { ...resolved, staffOnly: true })
          : (owners(request) ?? contextOwner(request)),
      );
      const read = (session: string | null, query = `?marketId=${marketId}`) =>
        wire.send({
          ...customerOrders('', { 'ontos-customer-session': session }),
          path: `/merchandise/homepage-sections${query}`,
        });
      const asked = () => wire.calls.filter(({ pathname }) => pathname === SECTIONS_PATH).map(({ body }) => body);
      const answer = yield* read(null);
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(resolved);
      expect((yield* read(SESSION)).status).toBe(200);
      expect((yield* read(null)).status).toBe(200);
      // The purchasing context is the guest's, also for the signed-in customer, and is asked anew for each request.
      const guest = { contextResolutionRef: 'context', customer: { kind: 'guest' }, domain: 'shop-a', marketId };
      expect(asked()).toStrictEqual([
        guest,
        { ...guest, customer: { customerAccountId: accountId, kind: 'account' } },
        guest,
      ]);
      const contexts = wire.calls.filter(({ pathname }) => pathname === CONTEXT_PATH).map(({ body }) => body);
      expect(contexts).toStrictEqual(Array.from({ length: 3 }, () => ({ channel: 'B2C', marketId })));
      // Neither the customer nor the domain is the caller's to name, and a refused session is no guest.
      expect((yield* read(null, `?marketId=${marketId}&domain=other-shop`)).status).toBe(400);
      expect((yield* read('not-a-portal-cookie=1')).status).toBe(401);
      expect(asked()).toHaveLength(3);
    }),
);

it.live.each([
  { answer: () => json(503, {}), name: 'the purchasing context is unavailable' },
  { answer: () => json(200, { outcome: 'CURRENCY_UNAVAILABLE' }), name: 'no purchasing context is issued' },
])('RD-11 still asks Merchandise for the homepage sections when $name', ({ answer }) =>
  Effect.gen(function* withoutContext() {
    const marketId = '50000000-0000-4000-8000-000000000001';
    const resolved = { configured: true, resolvedAt: '2027-01-01T08:00:00.000Z', sections: [] };
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) => {
      if (pathname === CONTEXT_PATH) {
        return answer();
      }
      return pathname === SECTIONS_PATH ? json(200, resolved) : undefined;
    });
    const sent = yield* wire.send({
      ...customerOrders('', { 'ontos-customer-session': null }),
      path: `/merchandise/homepage-sections?marketId=${marketId}`,
    });
    expect(sent.status).toBe(200);
    expect(decodeJson(sent.text)).toStrictEqual(resolved);
    expect(wire.calls.map(({ body, pathname }) => ({ body, pathname }))).toStrictEqual([
      { body: { channel: 'B2C', marketId }, pathname: CONTEXT_PATH },
      { body: { customer: { kind: 'guest' }, domain: 'shop-a', marketId }, pathname: SECTIONS_PATH },
    ]);
  }),
);

it.live('RD-10 reads only the session’s carts and refuses another account’s collection', () =>
  Effect.gen(function* carts() {
    const marketId = '50000000-0000-4000-8000-000000000001';
    const sent = {
      ...customerOrders('', { 'ontos-customer-session': SESSION }),
      path: `/merchandise/customer-carts?marketId=${marketId}`,
    };
    const own = { customerAccountId: accountId, marketId, revision: 0 };
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) =>
      request.pathname === RECORDS_PATH ? json(200, { customerCarts: own }) : owners(request),
    );
    const answer = yield* wire.send(sent);
    expect(answer.status).toBe(200);
    expect(decodeJson(answer.text)).toStrictEqual(own);
    expect(wire.calls.at(-1)?.body).toStrictEqual({
      view: { storefront: true, storefrontCustomerCarts: { customerAccountId: accountId, marketId } },
    });
    const wrong = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) =>
      request.pathname === RECORDS_PATH
        ? json(200, { customerCarts: { ...own, customerAccountId: 'other-account' } })
        : owners(request),
    );
    const refused = yield* wrong.send(sent);
    expect(refused.status).not.toBe(200);
    expect(refused.text).not.toContain('other-account');
  }),
);
