import { Array as EffectArray, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { MerchandiseCommandSchema, MerchandiseLifecycleConflict } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { notificationPayment } from '../../src/services/comgate-attempts.ts';
import { StoredOrderSchema } from '../../shared/apis/records.ts';
import { evolveMerchandiseState, TEST_TAX } from '../support/state-evolution.ts';

const clientRequestId = 'delayed-payment-0001';
const decode = Schema.decodeUnknownSync(MerchandiseCommandSchema);
const apply = (state: MerchandiseState, command: typeof MerchandiseCommandSchema.Encoded, resourceId: string) =>
  evolveMerchandiseState(state, decode(command), {
    actor: {
      principalId: '20000000-0000-4000-8000-000000000002',
      tenantId: '20000000-0000-4000-8000-000000000001',
    },
    akrosStorefront: true,
    now: DateTime.makeUnsafe('2026-10-19T10:00:00Z'),
    resourceId,
    storefrontBrand: 'AKROS',
    tax: TEST_TAX,
  });

const placed = Effect.gen(function* placeCardOrder() {
  const created = yield* apply(
    { movements: [], orders: [], products: [] },
    {
      _tag: 'CreateProduct',
      active: true,
      category: 'Test',
      lowStockThreshold: 0,
      name: 'Test',
      priceMinor: 100_000,
      sku: 'TEST',
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
    },
    'product',
  );
  const result = yield* apply(
    created.state,
    {
      _tag: 'PlaceStorefrontOrder',
      clientRequestId,
      contact: { email: 'test@example.invalid', name: 'Test' },
      deliveryAddress: { city: 'Brno', postalCode: '602 00', street: 'Test 1' },
      lines: [{ expectedUnitPriceMinor: 100_000, productId: 'product', quantity: 1 }],
      partyId: 'test-party',
      paymentMethod: 'ONLINE_GATEWAY',
      shippingMethod: 'PPL',
    },
    'order',
  );
  expect(result.storefrontOrder?.outcome).toBe('PLACED');
  return result.state;
});

it.effect('a delayed Comgate success settles the frozen order after a retry, not the repriced catalog', () =>
  Effect.gen(function* delayedConfirmation() {
    const state = yield* placed;
    const order = EffectArray.getUnsafe(state.orders, 0);
    const record = (from: MerchandiseState, providerRef: string, outcome: 'FAILED' | 'PENDING' | 'PAID') =>
      apply(
        from,
        { _tag: 'RecordStorefrontPayment', orderId: order.id, outcome, provider: 'COMGATE', providerRef },
        `${providerRef}-${outcome}`,
      );
    const first = yield* record(state, 'CG-1', 'PENDING');
    const failed = yield* record(first.state, 'CG-1', 'FAILED');
    const repriced = yield* apply(failed.state, { _tag: 'ChangePrice', id: 'product', priceMinor: 108_000 }, 'reprice');
    expect(EffectArray.getUnsafe(repriced.state.products, 0).currentPriceMinor).toBe(108_000);
    const start = { _tag: 'StartStorefrontPayment', clientRequestId, orderId: order.id } as const;
    const retry = yield* apply(repriced.state, start, 'retry');
    expect(retry.storefrontOrder).toMatchObject({
      orderNumber: order.number,
      outcome: 'PAYMENT_STARTED',
      totalMinor: order.totalMinor,
    });
    const second = yield* record(retry.state, 'CG-2', 'PENDING');
    const stored = Schema.decodeUnknownSync(StoredOrderSchema)(
      Schema.encodeSync(StoredOrderSchema)(EffectArray.getUnsafe(second.state.orders, 0)),
    );
    expect(notificationPayment(stored, 'CG-1')).toMatchObject({ providerRef: 'CG-1', status: 'FAILED' });
    expect(notificationPayment(stored, 'CG-2')).toMatchObject({ providerRef: 'CG-2', status: 'PENDING' });
    expect(notificationPayment(stored, 'CG-missing')).toBeNull();
    expect(stored.comgateAttempts).toEqual([
      { currency: 'CZK', providerRef: 'CG-1', status: 'FAILED', totalMinor: order.totalMinor },
      { currency: 'CZK', providerRef: 'CG-2', status: 'PENDING', totalMinor: order.totalMinor },
    ]);
    for (const [providerRef, outcome] of [
      ['CG-1', 'PENDING'],
      ['CG-1', 'FAILED'],
      ['CG-3', 'PAID'],
      ['CG-3', 'PENDING'],
    ] as const) {
      const rejected = yield* record(second.state, providerRef, outcome).pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(rejected)).toBe(true);
    }
    const changed = { ...second.state, orders: [{ ...stored, totalMinor: stored.totalMinor + 1 }] };
    expect(notificationPayment(EffectArray.getUnsafe(changed.orders, 0), 'CG-1')).toBeNull();
    const mismatch = yield* record(changed, 'CG-1', 'PAID').pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(mismatch)).toBe(true);
    const settled = yield* record(second.state, 'CG-1', 'PAID');
    expect(settled.state.orders).toHaveLength(1);
    expect(settled.state.orders[0]).toMatchObject({
      id: order.id,
      lines: order.lines,
      number: order.number,
      payment: { providerRef: 'CG-1', status: 'PAID' },
      shipping: order.shipping,
      totalMinor: order.totalMinor,
      totalVatMinor: order.totalVatMinor,
    });
    const lateFailure = yield* record(settled.state, 'CG-2', 'FAILED').pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(lateFailure)).toBe(true);
    const closed = yield* apply(settled.state, start, 'closed');
    expect(closed.storefrontOrder?.issues).toMatchObject([{ code: 'ORDER_ALREADY_PAID' }]);
  }),
);

