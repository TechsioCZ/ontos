import { DemoOrderExportOrderSchema } from '@app/merchandise/apis/demo-order-export';
import { MerchandiseCommandSchema, MerchandiseOrderErpConflict } from '@app/merchandise/contracts/apply-command';
import {
  MerchandiseOrderErpConflictProblemSchema,
  RecordOrderErpImportPayloadSchema,
} from '@app/merchandise/contracts/record-order-erp-import';
import type { MerchandiseState, StoredOrder } from '@app/merchandise/contracts/records';
import { evolveMerchandiseState, TEST_TAX } from '@app/merchandise/testing/state-evolution';
import { DateTime, Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import {
  mapSymmyDemoOrder,
  SymmyDemoOrderErpImportErrors,
  symmyDemoOrderErpImportCommand,
  SymmyDemoOrderErpImportRequestSchema,
  SymmyDemoOrderResponseSchema,
} from '../../api/symmy/demo-orders-contract.ts';

const input = {
  actor: { principalId: '20000000-0000-4000-8000-000000000002', tenantId: '20000000-0000-4000-8000-000000000001' },
  akrosStorefront: true,
  now: DateTime.makeUnsafe('2026-12-29T06:00:00Z'),
  storefrontBrand: 'AKROS',
  tax: TEST_TAX,
} as const;
const apply = (state: MerchandiseState, command: typeof MerchandiseCommandSchema.Encoded, resourceId: string) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), { ...input, resourceId });

const clientRequestId = 'synthetic-order-export';
const note = 'Šrouby Ø 10 mm\nPřibalit podložky.';
/** The first client: ABRA class 3 at 1.05 CZK net less 45 %, for 100 pieces. */
const companyLine = {
  customerGroupPrice: { catalogVariantId: 'small', netMinor: 105, priceGroupId: 'class-3' },
  dealerDiscountBps: 4500,
  expectedUnitPriceMinor: 58,
  quantity: 100,
};
const place = (options: {
  /** The company that buys `companyLine` instead of the retail lines. */
  partyId?: string;
  paymentMethod: 'BANK_TRANSFER_ADVANCE' | 'CASH_ON_DELIVERY' | 'ONLINE_GATEWAY';
  shipTogether?: boolean;
}) =>
  Effect.gen(function* placeOrder() {
    const catalog = yield* apply(
      { movements: [], orders: [], products: [] },
      {
        _tag: 'UpsertSourceProduct',
        catalogProductId: 'fasteners',
        erpCode: 'TEST-FASTENERS',
        lifecycle: 'ACTIVE',
        name: 'Test fasteners',
        sourceRecordId: 'product:erpId:TEST-FASTENERS',
        variants: [
          {
            catalogVariantId: 'small',
            discountsExcluded: false,
            orderMultiple: 10,
            priceNetMinor: 308,
            sku: 'TEST-S',
            stockOnHand: 4,
            unit: 'ks',
          },
          { catalogVariantId: 'large', priceNetMinor: 2000, sku: 'TEST-L', stockOnHand: 0, unit: 'ks' },
        ],
      },
      'catalog',
    );
    const [product] = catalog.state.products;
    assert.isDefined(product);
    const [small, large] = product.variants ?? [];
    assert.isDefined(small);
    assert.isDefined(large);
    assert.isDefined(small.id);
    assert.isDefined(large.id);
    const article = { productId: product.id, variantId: small.id };
    const retailLines = [
      {
        dealerDiscountBps: 1000,
        expectedUnitPriceMinor: 277,
        quantity: 10,
        ...article,
      },
      { expectedUnitPriceMinor: 2000, productId: product.id, quantity: 3, variantId: large.id },
    ];
    const placed = yield* apply(
      catalog.state,
      {
        _tag: 'PlaceStorefrontOrder',
        clientRequestId,
        contact: { email: 'checkout@example.invalid', name: 'Test' },
        customerAccountId: 'test-account',
        deliveryAddress: { city: 'Test', postalCode: '11000', street: 'Test 1' },
        lines: options.partyId === undefined ? retailLines : [{ ...companyLine, ...article }],
        note,
        shippingMethod: 'PPL',
        ...options,
      },
      'order',
    );
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    const [order] = placed.state.orders;
    assert.isDefined(order);
    return { order, state: placed.state };
  });

