import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProductVariantSchema } from '@app/merchandise-storefront-contracts/merchandise-model';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

// The ERP's quantity tiers of the base price table reach the shop through UpsertSourceProduct: the whole line's
// quantity selects one net unit price (ABRA's "N. prodejní cena" by quantity), with the base price below the first
// break. The ERP owns the tiers: a staff edit keeps them, and a client value is ignored.

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const now = DateTime.makeUnsafe('2026-12-19T01:00:00Z');
const later = DateTime.makeUnsafe('2026-12-19T02:00:00Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };
const productId = 'symmy-catalog-product-1';
const sku = 'SYMMY-TIERS-1';
const tiers = [
  { minimumQuantity: 100, priceNetMinor: 50 },
  { minimumQuantity: 500, priceNetMinor: 20 },
];
const sourceVariant = {
  catalogVariantId: 'catalog-variant-1',
  priceNetMinor: 100,
  sku,
  stockOnHand: 10_000,
};
const source = {
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product-1',
  erpCode: 'AKROS-TIERS-1',
  lifecycle: 'ACTIVE',
  name: 'Tiered screw',
  sourceRecordId: 'product:erpId:AKROS-TIERS-1',
  sourceUpdatedAt: '2026-12-19T01:00:00Z',
  variants: [{ ...sourceVariant, priceTiers: tiers }],
} as const;
const apply = (
  state: MerchandiseState,
  command: typeof MerchandiseCommandSchema.Encoded,
  resourceId: string,
  at = now,
) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), {
    actor,
    now: at,
    resourceId,
    tax: TEST_TAX,
  });
const order = (
  quantity: number,
  expectedUnitPriceMinor: number,
  clientRequestId: string,
  variantId?: string,
): typeof MerchandiseCommandSchema.Encoded => ({
  _tag: 'PlaceStorefrontOrder',
  clientRequestId,
  contact: { email: 'orders@example.test', name: 'Tiered customer' },
  deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
  lines: [
    variantId === undefined
      ? { expectedUnitPriceMinor, productId, quantity }
      : { expectedUnitPriceMinor, productId, quantity, variantId },
  ],
  shippingMethod: 'PPL',
});
const issueCodes = (result: Effect.Success<ReturnType<typeof apply>>) =>
  result.storefrontOrder?.issues.map(({ code }) => code);

it.effect(
  'ERP tiers are stored in exact haléře with their VAT gross, and the whole line takes the break it reaches',
  () =>
    Effect.gen(function* wholeLineTier() {
      const imported = yield* apply(empty, source, 'import');
      expect(imported.state.products[0]).toMatchObject({
        currentPriceMinor: 100,
        grossPriceMinor: 121,
        priceTiers: [
          { minimumQuantity: 100, priceExcludingVatMinor: 50, priceMinor: 61 },
          { minimumQuantity: 500, priceExcludingVatMinor: 20, priceMinor: 24 },
        ],
        sourcePriceTiers: true,
      });

      // 99 pieces stay at the base 1,00 Kč; 100 and 500 take the 0,50 and 0,20 Kč break for the whole line.
      for (const [quantity, unitNet, lineNet] of [
        [99, 100, 9900],
        [100, 50, 5000],
        [500, 20, 10_000],
      ] as const) {
        const placed = yield* apply(
          imported.state,
          order(quantity, unitNet, `order-${String(quantity)}`),
          `o-${String(quantity)}`,
        );
        expect(placed.storefrontOrder?.outcome).toBe('PLACED');
        const [line] = placed.state.orders.at(-1)?.lines ?? [];
        expect(line).toMatchObject({ quantity, sku, unitPriceMinor: unitNet });
        expect((line?.quantity ?? 0) * (line?.unitPriceMinor ?? 0)).toBe(lineNet);
      }

      // The recap's unit net is the order's unit net: a stale base price is refused with the tier price it now reaches.
      const stale = yield* apply(imported.state, order(100, 100, 'stale-100'), 'stale');
      expect(stale.storefrontOrder?.outcome).toBe('REJECTED');
      expect(stale.storefrontOrder?.issues[0]).toMatchObject({
        code: 'PRICE_CHANGED',
        currentUnitPriceMinor: 50,
        expectedUnitPriceMinor: 100,
      });

      // Staff orders charge the same tier price and show it on the stored line.
      const staff = yield* apply(
        imported.state,
        { _tag: 'CreateOrder', id: 'staff-tiered', lines: [{ productId, quantity: 500 }], partyId: 'party-1' },
        'staff-order',
      );
      expect(staff.state.orders.at(-1)?.lines[0]).toMatchObject({ quantity: 500, sku, unitPriceMinor: 20 });
    }),
);

