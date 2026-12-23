import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { json, makeWire } from './storefront-wire-edge.ts';
import type { OwnerRequest } from './storefront-wire-edge.ts';

const ownerPath = '/commerce-order-api/reads/buyer-invoices';
const invoice = {
  amount: '-120.00',
  currencyCode: 'CZK',
  invoiceNumber: 'DOB-1',
  issuedAt: '2026-11-30',
  orderNumber: '0000000042',
};
const owners = ({ pathname }: OwnerRequest) =>
  pathname.endsWith(ownerPath) ? json(200, { count: 1, invoices: [invoice], limit: 20, offset: 0 }) : undefined;

const ProviderSubjectIdSchema = Schema.String.pipe(Schema.brand('ProviderSubjectId'), Schema.decodeTo(Schema.String));
const decodeAsk = Schema.decodeUnknownSync(
  Schema.Struct({ audience: Schema.String, providerSubjectId: Schema.optionalKey(ProviderSubjectIdSchema) }),
);

/*
 * The edge half of the buyer's invoice list: which credential the owner is asked with and what a storefront can put
 * into that call. Which invoices a Principal owns is proven against Commerce Order's own database.
 */
describe('GET /storefront/v1/me/invoices', () => {
  it.live('asks Commerce Order once, as the proven customer, for the default page', () =>
    Effect.gen(function* listsInvoices() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      for (const channel of ['B2C', 'B2B'] as const) {
        const answer = yield* wire.send({ channel, method: 'GET', path: '/me/invoices' });
        expect(answer.status, answer.text).toBe(200);
        expect(JSON.parse(answer.text)).toStrictEqual({ count: 1, invoices: [invoice], limit: 20, offset: 0 });
      }
      expect(wire.calls.map(({ body, pathname }) => ({ body, pathname }))).toStrictEqual([
        { body: { limit: 20, offset: 0 }, pathname: ownerPath },
        { body: { limit: 20, offset: 0 }, pathname: ownerPath },
      ]);
      const asked = wire.delegations.map((delegation) => decodeAsk(delegation));
      // The owner credential is a customer one: it names the portal subject, which a workload credential never does.
      expect(asked.filter(({ audience }) => audience === 'commerce-order').map((ask) => ask.providerSubjectId)).toEqual(
        ['portal-subject-1', 'portal-subject-1'],
      );
    }).pipe(Effect.scoped),
  );

  it.live('forwards only the page, so a request cannot name another buyer', () =>
    Effect.gen(function* pageOnly() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const paged = yield* wire.send({ channel: 'B2C', method: 'GET', path: '/me/invoices?limit=5&offset=10' });
      expect(paged.status, paged.text).toBe(200);
      expect(wire.calls.map(({ body }) => body)).toStrictEqual([{ limit: 5, offset: 10 }]);
      for (const query of ['limit=0', 'limit=101', 'offset=-1', 'buyerPrincipalId=someone-else']) {
        const refused = yield* wire.send({ channel: 'B2C', method: 'GET', path: `/me/invoices?${query}` });
        expect(refused.status, query).toBe(400);
      }
      expect(wire.calls).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.live('refuses a guest as every customer route does, without asking the owner', () =>
    Effect.gen(function* refusesGuest() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const guest = yield* wire.send({
        channel: 'B2C',
        headers: { 'ontos-customer-session': null },
        method: 'GET',
        path: '/me/invoices',
      });
      expect(guest.status).toBe(401);
      expect(guest.text).toContain('CUSTOMER_SESSION_REQUIRED');
      expect(wire.calls).toStrictEqual([]);
    }).pipe(Effect.scoped),
  );
});