const exportOrder = (order: StoredOrder) => {
  const projection = Schema.decodeUnknownSync(Schema.toType(DemoOrderExportOrderSchema))(order);
  return Schema.encodeSync(SymmyDemoOrderResponseSchema)({ order: mapSymmyDemoOrder(projection) }).order;
};

it.effect('Symmy import reports conflict until the same AKROS order is paid on a Comgate retry', () =>
  Effect.gen(function* paymentGate() {
    const { order, state } = yield* place({ paymentMethod: 'ONLINE_GATEWAY' });
    const orderId = order.id;
    const request = yield* Schema.decodeUnknownEffect(SymmyDemoOrderErpImportRequestSchema)({
      documentNumber: 'TEST-17/2026',
      outcome: 'imported',
    });
    const { command } = yield* Schema.decodeUnknownEffect(RecordOrderErpImportPayloadSchema)(
      symmyDemoOrderErpImportCommand(orderId, request),
    );
    const report = (from: MerchandiseState) =>
      evolveMerchandiseState(from, command, { ...input, resourceId: 'report' });
    const record = (from: MerchandiseState, providerRef: string, outcome: 'PENDING' | 'FAILED' | 'PAID') =>
      apply(
        from,
        { _tag: 'RecordStorefrontPayment', orderId, outcome, provider: 'COMGATE', providerRef },
        `${providerRef}-${outcome}`,
      );
    const pending = yield* record(state, 'CG-first', 'PENDING');
    const failed = yield* record(pending.state, 'CG-first', 'FAILED');
    const guest = yield* apply(failed.state, { _tag: 'StartStorefrontPayment', clientRequestId, orderId }, 'guest');
    expect(guest.storefrontOrder?.issues).toMatchObject([{ code: 'NOT_FOUND' }]);
    const retry = yield* apply(
      failed.state,
      { _tag: 'StartStorefrontPayment', customerAccountId: 'test-account', orderId },
      'retry',
    );
    expect(retry.storefrontOrder?.outcome).toBe('PAYMENT_STARTED');
    const next = yield* record(retry.state, 'CG-second', 'PENDING');

    // The owner enforces the gate; Symmy declares the owner's specific conflict as 409, not a read error.
    expect(SymmyDemoOrderErpImportErrors).toContain(MerchandiseOrderErpConflictProblemSchema);
    expect(Schema.resolveAnnotationsKey(MerchandiseOrderErpConflictProblemSchema)?.httpApiStatus).toBe(409);
    for (const unpaid of [state, pending.state, failed.state, next.state]) {
      const failure = yield* report(unpaid).pipe(Effect.flip);
      assert.instanceOf(failure, MerchandiseOrderErpConflict);
      expect(failure.code).toBe('order_erp_payment_unconfirmed');
      expect(Schema.is(MerchandiseOrderErpConflictProblemSchema.fields.code)(failure.code)).toBe(true);
      expect(unpaid.orders[0]?.erpImport).toBeUndefined();
    }

    const paid = yield* record(next.state, 'CG-second', 'PAID');
    const [confirmed] = paid.state.orders;
    assert.isDefined(confirmed);
    const exported = exportOrder(confirmed);
    expect(exported).toMatchObject({
      currencyCode: 'CZK',
      id: orderId,
      note,
      number: order.number,
      payment: {
        method: 'ONLINE_GATEWAY',
        priceMinor: 0,
        provider: 'COMGATE',
        providerRef: 'CG-second',
        status: 'PAID',
      },
      shipping: { method: 'PPL', netMinor: 10_744, priceMinor: 13_000, vatMinor: 2256 },
      shipTogether: true,
      totalMinor: 23_614,
      totalNetMinor: 19_516,
      totalVatMinor: 4098,
    });
    // The 10% discount rounds over all ten pieces, not ten times the displayed 277.
    expect(exported.lines).toMatchObject([
      {
        dealerDiscount: { baseNetMinor: 308, bps: 1000 },
        quantity: 10,
        sku: 'TEST-S',
        totalNetMinor: 2772,
        unit: 'ks',
        unitPriceMinor: 277,
        vatRate: 21,
      },
      { quantity: 3, sku: 'TEST-L', totalNetMinor: 6000, unit: 'ks', unitPriceMinor: 2000, vatRate: 21 },
    ]);
    const imported = yield* report(paid.state);
    expect(imported.state.orders).toMatchObject([
      { erpImport: { _tag: 'Imported', documentNumber: 'TEST-17/2026' }, id: exported.id },
    ]);
  }),
);

