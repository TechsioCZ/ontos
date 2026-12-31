import { Array as EffectArray, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { MerchandiseStateSchema } from '../../shared/apis/records.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { MerchandiseCommandSchema, MerchandiseLifecycleConflict } from '../../shared/actions/apply-command.ts';
import {
  OrderStatusSchema,
  ProductVariantSchema,
  VariantIdSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { stockLevelsOf, toProductRecord } from '../../src/services/stock-levels.ts';
import { TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';

/** A missing fixture value fails the test before its fields are read. */
const requireFixture = <T>(value: T | null | undefined): T => {
  if (value === undefined || value === null) {
    expect.unreachable('The fixture must be present before its fields are read');
  }
  return value;
};

const recordOf = (product: Parameters<typeof toProductRecord>[0], movements: Parameters<typeof stockLevelsOf>[0]) =>
  toProductRecord(product, stockLevelsOf(movements, product.id), TEST_RATES, {});

const actor = { principalId: '20000000-0000-4000-8000-000000000002', tenantId: '20000000-0000-4000-8000-000000000001' };
const at = '2026-10-19T08:00:00.000Z';
const state = Schema.decodeUnknownSync(MerchandiseStateSchema)({
  movements: [{ at, delta: 500, id: 'receipt', productId: 'product-1', reason: 'RECEIPT', variantId: 'item-1' }],
  orders: [],
  products: [
    {
      active: true,
      category: 'Šrouby',
      createdAt: at,
      currentPriceMinor: 8,
      id: 'product-1',
      lowStockThreshold: 5,
      name: 'Nerezový šroub',
      priceHistory: [],
      sku: 'DIN933',
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
      updatedAt: at,
      variants: [
        {
          active: true,
          attributes: '',
          id: 'item-1',
          minimumQuantity: 10,
          name: 'M6 × 20',
          packageQuantity: 5,
          priceMinor: 8,
          priceTiers: [
            { minimumQuantity: 1, priceExcludingVatMinor: 8, priceMinor: 10 },
            { minimumQuantity: 100, priceExcludingVatMinor: 6, priceMinor: 7 },
          ],
          sku: 'DIN933-M6',
          sourceId: '1',
          sourceUnit: 'ks',
        },
      ],
    },
  ],
});

const run = (current: MerchandiseState, command: typeof MerchandiseCommandSchema.Encoded, resourceId: string) =>
  evolveMerchandiseState(current, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), {
    actor,
    now: DateTime.makeUnsafe(at),
    resourceId,
    tax: TEST_TAX,
  });
const order = (
  quantity: number,
  clientRequestId: string,
): Extract<typeof MerchandiseCommandSchema.Encoded, { readonly _tag: 'PlaceStorefrontOrder' }> => ({
  _tag: 'PlaceStorefrontOrder',
  clientRequestId,
  contact: { email: 'jan@example.invalid', name: 'Jan Novák' },
  customerAccountId: 'portal-customer-one',
  deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Ukázková 1' },
  lines: [{ expectedUnitPriceMinor: 6, productId: 'product-1', quantity, variantId: 'item-1' }],
  partyId: 'test-customer-party',
  shippingMethod: 'OSOBNI_ODBER',
});
const stockOf = (current: MerchandiseState) =>
  recordOf(EffectArray.getUnsafe(current.products, 0), current.movements).variantRecords?.[0]?.stockOnHand;

// Demo cleanup tests explicitly construct demo records; actual placements are never marked simulated.
const asDemo = (current: MerchandiseState): MerchandiseState => ({
  ...current,
  orders: current.orders.map((entry) => ({ ...entry, demo: true })),
});

it.effect('placed storefront order decrements variant stock with one ORDER movement', () =>
  Effect.gen(function* merchandiseScenario1() {
    const placed = yield* run(state, order(100, 'akros-stock-order-1'), 'order-1');
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    expect(placed.state.orders[0]?.customerAccountId).toBe('portal-customer-one');
    expect(placed.state.orders[0]?.demo).toBeUndefined();
    expect(stockOf(placed.state)).toBe(400);
    const movement = placed.state.movements.at(-1);
    const number = placed.storefrontOrder?.orderNumber;
    expect(movement?.reason).toBe('ORDER');
    expect(movement?.delta).toBe(-100);
    expect(movement?.variantId).toBe('item-1');
    expect(movement?.reference).toBe(number);
    expect(movement?.note).toBe(`Objednávka ${number} z e-shopu`);
  }),
);

it.effect('rejects more than stock on hand and saves nothing', () =>
  Effect.gen(function* merchandiseScenario2() {
    const result = yield* run(state, order(600, 'akros-stock-order-2'), 'order-2');
    expect(result.storefrontOrder?.issues[0]?.code).toBe('INSUFFICIENT_STOCK');
    expect(result.state).toBe(state);
  }),
);

it.effect('replay does not move stock twice', () =>
  Effect.gen(function* merchandiseScenario3() {
    const placed = yield* run(state, order(100, 'akros-stock-order-1'), 'order-1');
    const replayed = yield* run(placed.state, order(100, 'akros-stock-order-1'), 'order-1b');
    expect(replayed.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(stockOf(replayed.state)).toBe(400);
  }),
);

it.effect('cancelling returns the stock', () =>
  Effect.gen(function* merchandiseScenario4() {
    const placed = yield* run(state, order(100, 'akros-stock-order-1'), 'order-1');
    const cancelled = yield* run(
      placed.state,
      {
        _tag: 'ChangeOrderStatus',
        id: requireFixture(requireFixture(placed.storefrontOrder).orderId),
        status: 'CANCELLED',
      },
      'cancel-1',
    );
    expect(stockOf(cancelled.state)).toBe(500);
    const movement = cancelled.state.movements.at(-1);
    expect(movement?.delta).toBe(100);
    expect(movement?.note).toBe(`Storno objednávky ${placed.storefrontOrder?.orderNumber}`);
  }),
);

it.effect('removing an open DEMO order returns the stock', () =>
  Effect.gen(function* merchandiseScenario5() {
    const placed = yield* run(state, order(100, 'akros-stock-order-1'), 'order-1');
    const removed = yield* run(
      asDemo(placed.state),
      {
        _tag: 'RemoveDemoOrder',
        id: requireFixture(requireFixture(placed.storefrontOrder).orderId),
        reason: 'Ukázka skončila',
      },
      'remove-1',
    );
    expect(stockOf(removed.state)).toBe(500);
  }),
);

it.effect('removing an already cancelled order does not return stock twice', () =>
  Effect.gen(function* merchandiseScenario6() {
    const placed = yield* run(state, order(100, 'akros-stock-order-1'), 'order-1');
    const orderId = requireFixture(requireFixture(placed.storefrontOrder).orderId);
    const cancelled = yield* run(
      placed.state,
      { _tag: 'ChangeOrderStatus', id: orderId, status: 'CANCELLED' },
      'cancel-1',
    );
    const removed = yield* run(
      asDemo(cancelled.state),
      { _tag: 'RemoveDemoOrder', id: orderId, reason: 'Ukázka skončila' },
      'remove-1',
    );
    expect(stockOf(removed.state)).toBe(500);
  }),
);

for (const status of ['SHIPPED', 'DELIVERED'] as const) {
  for (const action of ['remove', 'cancel'] as const) {
    it.effect(`${action} ${status} DEMO order nets the ledger to zero, without double returns`, () =>
      Effect.gen(function* merchandiseScenario7() {
        const placed = yield* run(state, order(100, `terminal-${status}-${action}`), 'terminal-order');
        const id = requireFixture(requireFixture(placed.storefrontOrder).orderId);
        let current = asDemo(placed.state);
        for (const next of ['CONFIRMED', 'SHIPPED', ...(status === 'DELIVERED' ? ['DELIVERED'] : [])]) {
          current = (yield* run(
            current,
            {
              _tag: 'ChangeOrderStatus',
              id,
              status: yield* Schema.decodeUnknownEffect(OrderStatusSchema)(next),
            },
            `step-${next}`,
          )).state;
        }
        if (action === 'cancel') {
          current = (yield* run(current, { _tag: 'ChangeOrderStatus', id, status: 'CANCELLED' }, 'cancel-terminal'))
            .state;
        }
        current = (yield* run(current, { _tag: 'RemoveDemoOrder', id, reason: 'Ukázka skončila' }, 'remove-terminal'))
          .state;
        expect(stockOf(current)).toBe(500);
        expect(current.movements.filter((m) => m.reason === 'ORDER').reduce((sum, m) => sum + m.delta, 0)).toBe(0);
        const replay = yield* run(current, { _tag: 'RemoveDemoOrder', id, reason: 'Ukázka skončila' }, 'remove-replay');
        expect(replay.state).toBe(current);
      }),
    );
  }
}

it.effect('removing a cancelled storefront order without the DEMO marker does not return stock twice', () =>
  Effect.gen(function* merchandiseScenario14() {
    const placed = yield* run(state, order(100, 'cancelled-real-order'), 'real-order');
    const orderId = requireFixture(requireFixture(placed.storefrontOrder).orderId);
    const cancelled = yield* run(
      placed.state,
      { _tag: 'ChangeOrderStatus', id: orderId, status: 'CANCELLED' },
      'cancel',
    );
    const removed = yield* run(
      cancelled.state,
      { _tag: 'RemoveDemoOrder', id: orderId, reason: 'Úklid stornované objednávky' },
      'remove-cancelled',
    );
    expect(stockOf(removed.state)).toBe(500);
    expect(removed.state.orders[0]?.demoCleanup?.actor).toEqual(actor);
    expect(removed.state.orders[0]?.demo).toBeUndefined();
    expect(removed.state.movements.filter((m) => m.reason === 'ORDER').reduce((sum, m) => sum + m.delta, 0)).toBe(0);
  }),
);

it.effect('a cancelled staff order can be removed, with neutral non-DEMO audit wording', () =>
  Effect.gen(function* merchandiseScenario15() {
    const created = yield* run(
      state,
      {
        _tag: 'CreateOrder',
        id: 'staff-order-1',
        lines: [{ productId: 'product-1', quantity: 100, variantId: 'item-1' }],
        partyId: 'test-customer-party',
      },
      'staff-order',
    );
    expect(stockOf(created.state)).toBe(400);
    const cancelled = yield* run(
      created.state,
      { _tag: 'ChangeOrderStatus', id: 'staff-order-1', status: 'CANCELLED' },
      'cancel-staff',
    );
    const removed = yield* run(
      cancelled.state,
      { _tag: 'RemoveDemoOrder', id: 'staff-order-1', reason: 'Úklid stornované objednávky' },
      'remove-staff',
    );
    expect(stockOf(removed.state)).toBe(500);
    expect(removed.state.orders[0]?.demoCleanup?.actor).toEqual(actor);
    expect(removed.state.orders[0]?.status).toBe('CANCELLED');
    const notes = JSON.stringify(removed.state.orders[0]?.history ?? []);
    expect(notes).not.toContain('DEMO');
  }),
);

it.effect('a non-cancelled, non-DEMO order is still refused with a conflict', () =>
  Effect.gen(function* merchandiseScenario16() {
    const created = yield* run(
      state,
      {
        _tag: 'CreateOrder',
        id: 'staff-open-order',
        lines: [{ productId: 'product-1', quantity: 100, variantId: 'item-1' }],
        partyId: 'test-customer-party',
      },
      'staff-open',
    );
    const failure = yield* run(
      created.state,
      { _tag: 'RemoveDemoOrder', id: 'staff-open-order', reason: 'Úklid stornované objednávky' },
      'remove-open',
    ).pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(failure)).toBe(true);
    expect(stockOf(created.state)).toBe(400);
  }),
);

it.effect('staff image changes synchronize imageSrc, including empty galleries', () =>
  Effect.gen(function* merchandiseScenario8() {
    const changed = yield* run(
      state,
      { _tag: 'UpdateProduct', id: 'product-1', patch: { images: ['/first.png', '/second.png'] } },
      'image-update',
    );
    expect(changed.state.products[0]?.imageSrc).toBe('/first.png');
    const cleared = yield* run(
      changed.state,
      { _tag: 'UpdateProduct', id: 'product-1', patch: { images: [] } },
      'image-clear',
    );
    expect(cleared.state.products[0]?.imageSrc).toBe('');
  }),
);

it.effect('archives a live product hidden, retains the ledger and actor audit, and restores it hidden', () =>
  Effect.gen(function* merchandiseScenario9() {
    const archived = yield* run(
      state,
      { _tag: 'ArchiveProduct', id: 'product-1', reason: 'Úklid testovacích dat' },
      'archive',
    );
    const product = EffectArray.getUnsafe(archived.state.products, 0);
    expect([product?.active, product?.published]).toEqual([false, false]);
    expect(product?.demoArchive?.actor).toEqual(actor);
    expect(product?.demoArchive?.reason).toBe('Úklid testovacích dat');
    expect(archived.state.movements).toBe(state.movements);
    const restored = yield* run(archived.state, { _tag: 'RestoreProduct', id: 'product-1' }, 'restore');
    const [back] = restored.state.products;
    expect([back?.demoArchive, back?.active, back?.published]).toEqual([undefined, false, false]);
  }),
);

it.effect('legacy removed order repair is explicit and ledger-idempotent', () =>
  Effect.gen(function* merchandiseScenario10() {
    const placed = yield* run(state, order(100, 'legacy-removed-order'), 'legacy-order');
    const original = EffectArray.getUnsafe(placed.state.orders, 0);
    const legacy = {
      ...placed.state,
      orders: [
        {
          ...original,
          demo: true,
          demoCleanup: { actor, at: DateTime.makeUnsafe(at), reason: 'Dřívější odstranění' },
          status: 'DELIVERED' as const,
        },
      ],
    };
    const replay = yield* run(
      legacy,
      { _tag: 'RemoveDemoOrder', id: original.id, reason: 'Opakované odstranění' },
      'legacy-replay',
    );
    expect(replay.state).toBe(legacy);
    const repaired = yield* run(
      legacy,
      { _tag: 'RemoveDemoOrder', id: original.id, reason: 'Dorovnání chybějícího skladu', repairStock: true },
      'legacy-repair',
    );
    expect(stockOf(repaired.state)).toBe(500);
    expect(repaired.state.orders[0]?.history?.at(-1)?.reason).toBe('Dorovnání chybějícího skladu');
    const repeated = yield* run(
      repaired.state,
      { _tag: 'RemoveDemoOrder', id: original.id, reason: 'Opakované dorovnání skladu', repairStock: true },
      'legacy-repair-2',
    );
    expect(repeated.state).toBe(repaired.state);
  }),
);

it.effect('a different customer cannot replay another account submission', () =>
  Effect.gen(function* merchandiseScenario11() {
    const placed = yield* run(state, order(100, 'account-replay'), 'account-order');
    const rejected = yield* run(
      placed.state,
      { ...order(100, 'account-replay'), customerAccountId: 'other-customer' },
      'other-order',
    ).pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(rejected)).toBe(true);
  }),
);
it.effect('a real customer order cannot be deleted by demo cleanup', () =>
  Effect.gen(function* merchandiseScenario12() {
    const placed = yield* run(state, order(100, 'real-order'), 'real-order');
    const rejected = yield* run(
      placed.state,
      {
        _tag: 'RemoveDemoOrder',
        id: requireFixture(requireFixture(placed.storefrontOrder).orderId),
        reason: 'Not a demo record',
      },
      'cleanup',
    ).pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(rejected)).toBe(true);
  }),
);
it.effect('dry-run validates actual cart without fake contact or address and saves nothing', () =>
  Effect.gen(function* merchandiseScenario13() {
    const request = order(100, 'quote-without-contact');
    const { contact: _contact, deliveryAddress: _address, ...cartRequest } = request;
    const result = yield* run(state, { ...cartRequest, dryRun: true }, 'quote');
    expect(result.storefrontOrder?.outcome).toBe('VALID');
    expect(result.state).toBe(state);
    expect(result.entityIds).toEqual([]);
    const placed = yield* run(state, request, 'placed-order');
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    expect(result.storefrontOrder?.lines).toEqual(placed.storefrontOrder?.lines);
    expect(result.storefrontOrder?.totalMinor).toBe(placed.storefrontOrder?.totalMinor);
    const rejected = yield* run(state, cartRequest, 'invalid-order').pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(rejected)).toBe(true);
  }),
);

