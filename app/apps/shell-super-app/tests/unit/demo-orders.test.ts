import { assert, it } from 'effect-rstest';
import { Effect, Predicate, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { OrderSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { orderAmountsOf } from '@app/shared-contracts/order-line-amounts';
import {
  DemoOrderExportOrderSchema,
  DemoOrderExportRequestSchema,
  DemoOrderExportResponseSchema,
  DemoOrderExportAuthenticationProblemSchema,
  DemoOrderExportForbiddenProblemSchema,
} from '@app/merchandise/apis/demo-order-export';
import { executeDemoOrderExportWithAuthorization } from '@app/merchandise/apis/demo-order-export/client';
import {
  SymmyDemoOrderResponseSchema,
  SymmyDemoOrderSchema,
  SymmyDemoOrdersQuerySchema,
  SymmyDemoOrdersResponseSchema,
  SymmyDemoOrdersUrlQuerySchema,
  decodeSymmyDemoOrderFilters,
  mapSymmyDemoOrder,
  symmyDemoOrdersResultMatches,
} from '../../api/symmy/demo-orders-contract.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const otherId = '33333333-3333-4333-8333-333333333333';
const stored = {
  billingAddress: { city: 'Praha', country: 'CZ', postalCode: '11000', street: 'Fakturační 1' },
  contact: { email: 'orders@example.test', name: 'Export customer' },
  createdAt: '2026-11-22T10:00:00.000Z',
  customerAccountId: 'persisted-customer-account',
  deliveryAddress: { city: 'Brno', country: 'CZ', postalCode: '60200', street: 'Doručovací 2' },
  deliveryRecipient: { firstName: 'Petr', lastName: 'Příjemce', phone: '+420111222333' },
  history: [{ actorLabel: 'Private staff identity', at: '2026-11-22T10:00:00.000Z', kind: 'CREATED' }],
  id: 'persisted-order-42',
  lines: [
    {
      productId: 'persisted-product-7',
      productName: 'Šroub',
      quantity: 2,
      sku: 'ABRA-SKU-7',
      unitPriceMinor: 10_000,
      vatRate: 21,
    },
  ],
  number: 'OBJ-2026-0042',
  partyId: 'persisted-party-9',
  shipping: { label: 'PPL', method: 'PPL', priceMinor: 1210, vatRate: 21 },
  status: 'NEW',
  totalMinor: 25_410,
  totalVatMinor: 4410,
  updatedAt: '2026-11-22T11:00:00.000Z',
};
const decodeOrder = Schema.decodeUnknownSync(DemoOrderExportOrderSchema);
const response = (orders: readonly (typeof stored)[] = [stored], count = orders.length) =>
  Schema.decodeUnknownSync(DemoOrderExportResponseSchema)({ count, legalEntityId, orders, tenantId });
const expected = { legalEntityId, limit: 50, offset: 0, tenantId };

it('exports persisted order/customer IDs, address snapshots, quantity, totals, status and historical VAT', () => {
  const order = mapSymmyDemoOrder(decodeOrder(stored));
  assert.equal(order.id, stored.id);
  assert.equal(order.customerId, stored.partyId);
  assert.equal(order.customerAccountId, stored.customerAccountId);
  assert.equal(order.lines[0]?.quantity, 2);
  assert.equal(order.lines[0]?.totalMinor, 24_200);
  assert.equal(order.lines[0]?.totalVatMinor, 4200);
  assert.equal(order.lines[0]?.totalNetMinor, 20_000);
  assert.equal(order.totalMinor, stored.totalMinor);
  assert.equal(order.totalVatMinor, stored.totalVatMinor);
  assert.equal(order.totalNetMinor, 21_000);
  assert.equal(order.currencyCode, 'CZK');
  assert.equal(Schema.is(SymmyDemoOrderSchema.fields.currencyCode)('EUR'), true);
  assert.equal(Schema.is(SymmyDemoOrderSchema.fields.currencyCode)('eur'), false);
  assert.equal(order.pricesIncludeVat, false);
  assert.equal(order.status, stored.status);
  assert.deepEqual(order.billingAddress, stored.billingAddress);
  assert.deepEqual(order.deliveryAddress, stored.deliveryAddress);
  assert.deepEqual(order.deliveryRecipient, stored.deliveryRecipient);
  const encoded = Schema.encodeSync(SymmyDemoOrderSchema)(order);
  assert.equal(encoded.createdAt, stored.createdAt);
  assert.equal(encoded.updatedAt, stored.updatedAt);
  assert.equal('history' in order, false);
  assert.equal(Schema.is(SymmyDemoOrderSchema)(order), true);
});

it('preserves AKROS billing company, delivery, shipping and the editable note in list and detail responses', () => {
  const billingCompany = { dic: 'CZ01234567', ico: '01234567', name: 'Firma s.r.o.' };
  const note = 'Recepce';
  const payment = {
    label: 'Platba kartou (demo)',
    method: 'ONLINE_GATEWAY',
    priceMinor: 0,
    provider: 'MOCK_HOSTED',
    status: 'PAID',
  } as const;
  const document = Schema.decodeUnknownSync(OrderSchema)({
    ...stored,
    billingCompany,
    channel: 'STOREFRONT',
    note,
    payment,
  });
  const order = mapSymmyDemoOrder(decodeOrder(Schema.encodeSync(OrderSchema)(document)));
  const detail = Schema.encodeSync(SymmyDemoOrderResponseSchema)({ order });
  const page = Schema.encodeSync(SymmyDemoOrdersResponseSchema)({ count: 1, limit: 1, offset: 0, orders: [order] });
  assert.deepEqual(page.orders, [detail.order]);
  assert.deepEqual(detail.order.contact, stored.contact);
  assert.deepEqual(detail.order.billingAddress, stored.billingAddress);
  assert.deepEqual(detail.order.billingCompany, billingCompany);
  assert.deepEqual(detail.order.deliveryRecipient, stored.deliveryRecipient);
  assert.deepEqual(detail.order.deliveryAddress, stored.deliveryAddress);
  // 12,10 Kč at 21 % contains 10,00 Kč net.
  assert.deepEqual(detail.order.shipping, { ...stored.shipping, method: 'PPL' as const, netMinor: 1000 });
  assert.equal(detail.order.note, note);
  assert.deepEqual(detail.order.payment, payment);
});

it('names the AKROS carrier and payment method as text in the Symmy order export', () => {
  const order = mapSymmyDemoOrder(
    decodeOrder({
      ...stored,
      payment: {
        label: 'Platba v prodejně při převzetí',
        method: 'CASH_AT_STORE',
        priceMinor: 0,
        status: 'UNPAID',
      },
      shipping: {
        label: 'Toptrans – doručení na adresu (paletová a nadrozměrná zásilka)',
        method: 'TOPTRANS',
        priceMinor: 59_000,
        vatRate: 21,
      },
    }),
  );
  const encoded = Schema.encodeSync(SymmyDemoOrderSchema)(order);
  assert.equal(encoded.shipping?.method, 'TOPTRANS');
  assert.equal(encoded.shipping?.label, 'Toptrans – doručení na adresu (paletová a nadrozměrná zásilka)');
  assert.equal(encoded.payment?.method, 'CASH_AT_STORE');
  assert.equal(encoded.payment?.label, 'Platba v prodejně při převzetí');
});

it('preserves persisted line units and payment fees in the Symmy demo order export', () => {
  const payment = {
    label: 'Platba kartou (demo)',
    method: 'ONLINE_GATEWAY',
    priceMinor: 250,
    provider: 'MOCK_HOSTED',
    providerRef: 'mock-00000000-0000-0000-0000-000000000001',
    status: 'PAID',
  } as const;
  const order = mapSymmyDemoOrder(
    decodeOrder({
      ...stored,
      lines: [{ ...stored.lines[0], unit: 'm' }],
      payment,
      totalMinor: 25_660,
    }),
  );
  const encoded = Schema.encodeSync(SymmyDemoOrderSchema)(order);
  assert.equal(encoded.lines[0]?.unit, 'm');
  assert.deepEqual(encoded.payment, payment);
  assert.equal(encoded.totalMinor, 25_660);
  assert.equal(encoded.totalNetMinor, 25_660 - 4410);
});

it('exports the stored ABRA code rather than the Czech display form', () => {
  for (const unit of ['tab', 'rol', 'm2']) {
    const order = mapSymmyDemoOrder(decodeOrder({ ...stored, lines: [{ ...stored.lines[0], unit }] }));
    assert.equal(Schema.encodeSync(SymmyDemoOrderSchema)(order).lines[0]?.unit, unit);
  }
});

it('exports a net-first order so an integrator can rebuild it: net unit prices, VAT rate per line, VAT per rate', () => {
  const order = mapSymmyDemoOrder(
    decodeOrder({
      ...stored,
      lines: [
        { ...stored.lines[0], quantity: 2003, unitPriceMinor: 100 },
        { ...stored.lines[0], productId: 'persisted-product-8', quantity: 105, sku: 'ABRA-SKU-8', unitPriceMinor: 200 },
      ],
      pricesIncludeVat: false,
      shipping: { label: 'PPL', method: 'PPL', priceMinor: 12_900, vatRate: 21 },
      totalMinor: 280_673,
      totalVatMinor: 48_712,
    }),
  );
  assert.equal(order.amountRule, 'NET_FIRST');
  assert.equal(order.pricesIncludeVat, false);
  assert.deepEqual(
    order.lines.map(({ totalMinor, totalNetMinor, totalVatMinor, unitPriceMinor, vatRate }) => ({
      totalMinor,
      totalNetMinor,
      totalVatMinor,
      unitPriceMinor,
      vatRate,
    })),
    [
      { totalMinor: 242_363, totalNetMinor: 200_300, totalVatMinor: 42_063, unitPriceMinor: 100, vatRate: 21 },
      { totalMinor: 25_410, totalNetMinor: 21_000, totalVatMinor: 4410, unitPriceMinor: 200, vatRate: 21 },
    ],
  );
  // PPL 129 Kč contains 129 / 1,21 = 106,61 net, the ERP shipping row's net. One 21 % base: goods 2 213,00 + 106,61 =
  // 2 319,61 net, VAT 21 % × 2 319,61 = 487,1181 → 487,12; 2 319,61 + 487,12 = 2 806,73 = the stored total.
  assert.equal(order.shipping?.netMinor, 10_661);
  assert.deepEqual(order.vatSummary, [{ netMinor: 231_961, vatMinor: 48_712, vatRate: 21 }]);
  assert.equal(order.totalNetMinor, 231_961);
  assert.equal(Schema.is(SymmyDemoOrderSchema)(order), true);
  // An order stored by an earlier rule carries its stored totals only.
  const earlier = mapSymmyDemoOrder(decodeOrder(stored));
  assert.equal(earlier.amountRule, 'NET_PER_LINE_STORED');
  assert.equal(earlier.vatSummary, undefined);
});

it('exports an already discounted group price rounded once for all five units and preserves the VAT allocation', () => {
  const dealerDiscount = { baseNetMinor: 285, bps: 1000 };
  const customerGroupPrice = { catalogVariantId: 'variant-a', netMinor: 285, priceGroupId: 'group-a' };
  const order = mapSymmyDemoOrder(
    decodeOrder({
      ...stored,
      lines: [{ ...stored.lines[0], customerGroupPrice, dealerDiscount, quantity: 5, unitPriceMinor: 257 }],
      pricesIncludeVat: false,
      totalMinor: 2762,
      totalVatMinor: 479,
    }),
  );
  const encoded = Schema.encodeSync(SymmyDemoOrderSchema)(order);
  assert.deepEqual(encoded.lines[0]?.dealerDiscount, dealerDiscount);
  assert.deepEqual(encoded.lines[0]?.customerGroupPrice, customerGroupPrice);
  assert.equal(encoded.lines[0]?.totalNetMinor, 1283);
  assert.equal(encoded.lines[0]?.unitPriceMinor, 257);
  assert.equal((encoded.lines[0]?.totalMinor ?? 0) + (encoded.shipping?.priceMinor ?? 0), encoded.totalMinor);
});

/**
 * OBJ-2026-0084 (the AKROS e2e guest order, 3 × 2,55 Kč net and PPL 129 Kč, total 138,25 Kč): the ERP connector summed
 * its rows to 138,26 Kč and refused it. The export's rows are now 7,65 + 1,60 and 106,61 + 22,39.
 */
it('OBJ-2026-0084: the exported rows add up to the order total, so the ERP connector accepts it', () => {
  const order = mapSymmyDemoOrder(
    decodeOrder({
      ...stored,
      lines: [{ ...stored.lines[0], quantity: 3, sku: '10093300020005', unitPriceMinor: 255 }],
      number: 'OBJ-2026-0084',
      pricesIncludeVat: false,
      shipping: { label: 'PPL – doručení na adresu', method: 'PPL', priceMinor: 12_900, vatRate: 21 },
      totalMinor: 13_825,
      totalVatMinor: 2399,
    }),
  );
  assert.deepEqual(
    order.lines.map(({ totalMinor, totalNetMinor, totalVatMinor }) => ({ totalMinor, totalNetMinor, totalVatMinor })),
    [{ totalMinor: 925, totalNetMinor: 765, totalVatMinor: 160 }],
  );
  assert.equal(order.shipping?.netMinor, 10_661);
  assert.equal(order.shipping?.vatMinor, 2239);
  assert.deepEqual(order.vatSummary, [{ netMinor: 11_426, vatMinor: 2399, vatRate: 21 }]);
  assert.equal(925 + 10_661 + 2239, order.totalMinor);
});

/** A deterministic generator (a linear congruential one): a failing order is reproduced from its seed. */
const generated = (seed: number) => {
  let state = seed;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
  const between = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  return { between, pick: <T>(values: readonly [T, ...T[]]): T => values[between(0, values.length - 1)] ?? values[0] };
};

const czech = { currency: 'CZK', exchangeRate: '1', marketCode: 'CZ', marketId: otherId, roundingMinor: 1 };
const euro = { currency: 'EUR', exchangeRate: '0.04', marketCode: 'EU', marketId: otherId, roundingMinor: 1 };
const ppl = (priceMinor: number, vatRate: number) => ({ label: 'PPL', method: 'PPL', priceMinor, vatRate });

it('for every net-first order, CZK and EUR, with and without shipping, the exported rows reproduce totalMinor', () => {
  const random = generated(20_261_219);
  const { shipping: _stored, ...withoutShipping } = stored;
  for (let index = 0; index < 300; index += 1) {
    const lines = Array.from({ length: random.between(1, 4) }, (_, at) => ({
      ...stored.lines[0],
      productId: `persisted-product-${at}`,
      quantity: random.pick([random.between(1, 40), random.between(1, 3000)]),
      sku: `ABRA-SKU-${at}`,
      unitPriceMinor: random.pick([random.between(1, 30), random.between(1, 299_999)]),
      vatRate: random.pick([12, 21]),
    }));
    const shipping = random.pick([null, ppl(12_900, 21), ppl(random.between(1, 30_000), random.pick([12, 21]))]);
    const fee = random.pick([0, 0, random.between(1, 500)]);
    const payment = { label: 'Platba', method: 'BANK_TRANSFER_ADVANCE', priceMinor: fee, status: 'UNPAID' };
    const totals = orderAmountsOf({ lines, payment, shipping: shipping ?? undefined });
    const document = {
      ...withoutShipping,
      lines,
      market: random.pick([czech, euro]),
      payment,
      pricesIncludeVat: false,
      totalMinor: totals.totalMinor,
      totalVatMinor: totals.vatMinor,
    };
    const order = mapSymmyDemoOrder(decodeOrder(shipping === null ? document : { ...document, shipping }));
    const at = `order ${index}: ${JSON.stringify({ fee, lines, shipping })}`;
    const shippingRow =
      order.shipping?.vatMinor === undefined
        ? []
        : [
            {
              totalMinor: order.shipping.netMinor + order.shipping.vatMinor,
              totalNetMinor: order.shipping.netMinor,
              totalVatMinor: order.shipping.vatMinor,
            },
          ];
    const rows = [
      ...order.lines.map(({ totalMinor, totalNetMinor, totalVatMinor }) => ({
        totalMinor,
        totalNetMinor,
        totalVatMinor,
      })),
      ...shippingRow,
      { totalMinor: fee, totalNetMinor: fee, totalVatMinor: 0 },
    ];
    const sum = (pick: (row: (typeof rows)[number]) => number) => rows.reduce((total, row) => total + pick(row), 0);
    for (const row of rows) {
      assert.equal(row.totalMinor, row.totalNetMinor + row.totalVatMinor, at);
    }
    // totalMinor = Σ row nets + Σ vatSummary, and the rows carry the same amounts.
    const summaryVat = (order.vatSummary ?? []).reduce((total, row) => total + row.vatMinor, 0);
    assert.equal(order.totalMinor, sum((row) => row.totalNetMinor) + summaryVat, at);
    assert.equal(
      sum((row) => row.totalMinor),
      order.totalMinor,
      at,
    );
    assert.equal(
      sum((row) => row.totalVatMinor),
      order.totalVatMinor,
      at,
    );
    assert.equal(
      sum((row) => row.totalNetMinor),
      order.totalNetMinor,
      at,
    );
    assert.equal(order.shipping === undefined, shipping === null, at);
    assert.equal(order.currencyCode, document.market.currency, at);
  }
});

it('exports both complete-delivery choices independently of technical notes, without rewriting older orders', () => {
  const note = 'Otvor Ø 10 mm\nPřibalit dvě matice.';
  for (const shipTogether of [true, false]) {
    const order = mapSymmyDemoOrder(decodeOrder({ ...stored, note, shipTogether }));
    const encoded = Schema.encodeSync(SymmyDemoOrderSchema)(order);
    assert.equal(encoded.shipTogether, shipTogether);
    assert.equal(encoded.note, note);
    assert.equal(encoded.totalMinor, stored.totalMinor);
  }
  assert.equal('shipTogether' in mapSymmyDemoOrder(decodeOrder(stored)), false);
});

it('does not infer billing company data from a legacy note', () => {
  const note = 'Firma s.r.o.; IČ: 01234567; DIČ: CZ01234567';
  const order = mapSymmyDemoOrder(decodeOrder({ ...stored, note }));
  const encoded = Schema.encodeSync(SymmyDemoOrderSchema)(order);
  assert.equal(encoded.note, note);
  assert.equal('billingCompany' in encoded, false);
});

it('includes the cut material snapshot and cutting fee in line totals, with shipping counted only once', () => {
  const cut = {
    bars: 1,
    cutCount: 2,
    cutLengthMm: 1000,
    cuttingGrossMinor: 3630,
    cuttingVatMinor: 630,
    kerfMm: 0,
    materialGrossMinor: 24_205,
    materialNetMinor: 20_004,
    pieceCount: 2,
    productionLengthMm: 6000,
  };
  const order = mapSymmyDemoOrder(
    decodeOrder({
      ...stored,
      lines: [{ ...stored.lines[0], cut, unitPriceMinor: 12_102 }],
      pricesIncludeVat: true,
      totalMinor: 29_045,
      totalVatMinor: 5041,
    }),
  );
  const [line] = order.lines;
  assert.ok(line);
  assert.equal(line.totalMinor, 27_835);
  assert.equal(line.totalVatMinor, 4831);
  assert.equal(line.totalMinor + stored.shipping.priceMinor, order.totalMinor);
  assert.equal(line.totalVatMinor + 210, order.totalVatMinor);
});

it('gross-priced storefront lines keep the persisted currency and do not add VAT twice', () => {
  const order = mapSymmyDemoOrder(
    decodeOrder({
      ...stored,
      market: {
        currency: 'EUR',
        exchangeRate: '0.04',
        marketCode: 'EU',
        marketId: otherId,
        roundingMinor: 1,
      },
      pricesIncludeVat: true,
      totalMinor: 21_210,
      totalVatMinor: 3681,
    }),
  );
  assert.equal(order.currencyCode, 'EUR');
  assert.equal(order.lines[0]?.totalMinor, 20_000);
  assert.equal(order.lines[0]?.totalVatMinor, 3471);
  assert.equal(order.totalMinor, 21_210);
  assert.equal(order.totalVatMinor, 3681);
});

it('rejects missing company, cross-tenant and cross-company owner responses', () => {
  assert.throws(() => {
    Schema.decodeUnknownSync(DemoOrderExportResponseSchema)({ count: 0, orders: [], tenantId });
  });
  assert.equal(symmyDemoOrdersResultMatches(response(), expected), true);
  assert.equal(symmyDemoOrdersResultMatches(response(), { ...expected, tenantId: otherId }), false);
  assert.equal(symmyDemoOrdersResultMatches(response(), { ...expected, legalEntityId: otherId }), false);
});

it('enforces page size, duplicate IDs, counts and exact detail selector', () => {
  assert.equal(symmyDemoOrdersResultMatches(response([stored, stored], 2), expected), false);
  assert.equal(symmyDemoOrdersResultMatches(response(), { ...expected, limit: 0 }), false);
  assert.equal(symmyDemoOrdersResultMatches(response([stored], 0), expected), false);
  assert.equal(symmyDemoOrdersResultMatches(response(), { ...expected, offset: 5 }), false);
  assert.equal(symmyDemoOrdersResultMatches(response([], 2), { ...expected, offset: 5 }), true);
  assert.equal(symmyDemoOrdersResultMatches(response(), { ...expected, orderId: stored.id }), true);
  assert.equal(symmyDemoOrdersResultMatches(response(), { ...expected, orderId: 'different-order' }), false);
  assert.equal(symmyDemoOrdersResultMatches(response([stored], 2), { ...expected, orderId: stored.id }), false);
});

it('rejects missing rows inside the counted page instead of returning a partial export or false 404', () => {
  const detail = { ...expected, limit: 1, orderId: stored.id };
  assert.equal(symmyDemoOrdersResultMatches(response([], 1), detail), false);
  assert.equal(symmyDemoOrdersResultMatches(response([], 0), detail), true);
  assert.equal(symmyDemoOrdersResultMatches(response([stored], 3), { ...expected, offset: 1 }), false);
  assert.equal(symmyDemoOrdersResultMatches(response([stored], 3), { ...expected, offset: 2 }), true);
});

it('rejects invalid pagination and invalid detail IDs at the request boundary', () => {
  for (const query of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { offset: -1 }, { offset: 0.5 }]) {
    assert.throws(() => {
      Schema.decodeUnknownSync(SymmyDemoOrdersQuerySchema)(query);
    });
  }
  assert.throws(() => {
    Schema.decodeUnknownSync(DemoOrderExportRequestSchema)({ limit: 1, offset: 0, orderId: '' });
  });
  assert.throws(() => {
    Schema.decodeUnknownSync(DemoOrderExportRequestSchema)({ limit: 1, offset: 0, orderId: 'x'.repeat(301) });
  });
  assert.deepEqual(Schema.decodeUnknownSync(SymmyDemoOrdersUrlQuerySchema)({ limit: '25', offset: '50' }), {
    limit: 25,
    offset: 50,
  });
  assert.throws(() => {
    Schema.decodeUnknownSync(SymmyDemoOrdersUrlQuerySchema)({ limit: '0' });
  });
});

it.effect('each export filter and their combinations reach the owner request, and absent filters are left out', () =>
  Effect.gen(function* filters() {
    const updatedSince = '2026-12-01T08:00:00.000Z';
    assert.deepEqual(yield* decodeSymmyDemoOrderFilters({}), {});
    assert.deepEqual(yield* decodeSymmyDemoOrderFilters({ erpImport: 'pending' }), { erpImport: 'pending' });
    assert.deepEqual(yield* decodeSymmyDemoOrderFilters({ erpImport: 'none' }), { erpImport: 'none' });
    assert.deepEqual(yield* decodeSymmyDemoOrderFilters({ excludeStatus: 'CANCELLED' }), {
      excludeStatus: 'CANCELLED',
    });
    assert.deepEqual(yield* decodeSymmyDemoOrderFilters({ status: 'NEW,SHIPPED' }), { status: ['NEW', 'SHIPPED'] });
    assert.deepEqual(yield* decodeSymmyDemoOrderFilters({ updatedSince }), { updatedSince });
    const combined = yield* decodeSymmyDemoOrderFilters({
      erpImport: 'rejected',
      excludeStatus: 'CANCELLED',
      status: 'NEW,CONFIRMED',
      updatedSince,
    });
    assert.deepEqual(combined, {
      erpImport: 'rejected',
      excludeStatus: 'CANCELLED',
      status: ['NEW', 'CONFIRMED'],
      updatedSince,
    });
    const payload = yield* Schema.decodeUnknownEffect(DemoOrderExportRequestSchema)({
      limit: 100,
      offset: 0,
      ...combined,
    });
    const calls: Request[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json({ count: 0, legalEntityId, orders: [], tenantId });
    };
    yield* executeDemoOrderExportWithAuthorization(payload, Redacted.make('Bearer filtered'), 'filters-test', {
      baseUrl: 'https://owner.example.test/merchandise-api',
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    const [request] = calls;
    assert.ok(request);
    assert.deepEqual(yield* Effect.promise(() => request.json()), { limit: 100, offset: 0, ...combined });
  }),
);

it.effect('an unknown or malformed filter value answers 400 and names the allowed values', () =>
  Effect.gen(function* badFilters() {
    const cases: readonly [Parameters<typeof decodeSymmyDemoOrderFilters>[0], string][] = [
      [{ erpImport: 'sent' }, 'erpImport must be one of: pending, rejected, imported, none.'],
      [{ excludeStatus: 'NEW' }, 'excludeStatus must be: CANCELLED.'],
      [
        { status: 'NEW,ARCHIVED' },
        'status must be a comma separated list of: NEW, CONFIRMED, PACKING, SHIPPED, DELIVERED, CANCELLED.',
      ],
      [
        { status: '' },
        'status must be a comma separated list of: NEW, CONFIRMED, PACKING, SHIPPED, DELIVERED, CANCELLED.',
      ],
      [{ updatedSince: '2026-12-01T08:00:00+01:00' }, 'updatedSince must be a UTC ISO timestamp ending in Z.'],
      [{ updatedSince: 'yesterday' }, 'updatedSince must be a UTC ISO timestamp ending in Z.'],
    ];
    for (const [query, detail] of cases) {
      const problem = yield* decodeSymmyDemoOrderFilters(query).pipe(Effect.flip);
      assert.equal(problem.status, 400);
      assert.equal(problem.detail, detail);
    }
  }),
);

it('the owner request schema accepts only the declared filter values', () => {
  assert.throws(() => {
    Schema.decodeUnknownSync(DemoOrderExportRequestSchema)({ erpImport: 'sent', limit: 1, offset: 0 });
  });
  assert.throws(() => {
    Schema.decodeUnknownSync(DemoOrderExportRequestSchema)({ excludeStatus: 'NEW', limit: 1, offset: 0 });
  });
  assert.throws(() => {
    Schema.decodeUnknownSync(DemoOrderExportRequestSchema)({ limit: 1, offset: 0, status: [] });
  });
});

it('the list query accepts the filters as text, so the 400 can name the allowed values', () => {
  assert.deepEqual(
    Schema.decodeUnknownSync(SymmyDemoOrdersUrlQuerySchema)({
      erpImport: 'pending',
      excludeStatus: 'CANCELLED',
      limit: '100',
      status: 'NEW,SHIPPED',
      updatedSince: '2026-12-01T08:00:00.000Z',
    }),
    {
      erpImport: 'pending',
      excludeStatus: 'CANCELLED',
      limit: 100,
      status: 'NEW,SHIPPED',
      updatedSince: '2026-12-01T08:00:00.000Z',
    },
  );
});

it.effect('the real owner client sends the exact authenticated page/detail and composition revision', () =>
  Effect.gen(function* ownerRequest() {
    const calls: Request[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      calls.push(request);
      return Response.json({ count: 1, legalEntityId, orders: [stored], tenantId });
    };
    const payload = yield* Schema.decodeUnknownEffect(DemoOrderExportRequestSchema)({
      limit: 1,
      offset: 0,
      orderId: stored.id,
    });
    const result = yield* executeDemoOrderExportWithAuthorization(
      payload,
      Redacted.make('Bearer request-local-owner-assertion'),
      'order-export-test',
      {
        baseUrl: 'https://owner.example.test/merchandise-api',
        compositionRevision: 'a'.repeat(64),
      },
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    assert.equal(calls.length, 1);
    const [request] = calls;
    assert.ok(request);
    assert.equal(request.url, 'https://owner.example.test/merchandise-api/reads/demo-order-export');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), 'Bearer request-local-owner-assertion');
    assert.equal(request.headers.get('x-ontos-composition-revision'), 'a'.repeat(64));
    assert.equal(request.headers.get('cache-control'), 'no-store');
    assert.deepEqual(yield* Effect.promise(() => request.json()), payload);
    assert.equal(result.orders[0]?.id, stored.id);
    assert.equal(result.legalEntityId, legalEntityId);
  }),
);

it.effect('owner authentication and company permission refusals remain errors, never successful empty exports', () =>
  Effect.gen(function* ownerRefusals() {
    for (const problem of [
      DemoOrderExportAuthenticationProblemSchema.make({
        detail: 'Fresh assertion required',
        status: 401,
        title: 'Authentication required',
        type: 'https://ontos.dev/problems/authentication',
      }),
      DemoOrderExportForbiddenProblemSchema.make({
        detail: 'Company export not granted',
        status: 403,
        title: 'Forbidden',
        type: 'https://ontos.dev/problems/forbidden',
      }),
    ]) {
      const fetch: typeof globalThis.fetch = async () =>
        Response.json(problem, {
          headers: { 'content-type': 'application/problem+json' },
          status: problem.status,
        });
      const error = yield* executeDemoOrderExportWithAuthorization(
        { limit: 50, offset: 0 },
        Redacted.make('Bearer refused'),
        'refused-export-test',
        {
          baseUrl: 'https://owner.example.test/merchandise-api',
        },
      ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, fetch));
      assert.equal(Predicate.isTagged(error, problem._tag), true);
    }
  }),
);