it.effect("a company's order reaches Symmy as the company's, with its discount and ABRA's own line total", () =>
  Effect.gen(function* companyOrder() {
    const { order } = yield* place({ partyId: 'company-party', paymentMethod: 'BANK_TRANSFER_ADVANCE' });
    const exported = exportOrder(order);
    expect(exported.customerId).toBe('company-party');
    // 100 x 1.05 x 0.55 rounded once: 57.75 CZK, not 100 times the displayed 0.58.
    expect(exported.lines).toMatchObject([
      { dealerDiscount: { baseNetMinor: 105, bps: 4500 }, quantity: 100, totalNetMinor: 5775, unitPriceMinor: 58 },
    ]);
  }),
);

it.effect('AKROS split delivery keeps the same PPL tariff and adds the COD fee once in Symmy', () =>
  Effect.gen(function* splitDelivery() {
    const { order } = yield* place({ paymentMethod: 'CASH_ON_DELIVERY', shipTogether: false });
    const exported = exportOrder(order);
    expect(order.lines[0]).toMatchObject({ availabilityAtOrder: { backordered: 6, inStock: 4 } });
    expect(exported.lines[0]).not.toHaveProperty('availabilityAtOrder');
    expect(exported).toMatchObject({
      note,
      payment: { method: 'CASH_ON_DELIVERY', priceMinor: 4000, status: 'UNPAID' },
      shipping: { method: 'PPL', priceMinor: 13_000 },
      shipTogether: false,
      totalMinor: 27_614,
      totalVatMinor: 4098,
    });
  }),
);

const exportedShipping = (state: MerchandiseState) => {
  const [order] = state.orders;
  assert.isDefined(order);
  return exportOrder(order).shipping;
};

it.effect('an order staff switch from a carrier to personal pickup reaches Symmy with its branch, never without', () =>
  Effect.gen(function* staffPickup() {
    const { order, state } = yield* place({ paymentMethod: 'BANK_TRANSFER_ADVANCE' });
    const edit = (from: MerchandiseState, shipping: { method: 'DPD' | 'OSOBNI_ODBER'; pickupBranch?: '006' | '011' }) =>
      apply(from, { _tag: 'EditOrder', id: order.id, shipping: { ...shipping, priceMinor: 0 } }, 'pickup');
    const refused = yield* edit(state, { method: 'OSOBNI_ODBER' }).pipe(Effect.flip);
    expect(refused).toMatchObject({ reason: 'Pro osobní odběr zvolte jednu z nabízených poboček.' });
    const branchOnCarrier = yield* edit(state, { method: 'DPD', pickupBranch: '006' }).pipe(Effect.flip);
    expect(branchOnCarrier).toMatchObject({ reason: 'Pro osobní odběr zvolte jednu z nabízených poboček.' });

    const udlice = yield* edit(state, { method: 'OSOBNI_ODBER', pickupBranch: '006' });
    expect(exportedShipping(udlice.state)).toMatchObject({
      label: 'Osobní odběr – Údlice',
      method: 'OSOBNI_ODBER',
      pickupBranch: '006',
    });
    const ostrava = yield* edit(udlice.state, { method: 'OSOBNI_ODBER', pickupBranch: '011' });
    expect(exportedShipping(ostrava.state)).toMatchObject({
      label: 'Osobní odběr – Ostrava – Vítkovice',
      pickupBranch: '011',
    });
    const carrier = yield* edit(ostrava.state, { method: 'DPD' });
    expect(exportedShipping(carrier.state)).not.toHaveProperty('pickupBranch');
  }),
);

