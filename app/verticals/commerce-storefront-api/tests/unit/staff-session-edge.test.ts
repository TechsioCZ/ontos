import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

/*
 * What the edge owes the portal realm for a staff member acting as a customer: the proof of the shop, the operation by
 * the edge's own word, and the browser, before any owner is asked. A customer's or a visitor's request is unchanged.
 */

const ACTION_PATH = '/merchandise-api/merchandise/actions/place-storefront-order';
const ACCOUNT_PATH = '/commerce-customer-context-api/api/portal-auth/customer-account';
const STAFF = 'commerce-portal.session_token=staff-secret.signature';
const CUSTOMER = 'commerce-portal.session_token=secret.signature';
const account = { id: 'customer-account-1', partyId: 'party-1' };
const browser = { 'ontos-shopper-address': '203.0.113.7', 'ontos-shopper-agent': 'Chrome/140' };
const OPERATION = 'x-ontos-customer-operation';

const send = (path: string, body: NonNullable<Sent['body']>, cookie: string): Sent => ({
  body,
  channel: 'B2C',
  headers: {
    ...browser,
    'idempotency-key': 'staff-1',
    'ontos-customer-session': cookie,
    origin: STOREFRONT_ORIGIN,
    // The shopper's own word about the operation never counts.
    [OPERATION]: 'me.read',
    'x-correlation-id': 'chosen-by-the-caller',
  },
  method: 'POST',
  path,
});
const withdrawal = {
  customerEmail: 'jana@example.cz',
  customerName: 'Jana Nováková',
  orderNumber: 'OBJ-2026-0030',
  requestId: '77777777-7777-4777-8777-777777777777',
};
const owners: Owners = ({ pathname }) =>
  pathname === ACTION_PATH
    ? json(200, {
        entityIds: [],
        storefrontWithdrawal: {
          deadlineAt: '2027-01-12',
          deadlineReason: 'WITHIN_PERIOD',
          deadlineState: 'TIMELY',
          outcome: 'RECORDED',
          submittedAt: '2026-12-29T10:00:00.000Z',
          withdrawalId: '88888888-8888-4888-8888-888888888888',
        },
      })
    : undefined;
const refusal = () =>
  json(403, {
    _tag: 'CommercePortalAuthSessionForbiddenProblem',
    code: 'staff_session_refused',
    detail: 'refused',
    status: 403,
    title: 'refused',
    type: 'https://ontos.dev/problems/portal',
  });

describe('a staff member acting as a customer at the edge', () => {
  it.live('proves the shop, the route and the browser before a change any visitor may send', () =>
    Effect.gen(function* visitorChange() {
      const asked: Readonly<Record<string, string>>[] = [];
      const answered = { refuse: false };
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners, {
        session: (headers) => {
          asked.push(headers);
          return answered.refuse ? refusal() : null;
        },
      });
      expect((yield* wire.send(send('/withdrawals', withdrawal, STAFF))).status).toBe(200);
      expect(asked).toMatchObject([
        { ...browser, authorization: 'Bearer delegated', [OPERATION]: 'storefront-orders.withdraw' },
      ]);
      expect(wire.calls.map(({ pathname }) => pathname)).toEqual([ACTION_PATH]);
      // One correlation of the edge's own making joins the realm's record of the staff member with the owner's change.
      const correlation = asked[0]?.['x-correlation-id'];
      expect(correlation).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u);
      expect(wire.calls[0]?.headers?.['x-correlation-id']).toBe(correlation);

      answered.refuse = true;
      const refused = yield* wire.send(send('/withdrawals', withdrawal, STAFF));
      expect(refused.status).toBe(403);
      expect(decodeJson(refused.text)).toMatchObject({ code: 'ACTION_PERMISSION_DENIED' });
      expect(wire.calls).toHaveLength(1);

      // A visitor's change still neither verifies nor refuses a customer's own session.
      answered.refuse = false;
      expect((yield* wire.send(send('/withdrawals', withdrawal, CUSTOMER))).status).toBe(200);
      expect(asked).toHaveLength(2);
    }),
  );

  it.live('asks a payment by its name and passes the refusal on; an order in nobody’s name goes nowhere', () =>
    Effect.gen(function* payment() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) =>
        pathname === ACCOUNT_PATH ? refusal() : undefined,
      );
      const start = { _tag: 'StartStorefrontPayment', customerAccountId: account.id, orderId: 'order-1' };
      const change = { ...start, _tag: 'ChangeStorefrontPayment' };
      for (const [command, operation] of [
        [start, 'payment.start'],
        [change, 'order.change-payment'],
      ] as const) {
        const refused = yield* wire.send(send('/currency-aware/orders', { command, expectedRevision: 0 }, STAFF));
        expect([operation, refused.status, decodeJson(refused.text)]).toMatchObject([
          operation,
          403,
          { code: 'ACTION_PERMISSION_DENIED' },
        ]);
        expect(wire.calls.at(-1)).toMatchObject({
          headers: { ...browser, [OPERATION]: operation },
          pathname: ACCOUNT_PATH,
        });
      }
      const before = wire.calls.length;
      const nobody = {
        _tag: 'PlaceStorefrontOrder',
        clientRequestId: 'sf-order-12345678',
        lines: [{ expectedUnitPriceMinor: 12_100, productId: 'product-1', quantity: 2 }],
        shippingMethod: 'PPL',
      };
      const unnamed = yield* wire.send(send('/currency-aware/orders', { command: nobody, expectedRevision: 0 }, STAFF));
      expect(unnamed.status).toBe(401);
      expect(wire.calls).toHaveLength(before);
    }),
  );
});