it.effect('dry-run and submission refuse a cart whose variant debit would narrow the parent balance', () =>
  Effect.gen(function* merchandiseScenarioInvalidParentBalance() {
    const product = EffectArray.getUnsafe(state.products, 0);
    const [variant] = requireFixture(requireFixture(product).variants);
    const { packageQuantity: _package, ...sellable } = requireFixture(variant);
    const seeded = yield* Schema.decodeUnknownEffect(MerchandiseStateSchema)({
      ...state,
      movements: [
        { at, delta: 8_589_934_592, id: 'parent-opening', productId: 'product-1', reason: 'ADJUSTMENT' },
        { at, delta: 2, id: 'variant-opening', productId: 'product-1', reason: 'ADJUSTMENT', variantId: 'item-1' },
      ],
      products: [{ ...product, createdAt: at, updatedAt: at, variants: [{ ...sellable, minimumQuantity: 1 }] }],
    });
    const request = {
      ...order(1.000001, 'narrow-parent-balance'),
      lines: [{ expectedUnitPriceMinor: 8, productId: 'product-1', quantity: 1.000001, variantId: 'item-1' }],
    } as const;
    const quoted = yield* run(seeded, { ...request, dryRun: true }, 'quote');
    expect(quoted.storefrontOrder?.outcome).toBe('REJECTED');
    expect(quoted.storefrontOrder?.issues.map(({ code }) => code)).toEqual(['AVAILABILITY_UNKNOWN']);
    const submitted = yield* run(seeded, request, 'submit');
    expect(submitted.storefrontOrder).toEqual(quoted.storefrontOrder);
    for (const result of [quoted, submitted]) {
      expect(result.entityIds).toEqual([]);
      expect(result.state).toBe(seeded);
    }
  }),
);