/** An order as staff could leave it before the branch was required: personal pickup, no branch. */
const branchlessPickup = (state: MerchandiseState, fields: Partial<StoredOrder> = {}) => {
  const [order] = state.orders;
  assert.isDefined(order);
  assert.isDefined(order.shipping);
  const stored: StoredOrder = {
    ...order,
    shipping: { ...order.shipping, label: 'Osobní odběr – AKROS', method: 'OSOBNI_ODBER' },
    ...fields,
  };
  return { state: { ...state, orders: [stored] }, stored };
};
const editShipping = (
  { state, stored }: ReturnType<typeof branchlessPickup>,
  shipping: { method: 'DPD' | 'OSOBNI_ODBER'; pickupBranch?: '006'; priceMinor: number },
) => apply(state, { _tag: 'EditOrder', id: stored.id, shipping }, 'branch');
/** The stored order with only its branch (and the label naming it) filled in. */
const withUdlice = ({ stored }: ReturnType<typeof branchlessPickup>) => ({
  lines: stored.lines,
  payment: stored.payment,
  pricesIncludeVat: stored.pricesIncludeVat,
  shipping: { ...stored.shipping, label: 'Osobní odběr – Údlice', pickupBranch: '006' },
  totalMinor: stored.totalMinor,
  totalVatMinor: stored.totalVatMinor,
});

it.effect('a paid pickup order without a branch takes one with its amounts unchanged, and no other shipping edit', () =>
  Effect.gen(function* paidPickup() {
    const { order, state } = yield* place({ paymentMethod: 'ONLINE_GATEWAY' });
    const payment = {
      _tag: 'RecordStorefrontPayment',
      orderId: order.id,
      provider: 'COMGATE',
      providerRef: 'CG-pickup',
    } as const;
    const pending = yield* apply(state, { ...payment, outcome: 'PENDING' }, 'pending');
    const paid = yield* apply(pending.state, { ...payment, outcome: 'PAID' }, 'paid');
    const pickup = branchlessPickup(paid.state);
    expect(pickup.stored.payment?.status).toBe('PAID');
    const edited = yield* editShipping(pickup, { method: 'OSOBNI_ODBER', pickupBranch: '006', priceMinor: 13_000 });
    expect(edited.state.orders[0]).toMatchObject(withUdlice(pickup));
    expect(exportedShipping(edited.state)).toMatchObject({ pickupBranch: '006', priceMinor: 13_000 });

    for (const shipping of [
      { method: 'DPD', priceMinor: 13_000 },
      { method: 'OSOBNI_ODBER', pickupBranch: '006', priceMinor: 0 },
    ] as const) {
      const refused = yield* editShipping(pickup, shipping).pipe(Effect.flip);
      expect(refused).toMatchObject({ reason: 'Položky a dopravu po zahájení platby nelze měnit.' });
    }
  }),
);

it.effect('a gross-first pickup order without a branch takes one and keeps its stored totals', () =>
  Effect.gen(function* grossFirstPickup() {
    const { state } = yield* place({ paymentMethod: 'BANK_TRANSFER_ADVANCE' });
    // Totals the net-first rule would not compute: a recomputation would show.
    const pickup = branchlessPickup(state, { pricesIncludeVat: true, totalMinor: 23_600, totalVatMinor: 4096 });
    const edited = yield* editShipping(pickup, { method: 'OSOBNI_ODBER', pickupBranch: '006', priceMinor: 13_000 });
    expect(edited.state.orders[0]).toMatchObject(withUdlice(pickup));
    const refused = yield* editShipping(pickup, {
      method: 'OSOBNI_ODBER',
      pickupBranch: '006',
      priceMinor: 0,
    }).pipe(Effect.flip);
    expect(refused).toMatchObject({ reason: expect.stringContaining('podle dřívějšího pravidla') });
  }),
);
