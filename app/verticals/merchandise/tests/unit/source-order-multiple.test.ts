import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { ProductVariantSchema } from '@app/merchandise-storefront-contracts/merchandise-model';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

// The ERP (Abra's indivisible quantity, through Symmy) owns a variant's order multiple: the shop then refuses any
// other quantity at checkout, so Abra never receives a line it refuses as "není násobkem nedělitelného množství".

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
  name: 'Sold by ten',
  sourceRecordId: 'product:erpId:N490000101',
  sourceUpdatedAt: '2026-12-18T01:00:00Z',
  variants: [{ ...sourceVariant, orderMultiple: 10 }],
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
const order = (quantity: number, variantId?: string): typeof MerchandiseCommandSchema.Encoded => ({
  _tag: 'PlaceStorefrontOrder',
  clientRequestId: `order-multiple-${String(quantity)}-${variantId ?? 'plain'}`,
  contact: { email: 'orders@example.test', name: 'Example contact' },
  deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
  lines: [
    variantId === undefined
      ? { expectedUnitPriceMinor: 185, productId, quantity }
      : { expectedUnitPriceMinor: 185, productId, quantity, variantId },
  ],
  shippingMethod: 'PPL',
});
const issueCodes = (result: Effect.Success<ReturnType<typeof apply>>) =>
  result.storefrontOrder?.issues.map(({ code }) => code);

it.effect('an ERP order multiple refuses 2 and 15 pieces at checkout and places 10', () =>
  Effect.gen(function* checkoutFollowsErpMultiple() {
    const imported = yield* apply(empty, source, 'import');
    const [product] = imported.state.products;
    expect(product).toMatchObject({
      minimumQuantity: 10,
      orderQuantityMode: 'MINIMUM_MULTIPLE',
      sourceOrderMultiple: 10,
    });
    const two = yield* apply(imported.state, order(2), 'order-2');
    expect(two.storefrontOrder?.outcome).toBe('REJECTED');
    expect(issueCodes(two)).toEqual(['MINIMUM_QUANTITY']);
    expect(two.state.orders).toEqual([]);
    const fifteen = yield* apply(imported.state, order(15), 'order-15');
    expect(issueCodes(fifteen)).toEqual(['PACKAGE_QUANTITY']);
    const ten = yield* apply(imported.state, order(10), 'order-10');
    expect(ten.storefrontOrder?.outcome).toBe('PLACED');
    expect(ten.state.orders[0]?.lines[0]?.quantity).toBe(10);
  }),
);

it.effect(
  'keeps the ERP minimum, zero-based order step and optional pack independent through checkout and staff edits',
  () =>
    Effect.gen(function* independentSalesTerms() {
      const terms = { ...sourceVariant, minimumQuantity: 100, orderMultiple: 1, packageQuantity: 500 };
      const imported = yield* apply(empty, { ...source, variants: [terms] }, 'independent');
      expect(imported.state.products[0]).toMatchObject({
        minimumQuantity: 100,
        packageQuantity: 500,
        sourceOrderMultiple: 1,
      });
      expect(issueCodes(yield* apply(imported.state, order(99), 'below'))).toEqual(['MINIMUM_QUANTITY']);
      for (const quantity of [100, 101, 500]) {
        expect(
          (yield* apply(imported.state, order(quantity), `allowed-${String(quantity)}`)).storefrontOrder?.outcome,
        ).toBe('PLACED');
      }
      const adjusted = yield* apply(
        imported.state,
        { ...source, variants: [{ ...terms, minimumQuantity: 30, orderMultiple: 20 }] },
        'changed',
      );
      const edited = yield* apply(
        adjusted.state,
        { _tag: 'UpdateProduct', id: productId, patch: { minimumQuantity: 1, packageQuantity: 1, seoTitle: 'Kept' } },
        'staff',
        later,
      );
      expect(edited.state.products[0]).toMatchObject({
        minimumQuantity: 30,
        packageQuantity: 500,
        sourceOrderMultiple: 20,
      });
      expect(issueCodes(yield* apply(edited.state, order(30), 'offstep'))).toEqual(['PACKAGE_QUANTITY']);
      expect((yield* apply(edited.state, order(40), 'first-order')).storefrontOrder?.outcome).toBe('PLACED');
      const changedPack = yield* apply(
        edited.state,
        { ...source, variants: [{ ...sourceVariant, packageQuantity: 250 }] },
        'new-pack',
      );
      expect(changedPack.state.products[0]).toMatchObject({
        minimumQuantity: 30,
        packageQuantity: 250,
        sourceOrderMultiple: 20,
      });
      const cleared = yield* apply(
        changedPack.state,
        { ...source, variants: [{ ...sourceVariant, minimumQuantity: null }] },
        'reset-minimum',
      );
      expect(cleared.state.products[0]).toMatchObject({
        minimumQuantity: 20,
        packageQuantity: 250,
        sourceOrderMultiple: 20,
      });
    }),
);

