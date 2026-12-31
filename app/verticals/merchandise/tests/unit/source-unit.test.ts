import { Array as EffectArray, DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProductRecordSchema, ProductVariantSchema } from '@app/merchandise-storefront-contracts/merchandise-model';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { stockLevelsOf, toProductRecord } from '../../src/services/stock-levels.ts';
import { toStorefrontProduct } from '../../src/services/storefront-catalog.ts';
import { TEST_PRICING, TEST_TAX } from '../support/tax-fixtures.ts';

// The ERP (Abra's main unit code of a card, mapped to the shop unit by Symmy) owns the unit once it sends one: a staff
// edit cannot change it, and a storefront unit staff set (`sourceUnit`, read first by the storefront) stands aside.

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const now = DateTime.makeUnsafe('2026-12-18T01:00:00Z');
const later = DateTime.makeUnsafe('2026-12-18T02:00:00Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };
const sourceVariant = {
  catalogVariantId: 'catalog-variant-1',
  priceNetMinor: 185,
  sku: '10056200030000',
  stockOnHand: 500,
};
const source = {
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product-1',
  erpCode: 'N490000101',
  lifecycle: 'ACTIVE',
  name: 'Cable by the metre',
  sourceRecordId: 'product:erpId:N490000101',
  sourceUpdatedAt: '2026-12-18T01:00:00Z',
  variants: [{ ...sourceVariant, unit: 'm' }],
} as const;
const productId = 'symmy-catalog-product-1';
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

it.effect('an ERP unit sets the product unit, the ERP owns it, and a staff edit keeps it', () =>
  Effect.gen(function* erpUnitOwned() {
    const imported = yield* apply(empty, source, 'import');
    expect(imported.state.products[0]).toMatchObject({ sourceUnitOwned: true, unit: 'm' });
    const edited = yield* apply(
      imported.state,
      {
        _tag: 'UpdateProduct',
        id: productId,
        patch: { seoTitle: 'Staff title', unit: 'ks' },
      },
      'staff-unit',
      later,
    );
    expect(edited.state.products[0]).toMatchObject({ seoTitle: 'Staff title', sourceUnitOwned: true, unit: 'm' });
  }),
);

it.effect(
  'the ERP unit replaces a storefront unit staff set, and a replay with the unit left out keeps the ERP unit',
  () =>
    Effect.gen(function* erpUnitReplacesShopUnit() {
      const imported = yield* apply(empty, { ...source, variants: [{ ...sourceVariant }] }, 'import');
      expect(imported.state.products[0]?.sourceUnitOwned).toBeUndefined();
      const staffUnit = yield* apply(
        imported.state,
        { _tag: 'UpdateProduct', id: productId, patch: { sourceUnit: 'bal' } },
        'staff-shop-unit',
        later,
      );
      expect(staffUnit.state.products[0]?.sourceUnit).toBe('bal');
      const withUnit = yield* apply(staffUnit.state, source, 'erp-unit', later);
      expect(withUnit.sourceUpsert?.outcome).toBe('UPDATED');
      expect(withUnit.state.products[0]).toMatchObject({ sourceUnitOwned: true, unit: 'm' });
      expect(withUnit.state.products[0]?.sourceUnit).toBeUndefined();
      const replay = yield* apply(withUnit.state, { ...source, variants: [{ ...sourceVariant }] }, 'replay', later);
      expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
      expect(replay.state.products[0]).toMatchObject({ sourceUnitOwned: true, unit: 'm' });
    }),
);

it.effect('a changed ERP unit is an update, and a staff storefront unit cannot hide it', () =>
  Effect.gen(function* erpUnitChange() {
    const imported = yield* apply(empty, source, 'import');
    const changed = yield* apply(
      imported.state,
      { ...source, variants: [{ ...sourceVariant, unit: 'kg' }] },
      'kg',
      later,
    );
    expect(changed.sourceUpsert?.outcome).toBe('UPDATED');
    expect(changed.state.products[0]).toMatchObject({ sourceUnitOwned: true, unit: 'kg' });
    const staffShopUnit = yield* apply(
      changed.state,
      { _tag: 'UpdateProduct', id: productId, patch: { sourceUnit: 'ks' } },
      'staff-shop',
      later,
    );
    expect(staffShopUnit.state.products[0]?.sourceUnit).toBeUndefined();
    expect(staffShopUnit.state.products[0]?.unit).toBe('kg');
  }),
);

it.effect(
  'each variant of a product with several keeps the unit the ERP sent for it through a staff variant edit',
  () =>
    Effect.gen(function* variantUnit() {
      const command = {
        ...source,
        variants: [
          { ...sourceVariant, unit: 'bal' },
          { catalogVariantId: 'catalog-variant-2', priceNetMinor: 185, sku: '10799100060012', stockOnHand: 500 },
        ],
      };
      const imported = yield* apply(empty, command, 'import');
      const [first, second] = imported.state.products[0]?.variants ?? [];
      expect(first).toMatchObject({ sourceUnitOwned: true, unit: 'bal' });
      expect(second?.sourceUnitOwned).toBeUndefined();
      const variants = (imported.state.products[0]?.variants ?? []).map((variant) => ({
        ...variant,
        sourceUnit: 'ks',
        unit: 'ks',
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
      expect(keptFirst).toMatchObject({ sourceUnitOwned: true, unit: 'bal' });
      expect(keptFirst?.sourceUnit).toBeUndefined();
      expect(keptSecond).toMatchObject({ sourceUnit: 'ks', unit: 'ks' });
      // The storefront reads the variant's unit: the ERP's bal, with no storefront unit left to hide it.
      const [product] = edited.state.products;
      const storefront =
        product === undefined
          ? undefined
          : toProductRecord(
              product,
              stockLevelsOf(edited.state.movements, product.id),
              TEST_PRICING.rates,
              TEST_PRICING.held,
            );
      expect(storefront?.variantRecords?.map(({ sourceUnit, unit }) => [unit, sourceUnit])).toEqual([
        ['bal', undefined],
        ['ks', 'ks'],
      ]);
    }),
);

it.effect('a Symmy variant with an ERP unit and tiers passes strict staff and storefront detail reads', () =>
  Effect.gen(function* variantDetail() {
    const imported = yield* apply(
      empty,
      {
        ...source,
        variants: [
          { ...sourceVariant, priceTiers: [{ minimumQuantity: 100, priceNetMinor: 150 }], unit: 'bal' },
          { ...sourceVariant, catalogVariantId: 'catalog-variant-2', sku: '10799100060012' },
        ],
      },
      'import',
    );
    const product = EffectArray.getUnsafe(imported.state.products, 0);
    const record = toProductRecord(
      product,
      stockLevelsOf(imported.state.movements, product.id),
      TEST_PRICING.rates,
      TEST_PRICING.held,
    );
    const read = Schema.decodeUnknownEffect(Schema.toType(ProductRecordSchema), { onExcessProperty: 'error' });
    const detail = yield* read(toStorefrontProduct(record, 'full'));
    expect(detail.variantRecords?.[0]).toMatchObject({
      catalogVariantId: sourceVariant.catalogVariantId,
      priceTiers: [{ minimumQuantity: 100, priceExcludingVatMinor: 150 }],
      unit: 'bal',
    });
    const staff = yield* read(record);
    expect(staff.variants?.[0]).toMatchObject({ sourcePriceTiers: true, sourceUnitOwned: true });
  }),
);

const order = (quantity: number): typeof MerchandiseCommandSchema.Encoded => ({
  _tag: 'PlaceStorefrontOrder',
  clientRequestId: `unit-order-${String(quantity)}`,
  contact: { email: 'orders@example.test', name: 'Example contact' },
  deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
  lines: [{ expectedUnitPriceMinor: 185, productId, quantity }],
  shippingMethod: 'PPL',
});

it.effect('an ERP metre is ordered in decimals and the order line keeps the ERP unit', () =>
  Effect.gen(function* decimalMetres() {
    const imported = yield* apply(
      empty,
      { ...source, variants: [{ ...sourceVariant, stockOnHand: 12.5, unit: 'm' }] },
      'import',
    );
    const product = EffectArray.getUnsafe(imported.state.products, 0);
    const record = toProductRecord(
      product,
      stockLevelsOf(imported.state.movements, product.id),
      TEST_PRICING.rates,
      TEST_PRICING.held,
    );
    expect(record).toMatchObject({ stockOnHand: 12.5, unit: 'm' });
    expect(toStorefrontProduct(record, 'full')).toMatchObject({ stockOnHand: 12.5, unit: 'm' });
    const placed = yield* apply(imported.state, order(2.5), 'order-metres');
    expect(placed.storefrontOrder?.outcome).toBe('PLACED');
    expect(placed.state.orders[0]?.lines[0]).toMatchObject({ quantity: 2.5, unit: 'm' });
  }),
);

it.effect('sheets and rolls are whole, measured stock can be ordered in fractions', () =>
  Effect.gen(function* salesUnits() {
    const whole = new Set(['ks', 'tab', 'rol', 'sada', 'pár', 'bal', 'Pal.']);
    for (const unit of [...whole, 'm2', 'kg', 'm', 'm3', 'l', 'cm', 'gr']) {
      const imported = yield* apply(
        empty,
        { ...source, variants: [{ ...sourceVariant, stockOnHand: 3, unit }] },
        'import',
      );
      const fractional = yield* apply(imported.state, order(2.5), 'fraction');
      if (whole.has(unit)) {
        expect(fractional.storefrontOrder?.outcome).toBe('REJECTED');
        const placed = yield* apply(imported.state, order(3), 'whole');
        expect(placed.state.orders[0]?.lines[0]).toMatchObject({ quantity: 3, unit });
      } else {
        expect(fractional.state.orders[0]?.lines[0]).toMatchObject({ quantity: 2.5, unit });
      }
    }
  }),
);
