import { Effect } from 'effect';
import type { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

/*
 * Demo divergence (demo/sales-crm only): a demo storefront's order through the governed `storefront-orders` route,
 * placed once with Merchandise's storefront order Action (contract `storefront-orders.ts`).
 */

const ACTION_PATH = '/merchandise-api/merchandise/actions/place-storefront-order';
const ACCOUNT_PATH = '/commerce-customer-context-api/api/portal-auth/customer-account';
const SESSION = 'commerce-portal.session_token=session-secret-value';
const account = { id: 'customer-account-1', partyId: 'party-1' };

const command = {
  _tag: 'PlaceStorefrontOrder',
  clientRequestId: 'sf-order-12345678',
  lines: [{ expectedUnitPriceMinor: 12_100, productId: 'product-1', quantity: 2 }],
  shippingMethod: 'PPL',
} as const;
const placed = { issues: [], lines: [], orderId: 'order-1', orderNumber: '2026-0001', outcome: 'PLACED' };

const place = (
  named: { readonly customerAccountId?: string; readonly partyId?: string },
  headers: Readonly<Record<string, string | null>>,
): Sent => ({
  body: { command: { ...command, ...named }, expectedRevision: 3 },
  channel: 'B2C',
  headers: { 'idempotency-key': 'order-1', origin: STOREFRONT_ORIGIN, ...headers },
  method: 'POST',
  path: '/orders',
});

/** Opening a payment of order-1 again, with the shopper's proof. */
const startPayment = (
  proof: { readonly clientRequestId?: string; readonly customerAccountId?: string },
  headers: Readonly<Record<string, string | null>> = {},
): Sent => ({
  body: { command: { _tag: 'StartStorefrontPayment', orderId: 'order-1', ...proof }, expectedRevision: 0 },
  channel: 'B2C',
  headers: { 'idempotency-key': 'sf-pay-start-1', origin: STOREFRONT_ORIGIN, ...headers },
  method: 'POST',
  path: '/orders',
});

const owners: Owners = ({ pathname }) => {
  if (pathname === ACTION_PATH) {
    return json(200, { entityIds: ['order-1'], staffOnly: 'never answered', storefrontOrder: placed });
  }
  return pathname === ACCOUNT_PATH ? json(200, { account, state: 'authenticated' }) : undefined;
};

/** The same owners, for an account that buys for `company`. */
const buyingFor =
  (company: Schema.JsonObject): Owners =>
  (call) =>
    call.pathname === ACCOUNT_PATH
      ? json(200, { account: { ...account, company }, state: 'authenticated' })
      : owners(call);

/** The status of an order `partyId` places for an account that buys for `company`, and what Merchandise was sent. */
const orderFor = (company: Schema.JsonObject, partyId: string) =>
  makeWire(makeCommerceStorefrontApiApiRuntime, buyingFor(company)).pipe(
    Effect.flatMap((wire) =>
      wire
        .send(place({ customerAccountId: account.id, partyId }, { 'ontos-customer-session': SESSION }))
        .pipe(Effect.map(({ status }) => [status, wire.calls.at(-1)?.body])),
    ),
  );

describe('Storefront orders (demo)', () => {
  it.live('takes one Merchandise credential per order, begun beside the fresh admission of the storefront', () =>
    Effect.gen(function* credentialAhead() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const sent = place(
        { customerAccountId: account.id, partyId: account.partyId },
        { 'ontos-customer-session': SESSION },
      );
      for (const round of [1, 2]) {
        expect((yield* wire.send({ ...sent, path: '/currency-aware/orders' })).status).toBe(200);
        expect(wire.delegations).toHaveLength(3 * round);
        expect(wire.delegations.slice(-3)).toMatchObject([
          { audience: 'merchandise' },
          { audience: 'storefront-registry' },
          { audience: 'commerce-customer-context' },
        ]);
      }
      expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([
        ACCOUNT_PATH,
        ACTION_PATH,
        ACCOUNT_PATH,
        ACTION_PATH,
      ]);
    }),
  );

  it.live('marks an order of a staff member acting as the customer, whatever the storefront states about it', () =>
    Effect.gen(function* staffOrder() {
      const impersonation = {
        expiresAt: '2027-01-02T10:30:00.000Z',
        impersonationId: '11111111-1111-4111-8111-111111111111',
        staffName: 'Eva Obsluha',
        staffPrincipalId: '22222222-2222-4222-8222-222222222222',
        testOrders: true,
      };
      const named = place(
        { customerAccountId: account.id, partyId: account.partyId },
        { 'ontos-customer-session': SESSION },
      );
      const acted = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (call) =>
        call.pathname === ACCOUNT_PATH ? json(200, { account, impersonation, state: 'authenticated' }) : owners(call),
      );
      expect((yield* acted.send({ ...named, path: '/currency-aware/orders' })).status).toBe(200);
      const [proof, order] = acted.calls;
      // The realm records the order under both people before Merchandise is asked to place it.
      expect(proof?.headers?.['x-ontos-customer-operation']).toBe('order.place');
      expect(order?.body).toMatchObject({
        placedByStaff: {
          staffName: 'Eva Obsluha',
          staffPrincipalId: '22222222-2222-4222-8222-222222222222',
          testOrders: true,
        },
      });

      const own = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const claimed = {
        ...named,
        body: {
          command: { ...command, customerAccountId: account.id },
          expectedRevision: 3,
          placedByStaff: impersonation,
        },
      };
      yield* own.send({ ...claimed, path: '/currency-aware/orders' });
      expect(
        own.calls
          .filter(({ pathname }) => pathname === ACTION_PATH)
          .every(({ body }) => !JSON.stringify(body).includes('placedByStaff')),
      ).toBe(true);
    }),
  );

  it.live('states no delay of the Merchandise credential when the account proof ends the order first', () =>
    Effect.gen(function* untakenThrottle() {
      const wire = yield* makeWire(
        makeCommerceStorefrontApiApiRuntime,
        ({ pathname }) => (pathname === ACCOUNT_PATH ? json(503, { status: 503, title: 'unavailable' }) : undefined),
        {
          exchange: (audience) =>
            audience === 'merchandise'
              ? json(429, {
                  _tag: 'GatewayRateLimitedProblem',
                  code: 'gateway_rate_limited',
                  detail: 'throttled',
                  retryAfterSeconds: 77,
                  status: 429,
                  title: 'Too many requests',
                  type: 'https://ontos.dev/problems/gateway-rate-limited',
                })
              : null,
        },
      );
      const path = '/currency-aware/orders';
      const unproven = yield* wire.send({
        ...place({ customerAccountId: account.id }, { 'ontos-customer-session': SESSION }),
        path,
      });
      expect(unproven.status).toBe(503);
      expect(decodeJson(unproven.text)).toMatchObject({ code: 'AUTHORIZATION_UNAVAILABLE' });
      expect(unproven.headers['retry-after']).toBeUndefined();
      expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([ACCOUNT_PATH]);
      // An order that takes the credential states its delay.
      const throttled = yield* wire.send({ ...place({}, {}), path });
      expect(throttled.headers['retry-after']).toBe('77');
    }),
  );

  it.live('ACT-01 preserves market currency and the idempotency key on currency-aware orders', () =>
    Effect.gen(function* currencyOrder() {
      const market = { configured: true, currency: 'GBP', marketId: '11111111-1111-4111-8111-111111111111' };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === ACTION_PATH
          ? json(200, { entityIds: ['order-1'], storefrontOrder: { ...placed, market } })
          : undefined,
      );
      const path = '/currency-aware/orders';
      const refused = yield* wire.send({
        ...place({ customerAccountId: account.id }, { 'ontos-customer-session': null }),
        path,
      });
      expect(refused.status).toBe(401);
      expect(wire.calls).toHaveLength(0);
      const answer = yield* wire.send({ ...place({}, {}), path });
      expect(decodeJson(answer.text)).toStrictEqual({ ...placed, market });
      expect(wire.calls).toHaveLength(1);
      expect(wire.calls[0]?.headers).toMatchObject({ 'idempotency-key': 'order-1' });
    }),
  );

  it.live('keeps the same order and key across both retry directions; only v1 constrains currency', () =>
    Effect.gen(function* retryAcrossRoutes() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const body = { command: { ...command, marketId: '50000000-0000-4000-8000-000000000001' }, expectedRevision: 3 };
      for (const path of ['/orders', '/currency-aware/orders', '/orders']) {
        const answer = yield* wire.send({ ...place({}, {}), body, path });
        expect(answer.status).toBe(200);
      }
      const admitted = { ...body, storefrontAppId: 'shop-a' };
      const guarded = { ...admitted, acceptedCurrencies: ['CZK', 'EUR', 'PLN'] };
      expect(wire.calls.map((call) => call.body)).toStrictEqual([guarded, admitted, guarded]);
      for (const call of wire.calls) {
        expect(call.headers).toMatchObject({ 'idempotency-key': 'order-1' });
      }
    }),
  );

  it.live('answers an order Merchandise parks for approval as not placed', () =>
    Effect.gen(function* parkedOrder() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === ACTION_PATH
          ? json(202, { _tag: 'ActionProposalAccepted', proposalId: '60000000-0000-4000-8000-000000000001' })
          : undefined,
      );
      const answer = yield* wire.send(place({}, {}));
      expect(answer.status).toBe(403);
      expect(decodeJson(answer.text)).toMatchObject({ code: 'ACTION_APPROVAL_REQUIRED' });
    }),
  );

  it.live('does not present a fourth currency as a v1 order result', () =>
    Effect.gen(function* unsupportedCurrency() {
      const market = { configured: true, currency: 'USD', marketId: '50000000-0000-4000-8000-000000000001' };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === ACTION_PATH
          ? json(200, { entityIds: ['order-1'], storefrontOrder: { ...placed, market } })
          : undefined,
      );
      const answer = yield* wire.send(place({}, {}));
      expect(answer.status).toBe(503);
      expect(decodeJson(answer.text)).toMatchObject({ code: 'ACTION_SERVICE_UNAVAILABLE' });
    }),
  );

  it.live('never confirms a placed order that is not among the records the Action wrote', () =>
    Effect.gen(function* unprovenOrder() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === ACTION_PATH ? json(200, { entityIds: ['order-2'], storefrontOrder: placed }) : undefined,
      );
      const answer = yield* wire.send(place({}, {}));
      expect(answer.status).toBe(503);
      expect(decodeJson(answer.text)).toMatchObject({ code: 'ACTION_COMMIT_UNCONFIRMED' });
    }),
  );

  it.live('records a confirmed mock payment result through the storefront order route without a shopper session', () =>
    Effect.gen(function* paymentRecorded() {
      const paymentCommand = {
        _tag: 'RecordStorefrontPayment',
        orderId: 'order-1',
        outcome: 'PAID',
        provider: 'MOCK_HOSTED',
        providerRef: 'mock-00000000-0000-0000-0000-000000000001',
      } as const;
      const recorded = {
        issues: [],
        lines: [],
        orderId: 'order-1',
        orderNumber: '2026-0001',
        outcome: 'PAYMENT_RECORDED',
        paymentStatus: 'PAID',
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === ACTION_PATH ? json(200, { entityIds: ['order-1'], storefrontOrder: recorded }) : undefined,
      );
      const answer = yield* wire.send({
        body: { command: paymentCommand, expectedRevision: 3 },
        channel: 'B2C',
        headers: { 'idempotency-key': 'payment-1', origin: STOREFRONT_ORIGIN },
        method: 'POST',
        path: '/orders',
      });
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(recorded);
      expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([ACTION_PATH]);
      expect(wire.calls[0]?.body).toStrictEqual({ command: paymentCommand, expectedRevision: 3 });
    }),
  );

  it.live('opens a payment again only for the guest proof or the account the portal session proves', () =>
    Effect.gen(function* paymentStarted() {
      const started = {
        issues: [],
        lines: [],
        orderId: 'order-1',
        orderNumber: '2026-0001',
        outcome: 'PAYMENT_STARTED',
        paymentStatus: 'CANCELLED',
        totalMinor: 12_062,
      };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) => {
        if (pathname === ACTION_PATH) {
          return json(200, { entityIds: [], storefrontOrder: started });
        }
        return pathname === ACCOUNT_PATH ? json(200, { account, state: 'authenticated' }) : undefined;
      });
      const guest = yield* wire.send(startPayment({ clientRequestId: 'sf-order-12345678' }));
      expect(guest.status).toBe(200);
      expect(decodeJson(guest.text)).toStrictEqual(started);
      expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([ACTION_PATH]);
      const customer = yield* wire.send(
        startPayment({ customerAccountId: account.id }, { 'ontos-customer-session': SESSION }),
      );
      expect(customer.status).toBe(200);
      const anotherAccount = yield* wire.send(
        startPayment({ customerAccountId: 'customer-account-2' }, { 'ontos-customer-session': SESSION }),
      );
      expect(decodeJson(anotherAccount.text)).toMatchObject({ code: 'CUSTOMER_SESSION_INVALID' });
      expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([
        ACTION_PATH,
        ACCOUNT_PATH,
        ACTION_PATH,
        ACCOUNT_PATH,
      ]);
    }),
  );

  it.live('never confirms an opened payment for which the Action wrote a record', () =>
    Effect.gen(function* unprovenStart() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === ACTION_PATH
          ? json(200, {
              entityIds: ['order-1'],
              storefrontOrder: { issues: [], lines: [], orderId: 'order-1', outcome: 'PAYMENT_STARTED' },
            })
          : undefined,
      );
      const answer = yield* wire.send({
        body: {
          command: { _tag: 'StartStorefrontPayment', clientRequestId: 'sf-order-12345678', orderId: 'order-1' },
          expectedRevision: 0,
        },
        channel: 'B2C',
        headers: { 'idempotency-key': 'sf-pay-start-2', origin: STOREFRONT_ORIGIN },
        method: 'POST',
        path: '/orders',
      });
      expect(answer.status).toBe(503);
    }),
  );

  it.live('ACT-01 places a guest order once with Merchandise and answers its result', () =>
    Effect.gen(function* guestOrder() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(place({}, {}));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(placed);
      expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([ACTION_PATH]);
      expect(wire.calls[0]?.headers).toMatchObject({ 'idempotency-key': 'order-1' });
      expect(wire.calls[0]?.body).toStrictEqual({ command, expectedRevision: 3, storefrontAppId: 'shop-a' });
    }),
  );

  it.live('ACT-01 places a signed-in order only for the account and Party the portal session proves', () =>
    Effect.gen(function* customerOrder() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(
        place({ customerAccountId: account.id, partyId: account.partyId }, { 'ontos-customer-session': SESSION }),
      );
      expect(answer.status).toBe(200);
      expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([ACCOUNT_PATH, ACTION_PATH]);
    }),
  );

  it.live('places an order of a company only for the company the session buys for now', () =>
    Effect.gen(function* companyOrder() {
      const active = { counterpartyId: 'counterparty-1', partyId: 'company-party', state: 'ACTIVE' };
      expect(yield* orderFor(active, 'company-party')).toMatchObject([200, { command: { partyId: 'company-party' } }]);
      expect(yield* orderFor(active, 'other-company')).toStrictEqual([401, undefined]);
      expect(yield* orderFor({ state: 'UNAVAILABLE' }, 'company-party')).toStrictEqual([401, undefined]);
    }),
  );

  it.live(
    'ID-03 ID-04 RD-08 refuses without a token, from an unlisted origin, without a key or for another customer',
    () =>
      Effect.gen(function* refusedOrder() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const missing = yield* wire.send(place({}, { authorization: null }));
        const foreign = yield* wire.send(place({}, { origin: 'https://evil.example' }));
        const withoutKey = yield* wire.send(place({}, { 'idempotency-key': null }));
        expect([missing.status, foreign.status, withoutKey.status]).toStrictEqual([401, 403, 428]);
        expect(wire.calls).toStrictEqual([]);

        const withoutSession = yield* wire.send(
          place({ customerAccountId: account.id }, { 'ontos-customer-session': null }),
        );
        const anotherAccount = yield* wire.send(
          place({ customerAccountId: 'customer-account-2' }, { 'ontos-customer-session': SESSION }),
        );
        const anotherParty = yield* wire.send(
          place({ customerAccountId: account.id, partyId: 'party-2' }, { 'ontos-customer-session': SESSION }),
        );
        expect(decodeJson(withoutSession.text)).toMatchObject({ code: 'CUSTOMER_SESSION_REQUIRED' });
        for (const refused of [anotherAccount, anotherParty]) {
          expect(decodeJson(refused.text)).toMatchObject({ code: 'CUSTOMER_SESSION_INVALID' });
        }
        expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([ACCOUNT_PATH, ACCOUNT_PATH]);
      }),
  );
});