it.effect('a changed multiple is a real update, null removes the ERP rule, and a left-out one keeps it', () =>
  Effect.gen(function* ownership() {
    const imported = yield* apply(empty, source, 'import');
    const replay = yield* apply(imported.state, source, 'replay', later);
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
    const twenty = yield* apply(
      imported.state,
      { ...source, variants: [{ ...sourceVariant, orderMultiple: 20 }] },
      'x',
    );
    expect(twenty.sourceUpsert?.outcome).toBe('UPDATED');
    expect(twenty.state.products[0]).toMatchObject({ minimumQuantity: 20, sourceOrderMultiple: 20 });
    const clearing = { ...source, variants: [{ ...sourceVariant, orderMultiple: null }] };
    const cleared = yield* apply(twenty.state, clearing, 'y');
    expect(cleared.sourceUpsert?.outcome).toBe('UPDATED');
    const [clearedProduct] = cleared.state.products;
    expect(clearedProduct?.minimumQuantity).toBeUndefined();
    expect(clearedProduct?.orderQuantityMode).toBeUndefined();
    expect(clearedProduct?.sourceOrderMultiple).toBeUndefined();
    // No ERP multiple forces no step: 3 and a decimal quantity are ordered as before the ERP stated anything.
    expect(issueCodes(yield* apply(cleared.state, order(3), 'order-3'))).toEqual([]);
    const decimal = yield* apply(cleared.state, order(2.5), 'order-2.5');
    expect(decimal.storefrontOrder?.outcome).toBe('PLACED');
    expect(decimal.state.orders[0]?.lines[0]?.quantity).toBe(2.5);
    // Symmy sends null on every sync: a row the ERP never ruled changes nothing.
    expect((yield* apply(cleared.state, clearing, 'y-again', later)).sourceUpsert?.outcome).toBe('UNCHANGED');
    const kept = yield* apply(twenty.state, { ...source, variants: [sourceVariant] }, 'z');
    expect(kept.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(kept.state.products[0]).toMatchObject({ minimumQuantity: 20, sourceOrderMultiple: 20 });
  }),
);

it.effect('a staff edit keeps the minimum and step the ERP owns', () =>
  Effect.gen(function* staffKeepsErpRule() {
    const imported = yield* apply(empty, source, 'import');
    const edited = yield* apply(
      imported.state,
      {
        _tag: 'UpdateProduct',
        id: productId,
        patch: { minimumQuantity: 1, orderQuantityMode: 'LEGACY_PACKAGES', seoTitle: 'Staff title' },
      },
      'staff-edit',
      later,
    );
    expect(edited.state.products[0]).toMatchObject({
      minimumQuantity: 10,
      orderQuantityMode: 'MINIMUM_MULTIPLE',
      seoTitle: 'Staff title',
      sourceOrderMultiple: 10,
    });
  }),
);

it.effect('each variant of a product with several takes its own ERP multiple, kept through a staff variant edit', () =>
  Effect.gen(function* variantRules() {
    const command = {
      ...source,
      variants: [
        { ...sourceVariant, orderMultiple: 10 },
        { catalogVariantId: 'catalog-variant-2', priceNetMinor: 185, sku: '10799100060012', stockOnHand: 500 },
      ],
    };
    const imported = yield* apply(empty, command, 'import');
    const [first, second] = imported.state.products[0]?.variants ?? [];
    expect(first).toMatchObject({
      minimumQuantity: 10,
      orderQuantityMode: 'MINIMUM_MULTIPLE',
      sourceOrderMultiple: 10,
    });
    expect(second?.sourceOrderMultiple).toBeUndefined();
    expect(issueCodes(yield* apply(imported.state, order(2, first?.id), 'v-2'))).toEqual(['MINIMUM_QUANTITY']);
    expect(issueCodes(yield* apply(imported.state, order(2, second?.id), 'w-2'))).toEqual([]);
    const variants = (imported.state.products[0]?.variants ?? []).map((variant) => ({
      ...variant,
      minimumQuantity: 1,
      sourceOrderMultiple: 1,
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
    expect(keptFirst).toMatchObject({ minimumQuantity: 10, sourceOrderMultiple: 10 });
    expect(keptSecond?.minimumQuantity).toBe(1);
    expect(keptSecond?.sourceOrderMultiple).toBeUndefined();
  }),
);

it.effect('a shop product linked by its SKU takes the ERP multiple, replacing the one staff entered', () =>
  Effect.gen(function* linkedNative() {
    const native = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'Hmoždinky',
        lowStockThreshold: 0,
        minimumQuantity: 2,
        name: 'Staff title',
        priceMinor: 185,
        sku: '10056200030000',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
      },
      'native',
    );
    const linked = yield* apply(native.state, source, 'link');
    expect(linked.sourceUpsert?.outcome).toBe('UPDATED');
    expect(linked.state.products[0]).toMatchObject({
      id: 'native',
      minimumQuantity: 10,
      orderQuantityMode: 'MINIMUM_MULTIPLE',
      sourceOrderMultiple: 10,
    });
    const replay = yield* apply(linked.state, source, 'link-replay', later);
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
  }),
);

it.effect('null from the ERP keeps the minimum and pack staff entered on a linked shop product', () =>
  Effect.gen(function* nullKeepsStaffRule() {
    const native = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'Kabely',
        lowStockThreshold: 0,
        minimumQuantity: 2,
        name: 'Staff metre item',
        packageQuantity: 50,
        priceMinor: 185,
        sku: '10056200030000',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'm',
      },
      'native',
    );
    const linked = yield* apply(
      native.state,
      { ...source, variants: [{ ...sourceVariant, orderMultiple: null, packageQuantity: null }] },
      'link',
    );
    const [product] = linked.state.products;
    expect(product).toMatchObject({ minimumQuantity: 2, packageQuantity: 50 });
    expect(product?.sourceOrderMultiple).toBeUndefined();
    expect(product?.sourcePackaging).toBeUndefined();
  }),
);