it.effect('a tier works with an ERP order multiple and with a pack plus loose pieces', () =>
  Effect.gen(function* tierWithOrderRules() {
    const multiple = yield* apply(
      empty,
      { ...source, variants: [{ ...sourceVariant, orderMultiple: 10, priceTiers: tiers }] },
      'multiple',
    );
    const twentyPacks = yield* apply(multiple.state, order(99, 100, 'not-a-multiple'), 'not-multiple');
    expect(issueCodes(twentyPacks)).toEqual(['PACKAGE_QUANTITY']);
    // 110 pieces are a multiple of 10 and reach the 100-piece tier: the whole line is 0,50 Kč each.
    const tieredMultiple = yield* apply(multiple.state, order(110, 50, 'tiered-multiple'), 'tiered-multiple');
    expect(tieredMultiple.storefrontOrder?.outcome).toBe('PLACED');
    expect(tieredMultiple.state.orders.at(-1)?.lines[0]).toMatchObject({ quantity: 110, unitPriceMinor: 50 });

    const packed = yield* apply(
      empty,
      { ...source, variants: [{ ...sourceVariant, packageQuantity: 100, priceTiers: tiers }] },
      'packed',
    );
    // 2 packs + 3 loose pieces = 203, one line at the 100-piece tier (0,50 Kč each), never two prices.
    const twoPacksThree = yield* apply(packed.state, order(203, 50, 'two-packs-three'), 'two-packs-three');
    expect(twoPacksThree.storefrontOrder?.outcome).toBe('PLACED');
    expect(twoPacksThree.state.orders.at(-1)?.lines[0]).toMatchObject({ quantity: 203, unitPriceMinor: 50 });
    expect((twoPacksThree.state.orders.at(-1)?.lines[0]?.quantity ?? 0) * 50).toBe(10_150);
    const loose = yield* apply(packed.state, order(3, 100, 'three-loose'), 'three-loose');
    expect(loose.storefrontOrder?.outcome).toBe('PLACED');
    expect(loose.state.orders.at(-1)?.lines[0]).toMatchObject({ quantity: 3, unitPriceMinor: 100 });
  }),
);

it.effect(
  'the ERP owns the tiers: a staff edit keeps them, a client value is ignored, and a stated empty list clears them',
  () =>
    Effect.gen(function* ownership() {
      const imported = yield* apply(empty, source, 'import');
      const replay = yield* apply(imported.state, source, 'replay', later);
      expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');

      const staff = yield* apply(
        imported.state,
        {
          _tag: 'UpdateProduct',
          id: productId,
          patch: {
            priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 1, priceMinor: 2 }],
            seoTitle: 'Staff title',
          },
        },
        'staff-edit',
        later,
      );
      expect(staff.state.products[0]).toMatchObject({
        priceTiers: [
          { minimumQuantity: 100, priceExcludingVatMinor: 50, priceMinor: 61 },
          { minimumQuantity: 500, priceExcludingVatMinor: 20, priceMinor: 24 },
        ],
        seoTitle: 'Staff title',
        sourcePriceTiers: true,
      });

      const changed = yield* apply(
        imported.state,
        {
          ...source,
          variants: [
            {
              ...sourceVariant,
              priceTiers: [
                { minimumQuantity: 50, priceNetMinor: 60 },
                { minimumQuantity: 200, priceNetMinor: 30 },
              ],
            },
          ],
        },
        'changed',
        later,
      );
      expect(changed.sourceUpsert?.outcome).toBe('UPDATED');
      expect(changed.state.products[0]?.priceTiers).toEqual([
        { minimumQuantity: 50, priceExcludingVatMinor: 60, priceMinor: 73 },
        { minimumQuantity: 200, priceExcludingVatMinor: 30, priceMinor: 36 },
      ]);

      // The ERP stating no breaks removes them; a replay of that same price table changes nothing.
      const cleared = yield* apply(
        changed.state,
        { ...source, variants: [{ ...sourceVariant, priceTiers: [] }] },
        'cleared',
        later,
      );
      expect(cleared.sourceUpsert?.outcome).toBe('UPDATED');
      expect(cleared.state.products[0]?.priceTiers).toBeUndefined();
      expect(cleared.state.products[0]?.sourcePriceTiers).toBe(true);
      const clearedReplay = yield* apply(
        cleared.state,
        { ...source, variants: [{ ...sourceVariant, priceTiers: [] }] },
        'cleared-replay',
        later,
      );
      expect(clearedReplay.sourceUpsert?.outcome).toBe('UNCHANGED');
      // Without a tier the base price is charged.
      const baseAgain = yield* apply(cleared.state, order(500, 100, 'base-again'), 'base-again');
      expect(baseAgain.storefrontOrder?.outcome).toBe('PLACED');
      expect(baseAgain.state.orders.at(-1)?.lines[0]).toMatchObject({ quantity: 500, unitPriceMinor: 100 });
    }),
);