it.live('ACT-10 saves two carts only under the proven account', () =>
  Effect.gen(function* carts() {
    const marketId = '50000000-0000-4000-8000-000000000001';
    const collection = {
      activeCartId: 'second',
      carts: ['first', 'second'].map((id) => ({ cart: { lines: [], version: 3 }, id, name: id })),
    };
    const save = (customerAccountId: string): Sent => ({
      ...place({}, { 'ontos-customer-session': SESSION }),
      body: { command: { _tag: 'SaveCustomerCarts', collection, customerAccountId, marketId }, expectedRevision: 0 },
      path: '/merchandise/customer-carts',
    });
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, (request) =>
      request.pathname === ACTION_PATH ? json(200, { entityIds: [], revision: 1 }) : owners(request),
    );
    const wrong = yield* wire.send(save('other-account'));
    expect(decodeJson(wrong.text)).toMatchObject({ code: 'CUSTOMER_SESSION_INVALID' });
    expect(wire.calls.some((call) => call.pathname === ACTION_PATH)).toBe(false);
    const saved = yield* wire.send(save(account.id));
    expect(decodeJson(saved.text)).toStrictEqual({ revision: 1 });
    expect(wire.calls.at(-1)?.body).toStrictEqual(save(account.id).body);
  }),
);

const withdrawalRequest = {
  customerEmail: 'jana@example.cz',
  customerName: 'Jana Nováková',
  orderNumber: 'OBJ-2026-0030',
  requestId: '77777777-7777-4777-8777-777777777777',
} as const;
const withdrawalResult = {
  deadlineAt: '2027-01-12',
  deadlineReason: 'WITHIN_PERIOD',
  deadlineState: 'TIMELY',
  outcome: 'RECORDED',
  submittedAt: '2026-12-29T10:00:00.000Z',
  withdrawalId: '88888888-8888-4888-8888-888888888888',
} as const;
const withdraw = (headers: Readonly<Record<string, string | null>> = {}): Sent => ({
  body: withdrawalRequest,
  channel: 'B2C',
  headers: { 'idempotency-key': 'withdrawal-1', origin: STOREFRONT_ORIGIN, ...headers },
  method: 'POST',
  path: '/withdrawals',
});