it.effect('a verified payment after cancellation is recorded for accounting once, never as a sale', () =>
  Effect.gen(function* refundAfterCancellation() {
    const state = yield* placed;
    const order = EffectArray.getUnsafe(state.orders, 0);
    const command = {
      _tag: 'RecordStorefrontPayment',
      orderId: order.id,
      outcome: 'PAID',
      provider: 'COMGATE',
      providerRef: 'CG-LATE',
    } as const;
    const pending = yield* apply(state, { ...command, outcome: 'PENDING' }, 'reserve');
    const cancelled = yield* apply(
      pending.state,
      { _tag: 'ChangeOrderStatus', id: order.id, status: 'CANCELLED' },
      'cancel',
    );
    const original = EffectArray.getUnsafe(cancelled.state.orders, 0);
    const late = yield* apply(cancelled.state, command, 'paid-after-cancel');
    expect(late.storefrontOrder).toEqual({
      issues: [],
      lines: [],
      orderId: order.id,
      outcome: 'PAYMENT_RECORDED',
      status: 'CANCELLED',
    });
    const stored = Schema.decodeUnknownSync(StoredOrderSchema)(
      Schema.encodeSync(StoredOrderSchema)(EffectArray.getUnsafe(late.state.orders, 0)),
    );
    expect(stored.status).toBe('CANCELLED');
    expect(stored.payment).toEqual(original.payment);
    expect(stored.history).toEqual(original.history);
    expect(stored.totalMinor).toBe(order.totalMinor);
    expect(late.state.movements).toEqual(cancelled.state.movements);
    expect(stored.comgateAttempts).toEqual([
      {
        currency: 'CZK',
        paidAfterCancellationAt: DateTime.makeUnsafe('2026-10-19T10:00:00Z'),
        providerRef: 'CG-LATE',
        status: 'PAID',
        totalMinor: order.totalMinor,
      },
    ]);
    expect(notificationPayment(stored, 'CG-LATE')).toMatchObject({ providerRef: 'CG-LATE', status: 'PAID' });
    expect(notificationPayment(stored, 'other')).toBeNull();
    const replay = yield* apply(late.state, command, 'replay');
    expect(replay.state).toBe(late.state);
    expect(replay.storefrontOrder).toEqual(late.storefrontOrder);
    const cleanup = yield* apply(
      late.state,
      { _tag: 'RemoveDemoOrder', id: order.id, reason: 'Clean up demonstration' },
      'cleanup',
    ).pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(cleanup)).toBe(true);
    const foreign = yield* apply(cancelled.state, { ...command, providerRef: 'other' }, 'foreign').pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(foreign)).toBe(true);
    const notRegistered = yield* apply(
      state,
      { _tag: 'ChangeOrderStatus', id: order.id, status: 'CANCELLED' },
      'no-attempt',
    );
    const refused = yield* apply(notRegistered.state, command, 'not-registered');
    expect(refused.state).toBe(notRegistered.state);
    expect(refused.storefrontOrder?.issues).toMatchObject([{ code: 'ORDER_NOT_PAYABLE' }]);
  }),
);
