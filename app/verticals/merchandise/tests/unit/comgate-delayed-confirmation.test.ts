import { Array as EffectArray, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { MerchandiseCommandSchema, MerchandiseLifecycleConflict } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { notificationPayment, staffOrderOf } from '../../src/services/comgate-attempts.ts';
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

const place = (quantity: number, shippingMethod: 'PPL' | 'DPD' = 'PPL') =>
  Effect.gen(function* placeCardOrder() {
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
        lines: [{ expectedUnitPriceMinor: 100_000, productId: 'product', quantity }],
        partyId: 'test-party',
        paymentMethod: 'ONLINE_GATEWAY',
        shippingMethod,
      },
      'order',
    );
    expect(result.storefrontOrder?.outcome).toBe('PLACED');
    return result.state;
  });

const placed = place(1);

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
    const stored = yield* Schema.decodeUnknownEffect(StoredOrderSchema)(
      yield* Schema.encodeEffect(StoredOrderSchema)(EffectArray.getUnsafe(second.state.orders, 0)),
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
    const stored = yield* Schema.decodeUnknownEffect(StoredOrderSchema)(
      yield* Schema.encodeEffect(StoredOrderSchema)(EffectArray.getUnsafe(late.state.orders, 0)),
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

const gateway = {
  _tag: 'RecordStorefrontPayment',
  orderId: 'order',
  provider: 'COMGATE',
  providerRef: 'CG-original',
} as const;
const cod = {
  _tag: 'ChangeStorefrontPayment',
  clientRequestId,
  orderId: 'order',
} as const;
const failCard = Effect.fn('test.failCard')(function* failCard(state: MerchandiseState) {
  const pending = yield* apply(state, { ...gateway, outcome: 'PENDING' }, 'pending');
  const failed = yield* apply(pending.state, { ...gateway, outcome: 'FAILED' }, 'failed');
  return { failed: failed.state, pending: pending.state };
});
const switchToCod = Effect.fn('test.switchToCod')(function* switchToCod(state: MerchandiseState, fee: number) {
  const order = EffectArray.getUnsafe(state.orders, 0);
  const { failed } = yield* failCard(state);
  const quote = yield* apply(failed, cod, 'quote');
  const total = order.totalMinor + fee;
  expect(quote.storefrontOrder?.outcome).toBe('VALID');
  expect(quote.storefrontOrder?.paymentAlternatives).toEqual([
    { expectedPaymentPriceMinor: 0, expectedTotalMinor: order.totalMinor, paymentMethod: 'BANK_TRANSFER_ADVANCE' },
    { expectedPaymentPriceMinor: fee, expectedTotalMinor: total, paymentMethod: 'CASH_ON_DELIVERY' },
  ]);
  expect(quote.storefrontOrder?.orderId).toBeUndefined();
  expect(quote.entityIds).toEqual([]);
  expect(quote.state).toBe(failed);
  const confirmation = {
    expectedPaymentPriceMinor: fee,
    expectedTotalMinor: total,
    paymentMethod: 'CASH_ON_DELIVERY',
  } as const;
  const changed = yield* apply(quote.state, { ...cod, confirmation }, 'change');
  expect(changed.storefrontOrder).toMatchObject({
    orderId: order.id,
    orderNumber: order.number,
    outcome: 'PAYMENT_RECORDED',
    payment: { method: 'CASH_ON_DELIVERY', status: 'UNPAID' },
    paymentMinor: fee,
    totalMinor: total,
  });
  expect(changed.state.orders[0]?.payment).not.toHaveProperty('providerRef');
  expect(changed.state.movements).toBe(failed.movements);
  return changed.state;
});

it.effect('PLT-05 changes only the proven open order after a registered failure and fresh fee confirmation', () =>
  Effect.gen(function* paymentChange() {
    const state = yield* placed;
    const { failed, pending } = yield* failCard(state);
    const order = EffectArray.getUnsafe(failed.orders, 0);
    const confirmation = {
      expectedPaymentPriceMinor: 4000,
      expectedTotalMinor: order.totalMinor + 4000,
      paymentMethod: 'CASH_ON_DELIVERY',
    } as const;
    const confirm = { ...cod, confirmation };
    const paid = yield* apply(failed, { ...gateway, outcome: 'PAID' }, 'race-paid');
    const retry = yield* apply(failed, { ...gateway, outcome: 'PENDING', providerRef: 'CG-retry' }, 'race-retry');
    const cancelled = yield* apply(failed, { _tag: 'ChangeOrderStatus', id: order.id, status: 'CANCELLED' }, 'cancel');
    for (const from of [state, pending, paid.state, retry.state, cancelled.state]) {
      const denied = yield* apply(from, confirm, 'closed');
      expect(denied.storefrontOrder?.outcome).toBe('REJECTED');
      expect(denied.state).toBe(from);
    }
    for (const extra of [
      { clientRequestId: 'another-submission' },
      { customerAccountId: 'foreign' },
      { marketId: '60000000-0000-4000-8000-000000000001' },
      { confirmation: { ...confirmation, expectedPaymentPriceMinor: 0 } },
      { confirmation: { ...confirmation, expectedTotalMinor: order.totalMinor } },
      { confirmation: { ...confirmation, paymentMethod: 'CASH_AT_STORE' } },
    ] as const) {
      const denied = yield* apply(failed, { ...confirm, ...extra }, 'not-allowed');
      expect(denied.storefrontOrder?.outcome).toBe('REJECTED');
      expect(denied.state).toBe(failed);
    }
    const account = yield* Schema.decodeUnknownEffect(StoredOrderSchema)({
      ...(yield* Schema.encodeEffect(StoredOrderSchema)(order)),
      customerAccountId: 'customer-1',
    });
    const owned = { ...failed, orders: [account] };
    expect((yield* apply(owned, confirm, 'no-guest')).storefrontOrder?.issues[0]?.code).toBe('NOT_FOUND');
    const transfer = yield* apply(
      owned,
      {
        _tag: 'ChangeStorefrontPayment',
        confirmation: {
          expectedPaymentPriceMinor: 0,
          expectedTotalMinor: order.totalMinor,
          paymentMethod: 'BANK_TRANSFER_ADVANCE',
        },
        customerAccountId: 'customer-1',
        orderId: order.id,
      },
      'transfer',
    );
    expect(transfer.storefrontOrder?.payment).toMatchObject({ method: 'BANK_TRANSFER_ADVANCE', status: 'UNPAID' });
    expect(transfer.state.orders[0]?.shipping).toEqual(order.shipping);
  }),
);

it.effect('PLT-13/15 restores the exact card amount once, preserves the carrier and never invents a waived fee', () =>
  Effect.gen(function* delayedAfterSwitch() {
    for (const [quantity, carrier, fee] of [
      [1, 'PPL', 4000],
      [1, 'DPD', 5000],
      [4, 'PPL', 0],
    ] as const) {
      const state = yield* place(quantity, carrier);
      const order = EffectArray.getUnsafe(state.orders, 0);
      if (fee === 0) {
        expect(order.shipping?.priceMinor).toBe(0);
      }
      const changed = yield* switchToCod(state, fee);
      const switched = EffectArray.getUnsafe(changed.orders, 0);
      expect(notificationPayment(switched, gateway.providerRef)).toMatchObject({
        provider: 'COMGATE',
        status: 'FAILED',
        totalMinor: order.totalMinor,
      });
      expect(notificationPayment(switched)).toBeNull();
      expect(notificationPayment(switched, 'other')).toBeNull();
      const mismatch = { ...switched, totalMinor: switched.totalMinor + 1 };
      expect(notificationPayment(mismatch, gateway.providerRef)).toBeNull();
      const command = { ...gateway, outcome: 'PAID' } as const;
      for (const bad of [
        { ...command, providerRef: 'unknown' },
        { ...gateway, outcome: 'PENDING' },
      ] as const) {
        expect(Schema.is(MerchandiseLifecycleConflict)(yield* apply(changed, bad, 'reject').pipe(Effect.flip))).toBe(
          true,
        );
      }
      const late = yield* apply(changed, command, 'late');
      expect(late.state.orders[0]).toMatchObject({
        id: order.id,
        lines: order.lines,
        number: order.number,
        payment: { method: 'ONLINE_GATEWAY', priceMinor: 0, providerRef: gateway.providerRef, status: 'PAID' },
        shipping: order.shipping,
        totalMinor: order.totalMinor,
        totalVatMinor: order.totalVatMinor,
      });
      const duplicate = yield* apply(late.state, command, 'replay');
      expect(duplicate.storefrontOrder).toEqual(late.storefrontOrder);
      expect(duplicate.state).toBe(late.state);
      expect(duplicate.state.movements).toBe(changed.movements);
      const edit = yield* apply(
        late.state,
        { _tag: 'EditOrder', id: order.id, shipping: { method: 'DPD', priceMinor: 15_000 } },
        'cannot-edit',
      ).pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(edit)).toBe(true);
    }
  }),
);

it.effect('PLT-11/14 retains collected COD and only the original card receipt for accounting after the cutoff', () =>
  Effect.gen(function* accountingOnly() {
    const state = yield* placed;
    const original = EffectArray.getUnsafe(state.orders, 0);
    const switched = yield* switchToCod(state, 4000);
    const order = EffectArray.getUnsafe(switched.orders, 0);
    const receipt = { currency: 'CZK', providerRef: gateway.providerRef, totalMinor: original.totalMinor };
    for (const held of [
      { ...order, status: 'CANCELLED' },
      { ...order, status: 'SHIPPED' },
      { ...order, status: 'DELIVERED' },
      { ...order, erpImport: { _tag: 'Imported', documentNumber: 'test', reportedAt: order.updatedAt } },
    ] as const) {
      const command = { ...gateway, outcome: 'PAID' } as const;
      const late = yield* apply({ ...switched, orders: [held] }, command, 'after-handoff');
      expect(late.storefrontOrder).toEqual({
        issues: [],
        lines: [],
        orderId: order.id,
        outcome: 'PAYMENT_RECORDED',
        status: held.status,
      });
      const actual = EffectArray.getUnsafe(late.state.orders, 0);
      const stored = yield* Schema.decodeUnknownEffect(StoredOrderSchema)(
        yield* Schema.encodeEffect(StoredOrderSchema)(actual),
      );
      expect(stored).toMatchObject({
        history: held.history,
        payment: order.payment,
        shipping: order.shipping,
        status: held.status,
        totalMinor: order.totalMinor,
      });
      const staff = staffOrderOf(stored);
      expect(staff).not.toHaveProperty('comgateAttempts');
      expect(held.status === 'CANCELLED' ? staff.paymentsAfterCancellation : staff.paymentsForReview).toMatchObject([
        receipt,
      ]);
      expect(notificationPayment(stored, gateway.providerRef)).toMatchObject({
        status: 'PAID',
        totalMinor: original.totalMinor,
      });
      const replay = yield* apply(late.state, command, 'repeat');
      expect(replay.state).toBe(late.state);
      expect(replay.storefrontOrder).toEqual(late.storefrontOrder);
    }
  }),
);