it('replenishment uses the product minimum, independently of variant availability', () => {
  const product = EffectArray.getUnsafe(state.products, 0);
  const { variants: _variants, ...base } = requireFixture(product);
  expect(
    toProductRecord({ ...base, lowStockThreshold: 0 }, { total: 0, variants: new Map() }, TEST_RATES, {}),
  ).toMatchObject({
    availability: 'OUT_OF_STOCK',
    lowStock: false,
  });
  expect(
    toProductRecord({ ...base, lowStockThreshold: 5 }, { total: 5, variants: new Map() }, TEST_RATES, {}).lowStock,
  ).toBe(false);
  expect(
    toProductRecord({ ...base, lowStockThreshold: 5 }, { total: 4, variants: new Map() }, TEST_RATES, {}).lowStock,
  ).toBe(true);
  const mixed = {
    ...product,
    variants: [
      ...requireFixture(product.variants),
      {
        ...EffectArray.getUnsafe(requireFixture(product.variants), 0),
        id: Schema.decodeUnknownSync(VariantIdSchema)('empty-variant'),
      },
    ],
  };
  const record = toProductRecord(mixed, { total: 500, variants: new Map([['item-1', 500]]) }, TEST_RATES, {});
  expect(record.lowStock).toBe(false);
  expect(record.variantRecords?.find((variant) => variant.id === 'empty-variant')?.availability).toBe('OUT_OF_STOCK');
});

