import { Effect, Schema } from 'effect';
import { Digest } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { AkrosOrderInputSchema } from '../../src/dispatcher/contract.ts';
import type { AkrosOrderInput } from '../../src/dispatcher/contract.ts';
import { deliveryIdempotencyKey, scheduleScopes } from '../../src/dispatcher/dispatch.ts';
import { planAkrosOrderEmails } from '../../src/dispatcher/plan.ts';

const createdAt = '2026-12-10T08:00:00.000Z';
const settledAt = '2026-12-10T08:04:00.000Z';
const updatedAt = '2026-12-10T08:05:00.000Z';
const scope = {
  legalEntityId: '71000000-0000-4000-8000-00000000000a',
  tenantId: '70000000-0000-4000-8000-00000000000a',
};
const options = {
  ...scope,
  enabledSince: '2026-12-01T00:00:00.000Z',
  language: 'cs',
  storefrontName: 'AKROS',
  storefrontUrl: 'https://store.example.invalid',
} as const;
const card = { method: 'ONLINE_GATEWAY', provider: 'COMGATE', providerRef: 'CG-1' } as const;
const order: AkrosOrderInput = {
  channel: 'STOREFRONT',
  contact: { email: 'buyer@example.invalid', name: 'Test' },
  createdAt,
  id: 'test-order',
  lines: [{ productName: 'Test M6', quantity: 1, sku: 'M6', unitPriceMinor: 10_000, vatRate: 21 }],
  number: 'TEST-001',
  payment: { ...card, status: 'PENDING' },
  pricesIncludeVat: true,
  shipping: { method: 'PPL', priceMinor: 13_000, vatRate: 21 },
  status: 'NEW',
  totalMinor: 23_000,
  totalVatMinor: 3992,
  updatedAt: createdAt,
};
const paid: AkrosOrderInput = {
  ...order,
  history: [{ at: settledAt, kind: 'PAYMENT' }],
  payment: { ...card, status: 'PAID' },
  updatedAt,
};
const plan = (snapshot: AkrosOrderInput) => planAkrosOrderEmails(snapshot, { ...options, paymentsSince: createdAt });

it('keeps acceptance independent of payment and never backfills an older order on late settlement', () => {
  for (const snapshot of [order, paid]) {
    for (const config of [options, { ...options, paymentsSince: null }, { ...options, paymentsSince: settledAt }]) {
      const emails = planAkrosOrderEmails(snapshot, config);
      expect(emails.map(({ event }) => event)).toEqual(['ORDER_CREATED']);
      expect(emails[0]?.text).not.toContain('Přijali jsme platbu');
    }
  }
  const waiting = plan(order);
  const settled = plan(paid);
  expect(settled[0]).toEqual(waiting[0]);
  expect(waiting.map(({ event }) => event)).toEqual(['ORDER_CREATED', 'PAYMENT_PENDING']);
  expect(settled.map(({ event, eventAt }) => [event, eventAt])).toEqual([
    ['ORDER_CREATED', createdAt],
    ['PAYMENT_CONFIRMED', settledAt],
  ]);
  for (const message of [...waiting, ...settled]) {
    for (const body of [message.text, message.html]) {
      for (const detail of [order.number, 'Test M6', 'PPL', '130,00 Kč', '230,00 Kč']) {
        expect(body).toContain(detail);
      }
    }
  }
});

it.layer(Digest.layerWebCrypto)((suite) => {
  suite.effect('deduplicates discovery and keeps one provider identity per event across attempts and replays', () =>
    Effect.gen(function* paymentReplay() {
      const retry = { ...order, payment: { ...card, providerRef: 'CG-2', status: 'PENDING' as const } };
      const replay = { ...paid, updatedAt: '2026-12-10T09:00:00.000Z' };
      const emails = [order, retry, paid, replay].flatMap(plan);
      const pending = emails.map(({ dedupeKey }) => ({ ...scope, deliveryId: dedupeKey }));
      const work = scheduleScopes([...pending, ...pending], 3);
      expect(work).toHaveLength(1);
      expect(work[0]?.subjects['akros-order']).toEqual([order.id]);
      expect([...(work[0]?.keys ?? [])]).toEqual([
        `akros-order:${order.id}:ORDER_CREATED`,
        `akros-order:${order.id}:PAYMENT_PENDING`,
        `akros-order:${order.id}:PAYMENT_CONFIRMED`,
      ]);
      const providerKeys = new Set<string>();
      for (const group of Map.groupBy(emails, (email) => email.event).values()) {
        const keys = yield* Effect.forEach(group, (email) => deliveryIdempotencyKey(email), { concurrency: 1 });
        expect(new Set(keys).size).toBe(1);
        for (const key of keys) {
          providerKeys.add(key);
        }
      }
      expect(providerKeys.size).toBe(3);
    }),
  );
});