it.effect('each variant of a product with several keeps its own ERP tiers through a staff variant edit', () =>
  Effect.gen(function* variantTiers() {
    const command = {
      ...source,
      variants: [
        { ...sourceVariant, priceTiers: tiers },
        { catalogVariantId: 'catalog-variant-2', priceNetMinor: 200, sku: 'SYMMY-TIERS-2', stockOnHand: 10_000 },
      ],
    };
    const imported = yield* apply(empty, command, 'variants');
    const [first, second] = imported.state.products[0]?.variants ?? [];
    expect(first).toMatchObject({
      priceTiers: [
        { minimumQuantity: 100, priceExcludingVatMinor: 50, priceMinor: 61 },
        { minimumQuantity: 500, priceExcludingVatMinor: 20, priceMinor: 24 },
      ],
      sourcePriceTiers: true,
    });
    expect(second?.sourcePriceTiers).toBeUndefined();
    const variants = (imported.state.products[0]?.variants ?? []).map((variant, index) => ({
      ...variant,
      priceTiers:
        index === 0
          ? [{ minimumQuantity: 1, priceExcludingVatMinor: 1, priceMinor: 2 }]
          : [{ minimumQuantity: 10, priceExcludingVatMinor: 150, priceMinor: 182 }],
      sourcePriceTiers: true as const,
    }));
    const edited = yield* apply(
      imported.state,
      {
        _tag: 'UpdateProduct',
        id: productId,
        patch: { variants: yield* Schema.encodeEffect(Schema.Array(ProductVariantSchema))(variants) },
      },
      'staff-variants',
      later,
    );
    const [keptFirst, keptSecond] = edited.state.products[0]?.variants ?? [];
    expect(keptFirst).toMatchObject({
      priceTiers: [
        { minimumQuantity: 100, priceExcludingVatMinor: 50, priceMinor: 61 },
        { minimumQuantity: 500, priceExcludingVatMinor: 20, priceMinor: 24 },
      ],
      sourcePriceTiers: true,
    });
    expect(keptSecond?.priceTiers).toEqual([{ minimumQuantity: 10, priceExcludingVatMinor: 150, priceMinor: 182 }]);
    expect(keptSecond?.sourcePriceTiers).toBeUndefined();
  }),
);

const akrosTiered = {
  ...sourceVariant,
  discountsExcluded: false,
  minimumQuantity: 1,
  orderMultiple: 1,
  priceNetMinor: 200,
  priceTiers: [
    { minimumQuantity: 100, priceNetMinor: 150 },
    { minimumQuantity: 500, priceNetMinor: 110 },
  ],
  stockOnHand: 500,
};

