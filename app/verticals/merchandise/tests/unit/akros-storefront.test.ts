import { Array as EffectArray, DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { MerchandiseStateSchema } from '../../shared/apis/records.ts';
import { SourceGroupIdSchema, VariantIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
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
const place = (quantity: number, expectedUnitPriceMinor: number, inputState = state, placedAt = at) =>
  evolveMerchandiseState(
    inputState,
    Schema.decodeUnknownSync(MerchandiseCommandSchema)({
      _tag: 'PlaceStorefrontOrder',
      clientRequestId: 'akros-unit-order',
      contact: { email: 'jan@example.invalid', name: 'Jan Novák' },
      deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Ukázková 1' },
      lines: [{ expectedUnitPriceMinor, productId: 'product-1', quantity, variantId: 'item-1' }],
      partyId: 'test-customer-party',
      shippingMethod: 'OSOBNI_ODBER',
    }),
    { actor, now: DateTime.makeUnsafe(placedAt), resourceId: 'order-1', tax: TEST_TAX },
  );

it.effect('numbers an order in the series of its Prague year and gives a retry after New Year its old number', () =>
  Effect.gen(function* ordersAcrossNewYear() {
    const earlier = { ...state, lastOrderNumbers: ['OBJ-2026-0125'] };
    const beforeMidnight = '2026-12-31T22:59:59.999Z';
    const midnight = '2026-12-31T23:00:00.000Z';

    const fresh = yield* place(100, 6, earlier, midnight);
    expect(fresh.storefrontOrder?.orderNumber).toBe('OBJ-2027-0001');
    const old = yield* place(100, 6, earlier, beforeMidnight);
    expect(old.storefrontOrder?.orderNumber).toBe('OBJ-2026-0126');
    const next = yield* place(100, 6, { ...state, lastOrderNumbers: ['OBJ-2026-0125', 'OBJ-2027-0001'] }, midnight);
    expect(next.storefrontOrder?.orderNumber).toBe('OBJ-2027-0002');

    const retried = yield* place(100, 6, old.state, midnight);
    expect(retried.storefrontOrder).toMatchObject({ orderNumber: 'OBJ-2026-0126', outcome: 'REPLAYED' });
    expect(retried.state.orders).toHaveLength(1);
  }),
);

const profile = {
  cuttingNetMinorPerCut: 3000,
  enabled: true,
  freeCutsPerBar: 1,
  kerfMm: 0,
  minimumLengthMm: 1000,
  productionLengthMm: 6000,
  stepMm: 1000,
} as const;

it.effect('requires a current count of allocated bars and keeps the normal order path', () =>
  Effect.gen(function* exactBarStock() {
    const product = requireFixture(state.products[0]);
    const variant = requireFixture(product.variants?.[0]);
    const variantId = requireFixture(variant.id);
    const second = VariantIdSchema.make('item-2');
    const secondProfile = { ...profile, cuttingNetMinorPerCut: 4000, kerfMm: 3, productionLengthMm: 4000 };
    const firstReceipt = requireFixture(state.movements[0]);
    const initial = {
      ...state,
      movements: [
        { ...firstReceipt, delta: 12 },
        { ...firstReceipt, delta: 4, variantId: second },
      ],
      products: [
        {
          ...product,
          unit: 'm',
          variants: [
            {
              ...variant,
              cutting: profile,
              minimumQuantity: 1,
              orderQuantityMode: 'MINIMUM_MULTIPLE',
              packageQuantity: 6,
              priceMinor: 3888,
              priceTiers: [],
              sku: '3trks021000006010',
              sourceUnit: 'm',
            },
            {
              ...variant,
              cutting: secondProfile,
              id: second,
              minimumQuantity: 1,
              orderQuantityMode: 'MINIMUM_MULTIPLE',
              packageQuantity: 4,
              priceMinor: 3888,
              priceTiers: [],
              sku: '3trks021000008010',
              sourceUnit: 'm',
            },
          ],
        },
      ],
    } satisfies typeof state;
    const decode = Schema.decodeUnknownEffect(MerchandiseCommandSchema, { onExcessProperty: 'error' });
    const quantity = { expectedUnitPriceMinor: 3888, productId: product.id, quantity: 6, variantId };
    const exact = {
      ...quantity,
      cut: { cutLengthMm: 2000, pieceCount: 3 },
      expectedCutGrossMinor: 3630,
      expectedCutMaterialNetMinor: 23_328,
      expectedCutProfile: profile,
    };
    const context = {
      actor,
      canConfirmWholeBars: true,
      cutToLengthEnabled: true,
      now: DateTime.makeUnsafe(at),
      resourceId: 'bar-stock-order',
      tax: TEST_TAX,
    };
    const evolve = (
      input: typeof state,
      command: typeof MerchandiseCommandSchema.Encoded,
      resourceId = context.resourceId,
    ) =>
      Effect.flatMap(decode(command), (decoded) => evolveMerchandiseState(input, decoded, { ...context, resourceId }));
    const order = {
      _tag: 'PlaceStorefrontOrder' as const,
      clientRequestId: 'bar-stock-order',
      contact: { email: 'preview@example.invalid', name: 'Preview Buyer' },
      deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Ukázková 1' },
      shippingMethod: 'OSOBNI_ODBER' as const,
    };
    const unavailable = yield* evolve(initial, { ...order, dryRun: true, lines: [exact] });
    expect(unavailable.storefrontOrder?.issues[0]?.code).toBe('AVAILABILITY_UNKNOWN');

    const count = {
      _tag: 'RecordStockMovement' as const,
      delta: 0,
      note: 'One whole bar physically allocated for cutting',
      productId: product.id,
      reason: 'ADJUSTMENT' as const,
      variantId,
      wholeBarCount: 1,
    };
    const overcountCommand = yield* decode({ ...count, wholeBarCount: 3 });
    const overcount = yield* evolveMerchandiseState(initial, overcountCommand, {
      ...context,
      resourceId: 'overcount',
    }).pipe(Effect.result);
    expect(Result.isFailure(overcount)).toBe(true);
    const wrongCompany = yield* evolveMerchandiseState(initial, yield* decode(count), {
      ...context,
      canConfirmWholeBars: false,
    }).pipe(Effect.result);
    expect(Result.isFailure(wrongCompany)).toBe(true);

    const confirmed = yield* evolve(initial, count, 'confirm-bar');
    const regular = yield* evolve(confirmed.state, { ...order, dryRun: true, lines: [quantity] });
    expect(regular.storefrontOrder?.outcome).toBe('VALID');
    const mixed = yield* evolve(confirmed.state, { ...order, dryRun: true, lines: [quantity, exact] });
    expect(mixed.storefrontOrder?.outcome).toBe('VALID');
    const exhausted = yield* evolve(confirmed.state, {
      ...order,
      dryRun: true,
      lines: [
        exact,
        {
          ...exact,
          cut: { cutLengthMm: 1000, pieceCount: 2 },
          expectedCutMaterialNetMinor: 7776,
          quantity: 2,
        },
      ],
    });
    expect(exhausted.storefrontOrder?.issues[0]?.code).toBe('INSUFFICIENT_STOCK');

    const confirmedBoth = yield* evolve(confirmed.state, { ...count, variantId: second }, 'confirm-second-diameter');
    const secondLine = {
      ...quantity,
      cut: { cutLengthMm: 1000, pieceCount: 2 },
      expectedCutGrossMinor: 4840,
      expectedCutMaterialNetMinor: 7776,
      expectedCutProfile: secondProfile,
      quantity: 2,
      variantId: second,
    };
    const multiVariant = yield* evolve(confirmedBoth.state, { ...order, lines: [exact, secondLine] });
    expect(multiVariant.storefrontOrder?.outcome).toBe('PLACED');
    expect(multiVariant.state.orders[0]?.lines).toMatchObject([
      { cut: { bars: 1, cutCount: 2, kerfMm: 0, productionLengthMm: 6000 }, variantId },
      { cut: { bars: 1, cutCount: 2, kerfMm: 3, productionLengthMm: 4000 }, variantId: second },
    ]);
    expect(multiVariant.state.movements.slice(-2)).toMatchObject([
      { delta: -6, variantId, wholeBarCount: 0, wholeBarLengthMm: 6000 },
      { delta: -4, variantId: second, wholeBarCount: 0, wholeBarLengthMm: 4000 },
    ]);
    const changedProfile = yield* evolve(confirmedBoth.state, {
      ...order,
      lines: [
        exact,
        {
          ...secondLine,
          expectedCutProfile: { ...secondProfile, kerfMm: 2 },
        },
      ],
    });
    expect(changedProfile.storefrontOrder?.issues[0]?.code).toBe('PRICE_CHANGED');
    const stale = yield* evolve(confirmed.state, {
      ...order,
      lines: [{ ...exact, expectedCutMaterialNetMinor: 23_329 }],
    });
    expect(stale.storefrontOrder?.issues[0]?.code).toBe('PRICE_CHANGED');

    const placed = yield* evolve(confirmed.state, { ...order, lines: [exact] });
    expect(placed.storefrontOrder?.totalMinor).toBe(31_857);
    expect(placed.state.movements.at(-1)).toMatchObject({ delta: -6, wholeBarCount: 0 });

    const placedOrder = requireFixture(placed.state.orders[0]);
    const confirmedOrder = yield* evolve(
      placed.state,
      {
        _tag: 'ChangeOrderStatus',
        id: placedOrder.id,
        status: 'CONFIRMED',
      },
      'confirm-order',
    );
    const cancelled = yield* evolve(
      confirmedOrder.state,
      {
        _tag: 'ChangeOrderStatus',
        id: placedOrder.id,
        status: 'CANCELLED',
      },
      'cancel-order',
    );
    expect(cancelled.state.orders[0]?.status).toBe('CANCELLED');
    expect(cancelled.state.movements).toEqual(placed.state.movements);

    const issue = yield* evolve(
      confirmed.state,
      {
        _tag: 'RecordStockMovement' as const,
        delta: -1,
        productId: product.id,
        reason: 'ISSUE',
        variantId,
      },
      'regular-stock-issue',
    );
    const needsRecount = yield* evolve(issue.state, { ...order, dryRun: true, lines: [exact] });
    expect(needsRecount.storefrontOrder?.issues[0]?.code).toBe('AVAILABILITY_UNKNOWN');
  }),
);

it.effect('prices and stores an exact pilot cut while debiting the whole bar once', () =>
  Effect.gen(function* cutPilot() {
    const product = requireFixture(state.products[0]);
    const variant = requireFixture(product.variants?.[0]);
    const input = {
      ...state,
      movements: [{ ...requireFixture(state.movements[0]), delta: 6 }],
      products: [
        {
          ...product,
          unit: 'm',
          variants: [
            {
              ...variant,
              minimumQuantity: 1,
              orderQuantityMode: 'MINIMUM_MULTIPLE',
              packageQuantity: 6,
              priceMinor: 10_000,
              priceTiers: [],
              sku: 'AKROS-CUT-PILOT-6M',
              sourceUnit: 'm',
            },
          ],
        },
      ],
    } satisfies typeof state;
    const decode = Schema.decodeUnknownEffect(MerchandiseCommandSchema, { onExcessProperty: 'error' });
    const cut = { cutLengthMm: 1000, pieceCount: 2 };
    const line = { cut, expectedUnitPriceMinor: 10_000, productId: product.id, quantity: 2, variantId: variant.id };
    const command = {
      _tag: 'PlaceStorefrontOrder',
      clientRequestId: 'akros-cut-unit-order',
      contact: { email: 'preview@example.invalid', name: 'Preview Buyer' },
      deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Ukázková 1' },
      lines: [line],
      shippingMethod: 'OSOBNI_ODBER',
    };
    const context = {
      actor,
      cutPilotEnabled: true,
      now: DateTime.makeUnsafe(at),
      resourceId: 'cut-order',
      tax: TEST_TAX,
    };
    const disabled = yield* evolveMerchandiseState(input, yield* decode({ ...command, dryRun: true }), {
      ...context,
      cutPilotEnabled: false,
    });
    expect(disabled.storefrontOrder?.outcome).toBe('REJECTED');
    const preview = (cutLengthMm: number, pieceCount: number, stock = 6) =>
      Effect.gen(function* previewCut() {
        return yield* evolveMerchandiseState(
          { ...input, movements: input.movements.map((movement) => ({ ...movement, delta: stock })) },
          yield* decode({
            ...command,
            dryRun: true,
            lines: [{ ...line, cut: { cutLengthMm, pieceCount }, quantity: (cutLengthMm * pieceCount) / 1000 }],
          }),
          context,
        );
      });
    expect((yield* preview(500, 1)).storefrontOrder?.outcome).toBe('REJECTED');
    expect((yield* preview(1500, 1)).storefrontOrder?.outcome).toBe('REJECTED');
    expect((yield* preview(2000, 2)).storefrontOrder).toMatchObject({
      lines: [{ cut: { bars: 1, billableCutCount: 1, cutCount: 2, cuttingGrossMinor: 3630 } }],
      outcome: 'VALID',
    });
    expect((yield* preview(2000, 3)).storefrontOrder).toMatchObject({
      lines: [{ cut: { bars: 1, billableCutCount: 1, cutCount: 2, cuttingGrossMinor: 3630, kerfMm: 0 } }],
      outcome: 'VALID',
      totalMinor: 76_230,
    });
    expect((yield* preview(2000, 4)).storefrontOrder).toMatchObject({
      issues: [{ code: 'INSUFFICIENT_STOCK' }],
      outcome: 'REJECTED',
    });
    expect((yield* preview(3000, 2)).storefrontOrder).toMatchObject({
      lines: [{ cut: { bars: 1, billableCutCount: 0, cutCount: 1, cuttingGrossMinor: 0 } }],
      outcome: 'VALID',
    });
    expect((yield* preview(1000, 1)).storefrontOrder).toMatchObject({
      lines: [{ cut: { bars: 1, billableCutCount: 0, cutCount: 1, cuttingGrossMinor: 0 } }],
      outcome: 'VALID',
    });
    expect((yield* preview(6000, 1)).storefrontOrder).toMatchObject({
      lines: [{ cut: { bars: 1, billableCutCount: 0, cutCount: 0, cuttingGrossMinor: 0 } }],
      outcome: 'VALID',
    });
    expect((yield* preview(2000, 4, 12)).storefrontOrder).toMatchObject({
      lines: [{ cut: { bars: 2, billableCutCount: 1, cutCount: 3, cuttingGrossMinor: 3630 } }],
      outcome: 'VALID',
    });
    const quote = yield* evolveMerchandiseState(input, yield* decode({ ...command, dryRun: true }), context);
    expect(quote.storefrontOrder).toMatchObject({ outcome: 'VALID', totalMinor: 27_830 });
    expect(quote.state.orders).toHaveLength(0);
    const stale = yield* evolveMerchandiseState(
      input,
      yield* decode({ ...command, lines: [{ ...line, expectedCutGrossMinor: 2420 }] }),
      context,
    );
    expect(stale.storefrontOrder?.issues[0]?.code).toBe('PRICE_CHANGED');
    expect(stale.state).toBe(input);
    const placedCommand = yield* decode({ ...command, lines: [{ ...line, expectedCutGrossMinor: 3630 }] });
    const placed = yield* evolveMerchandiseState(input, placedCommand, context);
    expect(placed.storefrontOrder).toMatchObject({ outcome: 'PLACED', totalMinor: 27_830 });
    expect(placed.state.orders[0]?.lines[0]).toMatchObject({
      cut: { ...cut, bars: 1, billableCutCount: 1, cutCount: 2, cuttingGrossMinor: 3630, cuttingVatMinor: 630 },
      quantity: 2,
    });
    expect(placed.state.movements.at(-1)?.delta).toBe(-6);
    const replay = yield* evolveMerchandiseState(placed.state, placedCommand, context);
    expect(replay.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(replay.state.movements).toEqual(placed.state.movements);
    const sold = yield* evolveMerchandiseState(
      placed.state,
      yield* decode({ ...command, clientRequestId: 'other-order', dryRun: true }),
      context,
    );
    expect(sold.storefrontOrder?.outcome).toBe('REJECTED');
  }),
);

it.effect('accepts minimum multiples while retaining physical packaging and rejects off-step orders', () =>
  Effect.gen(function* minimumMultipleOrders() {
    const configured = {
      ...state,
      products: state.products.map((product) => ({
        ...product,
        variants: (product.variants ?? []).map((variant) => ({
          ...variant,
          minimumQuantity: 10,
          orderQuantityMode: 'MINIMUM_MULTIPLE' as const,
          packageQuantity: 200,
        })),
      })),
    };
    for (const quantity of [10, 40, 200]) {
      const result = yield* place(quantity, quantity >= 100 ? 6 : 8, configured);
      expect(result.storefrontOrder?.outcome).toBe('PLACED');
      expect(result.state.orders[0]?.lines[0]?.quantity).toBe(quantity);
      expect(result.state.products[0]?.variants?.[0]?.packageQuantity).toBe(200);
    }
    const invalid = yield* place(15, 8, configured);
    expect(invalid.storefrontOrder?.issues[0]?.code).toBe('PACKAGE_QUANTITY');
    expect(invalid.state.orders).toHaveLength(0);
  }),
);

it('retains exact source gross price, tiers and minimum in the read projection', () => {
  const record = recordOf(EffectArray.getUnsafe(state.products, 0), state.movements).variantRecords?.[0];
  expect(record?.grossPriceMinor).toBe(10);
  expect(record?.priceTiers?.[1]?.priceMinor).toBe(7);
  expect(record?.minimumQuantity).toBe(10);
  expect(record?.sourceId).toBe('1');
});
it.effect('enforces minimum and package quantities without persisting rejected orders', () =>
  Effect.gen(function* merchandiseScenario1() {
    const minimum = yield* place(5, 8);
    expect(minimum.storefrontOrder?.issues[0]?.code).toBe('MINIMUM_QUANTITY');
    expect(minimum.state.orders).toHaveLength(0);
    const packaging = yield* place(11, 8);
    expect(packaging.storefrontOrder?.issues[0]?.code).toBe('PACKAGE_QUANTITY');
    expect(packaging.state.orders).toHaveLength(0);
  }),
);
it.effect('returns the exact current gross tier and snapshots the tier on placement', () =>
  Effect.gen(function* merchandiseScenario2() {
    const changed = yield* place(100, 8);
    expect(changed.storefrontOrder?.issues[0]?.code).toBe('PRICE_CHANGED');
    expect(changed.storefrontOrder?.issues[0]?.currentUnitPriceMinor).toBe(6);
    const placed = yield* place(100, 6);
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    expect(placed.state.orders[0]?.lines[0]?.unitPriceMinor).toBe(6);
    // Net first: 100 × 0,06 = 6,00 net + 21 % = 7,26 (the 0,07 gross unit × 100 gave 7,00).
    expect(placed.state.orders[0]?.totalMinor).toBe(726);
    expect(placed.state.movements).toHaveLength(state.movements.length + 1);
    expect(placed.state.movements.at(-1)?.delta).toBe(-100);
  }),
);
it.effect('staff price edits update live tier prices without losing source metadata', () =>
  Effect.gen(function* merchandiseScenario4() {
    const changed = yield* evolveMerchandiseState(
      state,
      yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)({
        _tag: 'ChangePrice',
        id: 'product-1',
        priceMinor: 16,
        variantId: 'item-1',
      }),
      { actor, now: DateTime.makeUnsafe(at), resourceId: 'price-1', tax: TEST_TAX },
    );
    const variant = recordOf(EffectArray.getUnsafe(changed.state.products, 0), changed.state.movements)
      .variantRecords?.[0];
    expect(variant?.grossPriceMinor).toBe(19);
    expect(variant?.priceTiers?.[1]?.priceMinor).toBe(13);
    expect(variant?.sourceId).toBe('1');
  }),
);

it.effect('UpdateProduct applies supplied variant tiers including an empty replacement to actual order pricing', () =>
  Effect.gen(function* explicitVariantTiers() {
    for (const priceMinor of [8, 16]) {
      const replacement = [
        { minimumQuantity: 1, priceExcludingVatMinor: priceMinor, priceMinor: priceMinor === 8 ? 10 : 19 },
        { minimumQuantity: 100, priceExcludingVatMinor: priceMinor - 1, priceMinor: priceMinor === 8 ? 8 : 17 },
      ];
      for (const priceTiers of [replacement, []]) {
        const variant = requireFixture(requireFixture(EffectArray.getUnsafe(state.products, 0).variants)[0]);
        const changed = yield* evolveMerchandiseState(
          state,
          yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)({
            _tag: 'UpdateProduct',
            id: 'product-1',
            patch: { variants: [{ ...variant, priceMinor, priceTiers }] },
          }),
          { actor, now: DateTime.makeUnsafe(at), resourceId: 'replace-tiers', tax: TEST_TAX },
        );
        expect(changed.state.products[0]?.variants?.[0]?.priceTiers).toEqual(priceTiers);
        const expectedPrice = priceTiers.at(-1)?.priceExcludingVatMinor ?? priceMinor;
        const placed = yield* place(100, expectedPrice, changed.state);
        expect(placed.storefrontOrder?.outcome).toBe('PLACED');
        expect(placed.state.orders[0]?.lines[0]?.unitPriceMinor).toBe(expectedPrice);
      }
    }
  }),
);

it.effect('UpdateProduct retains and reprices variant tiers only when no replacement is supplied', () =>
  Effect.gen(function* retainedVariantTiers() {
    const { priceTiers: previousTiers, ...variant } = requireFixture(
      requireFixture(EffectArray.getUnsafe(state.products, 0).variants)[0],
    );
    for (const priceMinor of [8, 16]) {
      const changed = yield* evolveMerchandiseState(
        state,
        yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)({
          _tag: 'UpdateProduct',
          id: 'product-1',
          patch: { variants: [{ ...variant, priceMinor }] },
        }),
        { actor, now: DateTime.makeUnsafe(at), resourceId: 'retain-tiers', tax: TEST_TAX },
      );
      const tiers = changed.state.products[0]?.variants?.[0]?.priceTiers;
      if (priceMinor === 8) {
        expect(tiers).toEqual(previousTiers);
      } else {
        expect(tiers?.map((tier) => tier.minimumQuantity)).toEqual([1, 100]);
        expect(tiers?.[1]?.priceMinor).toBe(13);
      }
      const placed = yield* place(100, priceMinor === 8 ? 6 : 12, changed.state);
      expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    }
  }),
);