it('leaves collection, handoff and documents to ERP without inferring settlement from fulfilment', () => {
  for (const method of ['PPL', 'OSOBNI_ODBER'] as const) {
    const fulfilled: AkrosOrderInput = {
      ...order,
      clientRequestId: 'test-order-request',
      erpState: {
        documents: [{ file: { filename: 'test.pdf' }, kind: 'INVOICE', number: 'TEST-INVOICE' }],
        observedAt: updatedAt,
      },
      history: [{ after: 'Předáno dopravci', at: settledAt, kind: 'STATUS' }],
      shipping: { method, priceMinor: 13_000, vatRate: 21 },
      status: 'DELIVERED',
      updatedAt,
    };
    expect(plan(fulfilled).map(({ event }) => event)).toEqual(['ORDER_CREATED']);
    expect(plan({ ...fulfilled, payment: { ...card, status: 'PAID' } }).map(({ event }) => event)).toEqual([
      'ORDER_CREATED',
      'PAYMENT_CONFIRMED',
    ]);
  }
});

it('drops stale processing notices after AKROS cancellation even with payment notices switched off', () => {
  const cancelled: AkrosOrderInput = {
    ...order,
    history: [
      { after: 'Zpracovává se', at: settledAt, kind: 'STATUS' },
      { after: 'Stornovaná', at: updatedAt, kind: 'STATUS' },
    ],
    status: 'CANCELLED',
    updatedAt,
  };
  for (const paymentsSince of [null, createdAt]) {
    const config = { ...options, paymentsSince };
    expect(planAkrosOrderEmails(cancelled, config).map(({ event }) => event)).toEqual(['ORDER_CREATED']);
    expect(
      planAkrosOrderEmails(cancelled, { ...config, storefrontName: 'ŠroubShop' }).map(({ event }) => event),
    ).toEqual(['ORDER_CREATED', 'CONFIRMED', 'CANCELLED']);
  }
});

it('waits for the final TOPTRANS price before an AKROS pending notice, without hiding settlement', () => {
  const shipping = { fromMinor: 24_000, method: 'TOPTRANS', priceMinor: 0, vatRate: 21 } as const;
  const advance = { method: 'BANK_TRANSFER_ADVANCE', status: 'UNPAID' } as const;
  for (const payment of [advance, { ...card, status: 'PENDING' }] as const) {
    const provisional = { ...order, payment, shipping, totalMinor: 10_000, totalVatMinor: 1736 };
    expect(plan(provisional).map(({ event }) => event)).toEqual(['ORDER_CREATED']);
    expect(plan({ ...provisional, status: 'CONFIRMED', updatedAt }).map(({ event }) => event)).toEqual([
      'ORDER_CREATED',
      'CONFIRMED',
    ]);
    const final = {
      ...provisional,
      shipping: { ...shipping, priceMinor: 36_000 },
      totalMinor: 46_000,
      totalVatMinor: 7983,
      updatedAt,
    };
    expect(plan(final).map(({ dedupeKey }) => dedupeKey)).toEqual([
      `akros-order:${order.id}:ORDER_CREATED`,
      `akros-order:${order.id}:PAYMENT_PENDING`,
    ]);
  }
  const settled = { ...paid, shipping, totalMinor: 10_000, totalVatMinor: 1736 };
  expect(plan(settled).map(({ event }) => event)).toEqual(['ORDER_CREATED', 'PAYMENT_CONFIRMED']);
});

it('keeps post-cancellation accounting and credit notes out of customer payment notices', () => {
  const decode = Schema.decodeUnknownSync(Schema.toEncoded(AkrosOrderInputSchema));
  const cancelled = decode({
    ...order,
    clientRequestId: 'test-order-request',
    comgateAttempts: [
      {
        currency: 'CZK',
        paidAfterCancellationAt: settledAt,
        providerRef: card.providerRef,
        status: 'PAID',
        totalMinor: order.totalMinor,
      },
    ],
    erpState: {
      documents: [{ file: { filename: 'test.pdf' }, kind: 'CREDIT_NOTE', number: 'TEST-CREDIT' }],
      observedAt: updatedAt,
    },
    history: [{ after: 'Stornovaná', at: '2026-12-10T08:02:00.000Z', kind: 'STATUS' }],
    status: 'CANCELLED',
    updatedAt,
  });
  for (const snapshot of [cancelled, { ...cancelled, payment: { ...card, status: 'PAID' as const } }]) {
    expect(plan(snapshot).map(({ event }) => event)).toEqual(['ORDER_CREATED']);
  }
});