it.live('ACT-01 records a guest withdrawal once with Merchandise and answers its receipt', () =>
  Effect.gen(function* withdrawalRecorded() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
      pathname === ACTION_PATH ? json(200, { entityIds: [], storefrontWithdrawal: withdrawalResult }) : undefined,
    );
    const answer = yield* wire.send(withdraw());
    expect(answer.status).toBe(200);
    expect(decodeJson(answer.text)).toStrictEqual(withdrawalResult);
    expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([ACTION_PATH]);
    expect(wire.calls[0]?.headers).toMatchObject({ 'idempotency-key': 'withdrawal-1' });
    expect(wire.calls[0]?.body).toStrictEqual({
      command: { _tag: 'SubmitStorefrontWithdrawal', ...withdrawalRequest },
      expectedRevision: 0,
    });
    const refused = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
      pathname === ACTION_PATH
        ? json(200, { entityIds: [], storefrontWithdrawal: { outcome: 'NOT_VERIFIED' } })
        : undefined,
    ).pipe(Effect.flatMap((foreign) => foreign.send(withdraw())));
    expect(decodeJson(refused.text)).toStrictEqual({ outcome: 'NOT_VERIFIED' });
  }),
);

it.live(
  'ID-03 ID-04 RD-08 refuses a withdrawal without a token, origin or key and never confirms an invalid owner answer',
  () =>
    Effect.gen(function* refusedWithdrawal() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const missing = yield* wire.send(withdraw({ authorization: null }));
      const foreign = yield* wire.send(withdraw({ origin: 'https://evil.example' }));
      const withoutKey = yield* wire.send(withdraw({ 'idempotency-key': null }));
      expect([missing.status, foreign.status, withoutKey.status]).toStrictEqual([401, 403, 428]);
      expect(wire.calls).toStrictEqual([]);
      const invalid = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === ACTION_PATH ? json(200, { entityIds: [] }) : undefined,
      ).pipe(Effect.flatMap((owner) => owner.send(withdraw())));
      expect(invalid.status).toBe(503);
      expect(decodeJson(invalid.text)).toMatchObject({ code: 'ACTION_COMMIT_UNCONFIRMED' });
    }),
);