it.effect('first seeded variant edit snapshots its existing price through both staff commands', () =>
  Effect.gen(function* merchandiseScenario5() {
    for (const command of [
      { _tag: 'ChangePrice', id: 'product-1', priceMinor: 9, variantId: 'item-1' },
      {
        _tag: 'UpdateProduct',
        id: 'product-1',
        patch: {
          variants: [{ ...requireFixture(EffectArray.getUnsafe(state.products, 0).variants)[0], priceMinor: 9 }],
        },
      },
    ]) {
      const changed = yield* evolveMerchandiseState(
        state,
        yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)(command),
        { actor, now: DateTime.makeUnsafe(at), resourceId: 'first-price', tax: TEST_TAX },
      );
      const history = recordOf(EffectArray.getUnsafe(changed.state.products, 0), changed.state.movements)
        .variantRecords?.[0]?.priceHistory;
      expect(history).toHaveLength(1);
      expect(history?.[0]?.previousPriceMinor).toBe(8);
      expect(history?.[0]?.priceMinor).toBe(9);
    }
  }),
);

it.effect('AKROS pickup retains company identity when editing shipping and persisting history', () =>
  Effect.gen(function* merchandiseScenario6() {
    const placed = yield* place(10, 8);
    for (const akros of [true, false]) {
      const scoped = {
        ...placed.state,
        products: placed.state.products.map((product) => {
          if (akros) {
            return { ...product, sourceGroupId: Schema.decodeSync(SourceGroupIdSchema)('source-1') };
          }
          return { ...product };
        }),
      };
      const edited = yield* evolveMerchandiseState(
        scoped,
        yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)({
          _tag: 'EditOrder',
          id: EffectArray.getUnsafe(placed.state.orders, 0).id,
          shipping: { method: 'OSOBNI_ODBER', priceMinor: 1000 },
        }),
        // Persistence supplies the company's e-shop brand; only an imported source catalog names pickup with it.
        { actor, now: DateTime.makeUnsafe(at), resourceId: 'shipping-edit', storefrontBrand: 'AKROS', tax: TEST_TAX },
      );
      const order = EffectArray.getUnsafe(edited.state.orders, 0);
      const company = akros ? 'Osobní odběr – AKROS' : 'Osobní odběr';
      expect(order.shipping?.label).toContain(company);
      expect(order.history?.at(-1)?.after).toContain(company);
      if (akros) {
        expect(order.history?.at(-1)?.after).not.toContain('Kavárna');
      }
    }
  }),
);