const sizes = Array.from({ length: 20 }, (_, index) => `size-${index}`);
const sized = Schema.decodeUnknownSync(MerchandiseStateSchema)({
  movements: sizes.map((variantId) => ({
    at,
    delta: 5,
    id: `receipt-${variantId}`,
    productId: 'sized',
    reason: 'RECEIPT',
    variantId,
  })),
  orders: [],
  products: [
    {
      active: true,
      category: 'Šrouby',
      createdAt: at,
      currentPriceMinor: 100,
      id: 'sized',
      lowStockThreshold: 0,
      name: 'DIN 933',
      priceHistory: [],
      sku: 'DIN933',
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
      updatedAt: at,
      variants: sizes.map((id) => ({ attributes: '', id, name: id, priceMinor: 100, sku: id })),
    },
  ],
});

it.effect('derives the stock of a product once, however many of its variants an order names', () =>
  Effect.gen(function* oneDerivation() {
    let read = 0;
    const movements = sized.movements.map((movement) => ({
      ...movement,
      get delta() {
        read += 1;
        return movement.delta;
      },
    }));
    const quoted = (count: number) =>
      run(
        { ...sized, movements },
        {
          _tag: 'PlaceStorefrontOrder',
          clientRequestId: 'sized-order',
          dryRun: true,
          lines: sizes
            .slice(0, count)
            .map((variantId) => ({ expectedUnitPriceMinor: 100, productId: 'sized', quantity: 2, variantId })),
          shippingMethod: 'OSOBNI_ODBER',
        },
        'sized',
      );
    const readBy = Effect.fn('StorefrontStockTest.readBy')(function* readBy(count: number) {
      read = 0;
      const { storefrontOrder } = yield* quoted(count);
      return { answer: storefrontOrder, read };
    });
    const one = yield* readBy(1);
    const all = yield* readBy(20);
    expect([one.answer?.outcome, all.answer?.outcome]).toEqual(['VALID', 'VALID']);
    expect(all.answer?.totalMinor).toBe(20 * (one.answer?.totalMinor ?? 0));
    // Both the lines and the check that no debit goes below zero read the ledger: never once per line.
    expect(all.read).toBe(one.read);
  }),
);