it.effect('a staff order and a staff edit are held to the ERP multiple, as Abra refuses anything else', () =>
  Effect.gen(function* staffOrders() {
    const imported = yield* apply(empty, source, 'import');
    const staffOrder = (quantity: number) =>
      apply(
        imported.state,
        { _tag: 'CreateOrder', id: 'staff-order', lines: [{ productId, quantity }], partyId: 'party-1' },
        `staff-${String(quantity)}`,
      );
    const two = yield* Effect.flip(staffOrder(2));
    expect(two.reason).toContain('10056200030000');
    const placed = yield* staffOrder(20);
    expect(placed.state.orders[0]?.lines[0]?.quantity).toBe(20);
    const edit = (quantity: number) =>
      apply(placed.state, { _tag: 'EditOrder', id: 'staff-order', lines: [{ productId, quantity }] }, 'edit', later);
    expect((yield* Effect.flip(edit(25))).reason).toContain('10');
    expect((yield* edit(30)).state.orders[0]?.lines[0]?.quantity).toBe(30);
  }),
);

it.effect(
  'an ERP pack sells whole packs beside loose pieces, never as a forced multiple, and staff cannot change it',
  () =>
    Effect.gen(function* erpPack() {
      const packed = { ...source, variants: [{ ...sourceVariant, packageQuantity: 100 }] };
      const imported = yield* apply(empty, packed, 'import');
      expect(imported.state.products[0]).toMatchObject({
        orderQuantityMode: 'MINIMUM_MULTIPLE',
        packageQuantity: 100,
        sourcePackaging: true,
      });
      expect(imported.state.products[0]?.sourceOrderMultiple).toBeUndefined();
      // 2 packs and 3 loose pieces.
      const twoPacksThree = yield* apply(imported.state, order(203), 'order-203');
      expect(twoPacksThree.storefrontOrder?.outcome).toBe('PLACED');
      expect((yield* apply(imported.state, packed, 'replay', later)).sourceUpsert?.outcome).toBe('UNCHANGED');
      const edited = yield* apply(
        imported.state,
        { _tag: 'UpdateProduct', id: productId, patch: { packageQuantity: 10 } },
        'staff-pack',
        later,
      );
      expect(edited.state.products[0]?.packageQuantity).toBe(100);
      const unpacked = yield* apply(
        imported.state,
        { ...source, variants: [{ ...sourceVariant, packageQuantity: null }] },
        'unpack',
      );
      expect(unpacked.sourceUpsert?.outcome).toBe('UPDATED');
      expect(unpacked.state.products[0]?.packageQuantity).toBeUndefined();
      expect(unpacked.state.products[0]?.sourcePackaging).toBeUndefined();
      // With neither a pack nor a multiple from the ERP, no step is left: 2.5 is ordered.
      expect(unpacked.state.products[0]?.orderQuantityMode).toBeUndefined();
      expect(issueCodes(yield* apply(unpacked.state, order(2.5), 'order-unpacked-2.5'))).toEqual([]);
      const both = yield* apply(
        imported.state,
        { ...source, variants: [{ ...sourceVariant, orderMultiple: 10, packageQuantity: 100 }] },
        'both',
      );
      expect(both.state.products[0]).toMatchObject({
        minimumQuantity: 10,
        packageQuantity: 100,
        sourceOrderMultiple: 10,
      });
      expect(
        (yield* apply(both.state, order(203), 'order-203-by-10')).storefrontOrder?.issues.map(({ code }) => code),
      ).toEqual(['PACKAGE_QUANTITY']);
    }),
);