it.effect(
  'prices every piece across both AKROS breaks, including the backorder, with VAT rounded on the whole line',
  () =>
    Effect.gen(function* akrosBoundaries() {
      const imported = yield* apply(empty, { ...source, variants: [akrosTiered] }, 'import');
      for (const [quantity, unitNet, gross] of [
        [99, 200, 23_958],
        [100, 150, 18_150],
        [101, 150, 18_332],
        [450, 150, 81_675],
        [499, 150, 90_569],
        [500, 110, 66_550],
        [501, 110, 66_683],
      ] as const) {
        const command = {
          ...order(quantity, unitNet, `akros-qty-${String(quantity)}`),
          pickupBranch: '011',
          shippingMethod: 'OSOBNI_ODBER',
        };
        const result = yield* evolveMerchandiseState(
          imported.state,
          yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)(command),
          { actor, akrosStorefront: true, now, resourceId: 'akros-quantity-order', tax: TEST_TAX },
        );
        expect(result.storefrontOrder).toMatchObject({ outcome: 'PLACED', totalMinor: gross });
        expect(result.state.orders[0]?.lines).toMatchObject([{ quantity, unitPriceMinor: unitNet }]);
        expect(result.state.movements).toEqual(imported.state.movements);
      }
    }),
);

it.effect('applies one eligible percentage after an AKROS break or an explicitly assigned best price', () =>
  Effect.gen(function* akrosCustomerDiscount() {
    const imported = yield* apply(empty, { ...source, variants: [akrosTiered] }, 'import');
    const assigned = {
      catalogVariantId: sourceVariant.catalogVariantId,
      netMinor: 110,
      priceGroupId: 'erp-best-price',
    };
    for (const [quantity, gross] of [
      [500, 59_895],
      [100, 11_979],
    ] as const) {
      const line = { dealerDiscountBps: 1000, expectedUnitPriceMinor: 99, productId, quantity };
      const request = {
        ...order(quantity, 99, `customer-${String(quantity)}`),
        customerAccountId: 'test-customer',
        lines: [quantity === 100 ? { ...line, customerGroupPrice: assigned } : line],
        pickupBranch: '011',
        shippingMethod: 'OSOBNI_ODBER',
      };
      const result = yield* evolveMerchandiseState(
        imported.state,
        yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)(request),
        { actor, akrosStorefront: true, now, resourceId: 'akros-customer-price', tax: TEST_TAX },
      );
      expect(result.storefrontOrder).toMatchObject({ outcome: 'PLACED', totalMinor: gross });
      expect(result.state.orders[0]?.lines).toMatchObject([
        { dealerDiscount: { baseNetMinor: 110, bps: 1000 }, quantity, unitPriceMinor: 99 },
      ]);
    }
  }),
);

it.effect(
  'AKROS enforces the discounted goods minimum before and after the recap, independently of VAT, freight and COD',
  () =>
    Effect.gen(function* akrosMinimum() {
      for (const [price, discount, accepted] of [
        [4999, 0, false],
        [5000, 0, true],
        [5001, 0, true],
        [5000, 1000, false],
      ] as const) {
        const imported = yield* apply(
          empty,
          { ...source, variants: [{ ...sourceVariant, discountsExcluded: false, priceNetMinor: price }] },
          'import',
        );
        const line = { expectedUnitPriceMinor: discount === 0 ? price : 4500, productId, quantity: 1 };
        for (const dryRun of [true, false]) {
          const request = {
            ...order(1, price, 'akros-minimum-test'),
            _tag: 'PlaceStorefrontOrder',
            dryRun,
            lines: [discount === 0 ? line : { ...line, dealerDiscountBps: discount }],
            paymentMethod: 'CASH_ON_DELIVERY',
            shippingMethod: 'PPL',
          };
          const result = yield* evolveMerchandiseState(
            imported.state,
            yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)(request),
            {
              actor,
              akrosStorefront: true,
              now,
              resourceId: 'akros-minimum-order',
              tax: TEST_TAX,
            },
          );
          if (accepted) {
            expect(result.storefrontOrder?.outcome).toBe(dryRun ? 'VALID' : 'PLACED');
          } else {
            expect(result.storefrontOrder?.outcome).toBe('REJECTED');
            expect(result.storefrontOrder?.issues).toMatchObject([
              { code: 'MINIMUM_QUANTITY', message: expect.stringContaining('50') },
            ]);
            expect(result.storefrontOrder?.issues[0]?.productId).toBeUndefined();
            expect(result.state).toBe(imported.state);
          }
        }
      }
    }),
);