const akrosOrder = (current: MerchandiseState, command: ReturnType<typeof order>) =>
  evolveMerchandiseState(
    current,
    Schema.decodeUnknownSync(MerchandiseCommandSchema)({ pickupBranch: '001', ...command }),
    {
      actor,
      akrosStorefront: true,
      now: DateTime.makeUnsafe(at),
      resourceId: 'akros-test-order',
      tax: TEST_TAX,
    },
  );

it.effect('AKROS prices every ordered piece at the reached tier without reserving or releasing ERP stock', () =>
  Effect.gen(function* akrosBackorders() {
    const request = order(1000, 'akros-backorder-test');
    for (const current of [state, { ...state, movements: [] }]) {
      const quote = yield* akrosOrder(current, { ...request, dryRun: true });
      expect(quote.storefrontOrder).toMatchObject({ issues: [], outcome: 'VALID', totalMinor: 7260 });
      expect(quote.state).toBe(current);
      const placed = yield* akrosOrder(current, request);
      expect(placed.storefrontOrder).toMatchObject({ outcome: 'PLACED', totalMinor: 7260 });
      expect(placed.state.orders[0]?.lines).toMatchObject([{ quantity: 1000, unitPriceMinor: 6 }]);
      expect(placed.state.movements).toEqual(current.movements);
      const replay = yield* akrosOrder(placed.state, request);
      expect(replay.storefrontOrder?.outcome).toBe('REPLAYED');
      const cancelled = yield* run(
        replay.state,
        {
          _tag: 'ChangeOrderStatus',
          id: requireFixture(placed.storefrontOrder?.orderId),
          status: 'CANCELLED',
        },
        'akros-cancel',
      );
      expect(cancelled.state.movements).toEqual(current.movements);
    }
  }),
);

