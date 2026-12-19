import { assert, it } from 'effect-rstest';
import { Effect, Predicate, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';

import { OrderSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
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
  assert.deepEqual(detail.order.shipping, { ...stored.shipping, netMinor: 1000 });
  assert.equal(detail.order.note, note);
  assert.deepEqual(detail.order.payment, payment);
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
    const payload = Schema.decodeUnknownSync(DemoOrderExportRequestSchema)({ limit: 100, offset: 0, ...combined });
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
    const payload = Schema.decodeUnknownSync(DemoOrderExportRequestSchema)({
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
