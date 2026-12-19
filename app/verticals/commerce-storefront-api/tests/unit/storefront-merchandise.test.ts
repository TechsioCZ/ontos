import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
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

describe('Storefront Merchandise reads (demo)', () => {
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