it.effect('AKROS still rejects untracked stock, withdrawn offers, invalid multiples and stale prices', () =>
  Effect.gen(function* akrosInvalidOffer() {
    const request = order(1000, 'akros-invalid-offer');
    const product = requireFixture(state.products[0]);
    const untracked = yield* akrosOrder({ ...state, products: [{ ...product, stockTracked: false }] }, request);
    expect(untracked.storefrontOrder?.issues[0]?.code).toBe('AVAILABILITY_UNKNOWN');
    const hidden = yield* akrosOrder({ ...state, products: [{ ...product, published: false }] }, request);
    expect(hidden.storefrontOrder?.issues[0]?.code).toBe('NOT_AVAILABLE');
    const invalid = yield* akrosOrder(state, order(1001, 'akros-off-step'));
    expect(invalid.storefrontOrder?.issues[0]?.code).toBe('PACKAGE_QUANTITY');
    const stale = yield* akrosOrder(state, {
      ...request,
      lines: [{ ...requireFixture(request.lines[0]), expectedUnitPriceMinor: 8 }],
    });
    expect(stale.storefrontOrder?.issues[0]?.code).toBe('PRICE_CHANGED');
  }),
);

it.effect(
  'AKROS validates an independent sales multiple and keeps the quantity tier on metal without a dealer discount',
  () =>
    Effect.gen(function* akrosStepsAndPrice() {
      const product = requireFixture(state.products[0]);
      const variant = requireFixture(product.variants?.[0]);
      const offer = {
        ...variant,
        catalogVariantId: 'metal-card',
        discountsExcluded: false,
        grossPriceMinor: 303,
        minimumQuantity: 30,
        orderQuantityMode: 'MINIMUM_MULTIPLE',
        packageQuantity: 500,
        priceMinor: 250,
        priceTiers: [{ minimumQuantity: 100, priceExcludingVatMinor: 110, priceMinor: 133 }],
        sku: '31001',
        sourceOrderMultiple: 20,
      } as const;
      const current = {
        ...state,
        products: [{ ...product, variants: [yield* Schema.decodeUnknownEffect(ProductVariantSchema)(offer)] }],
      };
      for (const [quantity, unitNet, valid] of [
        [30, 250, false],
        [40, 250, true],
        [41, 250, false],
        [100, 110, true],
      ] as const) {
        const request = order(quantity, `order-${String(quantity)}`);
        const result = yield* akrosOrder(current, {
          ...request,
          lines: [{ ...requireFixture(request.lines[0]), dealerDiscountBps: 1000, expectedUnitPriceMinor: unitNet }],
        });
        if (valid) {
          expect(result.state.orders[0]?.lines[0]).toMatchObject({ quantity, unitPriceMinor: unitNet });
          expect(result.state.orders[0]?.lines[0]?.dealerDiscount).toBeUndefined();
        } else {
          expect(result.storefrontOrder?.issues[0]?.code).toBe('PACKAGE_QUANTITY');
        }
      }
    }),
);