const feedRun = {
  feed: 'google.xml',
  marketId: '50000000-0000-4000-8000-000000000001',
  run: {
    counts: { excluded: 2, offers: 18_450, problems: 1, products: 6210 },
    finishedAt: '2027-01-01T10:01:30.000Z',
    problems: [{ name: 'Šroub M8', productId: 'product-1', reason: 'NO_PUBLIC_PRICE' }],
    result: 'SUCCEEDED',
    startedAt: '2027-01-01T10:00:00.000Z',
  },
} as const;
const reportRun = (changes: Partial<Sent> = {}): Sent => ({
  body: feedRun,
  channel: 'B2C',
  headers: { 'idempotency-key': 'feed-run-1', origin: STOREFRONT_ORIGIN },
  method: 'POST',
  path: '/merchandise/feed-runs',
  ...changes,
});

it.live('ACT-11 records a feed run with Merchandise as the authenticated storefront', () =>
  Effect.gen(function* feedRunRecorded() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
      pathname === ACTION_PATH ? json(200, { entityIds: [], revision: 0 }) : undefined,
    );
    const named = yield* wire.send(reportRun({ body: { ...feedRun, storefrontAppId: 'another-storefront' } }));
    expect(named.status).toBe(400);
    expect(wire.calls).toStrictEqual([]);
    const answer = yield* wire.send(reportRun());
    expect(decodeJson(answer.text)).toStrictEqual({ recorded: true });
    expect(wire.calls.map(({ pathname }) => pathname)).toStrictEqual([ACTION_PATH]);
    expect(wire.calls[0]?.headers).toMatchObject({ 'idempotency-key': 'feed-run-1' });
    expect(wire.calls[0]?.body).toStrictEqual({
      command: { _tag: 'RecordFeedRun', ...feedRun, storefrontAppId: 'shop-a' },
      expectedRevision: 0,
    });
  }),
);

it.live('ID-03 ID-04 RD-08 refuses a feed run without a token, from a foreign origin or outside B2C', () =>
  Effect.gen(function* refusedFeedRun() {
    const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
    const { headers } = reportRun();
    const missing = yield* wire.send(reportRun({ headers: { ...headers, authorization: null } }));
    const foreign = yield* wire.send(reportRun({ headers: { ...headers, origin: 'https://evil.example' } }));
    const business = yield* wire.send(reportRun({ channel: 'B2B' }));
    expect([missing.status, foreign.status, business.status]).toStrictEqual([401, 403, 403]);
    expect(wire.calls).toStrictEqual([]);
  }),
);
