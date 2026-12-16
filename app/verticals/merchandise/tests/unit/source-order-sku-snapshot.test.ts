import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import { DemoOrderExportOrderSchema } from '../../shared/apis/demo-order-export.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const now = DateTime.makeUnsafe('2026-11-25T10:00:00Z');
const later = DateTime.makeUnsafe('2026-11-26T10:00:00Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };
const source = {
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'source-sku-product',
  erpCode: 'PRIVATE-ERP-KEY',
  lifecycle: 'ACTIVE',
  name: 'Source-owned title',
  sourceRecordId: 'product:erpId:PRIVATE-ERP-KEY',
  sourceUpdatedAt: '2026-11-25T10:00:00Z',
  variants: [{ catalogVariantId: 'source-sku-variant', priceNetMinor: 1000, sku: 'PUBLIC-SKU', stockOnHand: 7 }],
} as const;
const productId = 'symmy-source-sku-product';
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
const storefrontCommand = {
  _tag: 'PlaceStorefrontOrder',
  clientRequestId: 'source-sku-submission',
  contact: { email: 'orders@example.test', name: 'Example contact' },
  deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
  lines: [{ expectedUnitPriceMinor: 1210, productId, quantity: 2 }],
  shippingMethod: 'PPL',
} as const;
/** The same public commercial projection the owner export Read decodes, without audit history. */
const exportOrders = (state: MerchandiseState) =>
  state.orders.map((order) =>
    Schema.encodeSync(DemoOrderExportOrderSchema)(
      Schema.decodeUnknownSync(Schema.toType(DemoOrderExportOrderSchema))(order),
    ),
  );

it.effect('single-variant imports snapshot the public SKU into new staff/storefront exports and replay once', () =>
  Effect.gen(function* publicSkuOrderSnapshot() {
    const imported = yield* apply(empty, source, 'source-import');
    const [product] = imported.state.products;
    expect(product?.sku).toBe('PUBLIC-SKU');
    expect(product?.erpCode).toBe('PRIVATE-ERP-KEY');
    expect(product?.id).toBe(productId);
    expect(product?.catalogProductId).toBe(source.catalogProductId);
    expect(product?.catalogVariantId).toBe(source.variants[0].catalogVariantId);
    expect(product?.variants).toBeUndefined();
    const repeatedImport = yield* apply(imported.state, source, 'source-import-repeat');
    expect(repeatedImport.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(repeatedImport.state).toBe(imported.state);

    const staff = yield* apply(
      imported.state,
      { _tag: 'CreateOrder', id: 'source-staff-order', lines: [{ productId, quantity: 1 }], partyId: 'example-party' },
      'source-staff-order',
    );
    const storefront = yield* apply(staff.state, storefrontCommand, 'source-storefront-order');
    expect(storefront.storefrontOrder?.outcome).toBe('PLACED');
    const exported = exportOrders(storefront.state);
    expect(exported.map(({ number }) => number)).toEqual(['OBJ-2026-0001', 'OBJ-2026-0002']);
    expect(exported.map(({ lines }) => lines[0]?.sku)).toEqual(['PUBLIC-SKU', 'PUBLIC-SKU']);
    expect(exported.map(({ lines }) => lines[0]?.quantity)).toEqual([1, 2]);
    expect(exported.map(({ lines }) => lines[0]?.unit)).toEqual(['ks', 'ks']);
    expect(exported.map(({ lines }) => lines[0]?.unitPriceMinor)).toEqual([1000, 1210]);
    expect(exported.map(({ pricesIncludeVat }) => pricesIncludeVat)).toEqual([undefined, true]);

    const replay = yield* apply(storefront.state, storefrontCommand, 'unused-replay-id', later);
    expect(replay.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(replay.storefrontOrder?.orderNumber).toBe('OBJ-2026-0002');
    expect(replay.state).toBe(storefront.state);
    expect(exportOrders(replay.state)).toEqual(exported);

    const changedSource = {
      ...source,
      name: 'Changed source title',
      sourceUpdatedAt: '2026-11-26T10:00:00Z',
      variants: [{ ...source.variants[0], priceNetMinor: 2000, sku: 'PUBLIC-SKU-UPDATED' }],
    };
    const changed = yield* apply(replay.state, changedSource, 'source-change', later);
    expect(changed.sourceUpsert?.outcome).toBe('UPDATED');
    expect(changed.state.products[0]?.sku).toBe('PUBLIC-SKU-UPDATED');
    expect(changed.state.products[0]?.erpCode).toBe(source.erpCode);
    expect(changed.state.orders).toBe(replay.state.orders);
    expect(exportOrders(changed.state)).toEqual(exported);
    const changedReplay = yield* apply(changed.state, storefrontCommand, 'unused-changed-replay', later);
    expect(changedReplay.storefrontOrder?.outcome).toBe('REPLAYED');
    expect(changedReplay.state).toBe(changed.state);
    expect(exportOrders(changedReplay.state)).toEqual(exported);
  }),
);

it.effect('corrects a source-owned single product SKU on import without rewriting old order snapshots or stock', () =>
  Effect.gen(function* legacySourceOwnedSku() {
    const imported = yield* apply(empty, source, 'legacy-source-import');
    const old = yield* apply(
      imported.state,
      { _tag: 'CreateOrder', id: 'historical-order', lines: [{ productId, quantity: 1 }], partyId: 'example-party' },
      'historical-order',
    );
    const legacy: MerchandiseState = {
      ...old.state,
      orders: old.state.orders.map((order) => ({
        ...order,
        lines: order.lines.map((line) => ({ ...line, sku: source.erpCode })),
      })),
      products: old.state.products.map((product) => ({ ...product, sku: source.erpCode })),
    };
    const historical = exportOrders(legacy);
    // Match the current balance: repairing SKU alone must not mint a stock movement or a price revision.
    const repaired = yield* apply(
      legacy,
      { ...source, variants: [{ ...source.variants[0], stockOnHand: 6 }] },
      'repair-source-sku',
      later,
    );
    expect(repaired.sourceUpsert?.outcome).toBe('UPDATED');
    expect(repaired.state.products[0]?.sku).toBe('PUBLIC-SKU');
    expect(repaired.state.products[0]?.priceHistory).toBe(legacy.products[0]?.priceHistory);
    expect(repaired.state.movements).toBe(legacy.movements);
    expect(repaired.state.orders).toBe(legacy.orders);
    expect(exportOrders(repaired.state)).toEqual(historical);
    expect(historical[0]?.lines[0]?.sku).toBe(source.erpCode);
  }),
);

it.effect('keeps a native linked product SKU/title while retaining the existing ERP price and stock authority', () =>
  Effect.gen(function* nativeSourceSkuLink() {
    // Both supported link keys stay native: the public SKU and the separate source code.
    for (const sku of [source.variants[0].sku, source.erpCode]) {
      const native = yield* apply(
        empty,
        {
          _tag: 'CreateProduct',
          active: true,
          category: 'Staff category',
          lowStockThreshold: 0,
          name: 'Staff-owned title',
          priceMinor: 9000,
          sku,
          taxClassificationCode: 'cz.vat.standard',
          unit: 'ks',
        },
        'native-product',
      );
      const linked = yield* apply(native.state, source, 'link-source');
      expect(linked.state.products).toHaveLength(1);
      expect(linked.state.products[0]?.id).toBe('native-product');
      expect(linked.state.products[0]?.sku).toBe(sku);
      expect(linked.state.products[0]?.name).toBe('Staff-owned title');
      expect(linked.state.products[0]?.currentPriceMinor).toBe(1000);
      expect(linked.state.movements.map(({ delta }) => delta)).toEqual([7]);
      const repeated = yield* apply(linked.state, source, 'link-source-repeat', later);
      expect(repeated.state).toBe(linked.state);
    }
  }),
);

it.effect('keeps multi-variant source identity separate from each variant public SKU', () =>
  Effect.gen(function* multiVariantSourceSku() {
    const multi = {
      ...source,
      variants: [
        source.variants[0],
        { catalogVariantId: 'source-sku-second', priceNetMinor: 2000, sku: 'PUBLIC-SECOND', stockOnHand: 3 },
      ],
    };
    const imported = yield* apply(empty, multi, 'multi-source-import');
    const [product] = imported.state.products;
    expect(product?.sku).toBe(source.erpCode);
    expect(product?.erpCode).toBe(source.erpCode);
    expect(product?.variants?.map(({ sku }) => sku)).toEqual(['PUBLIC-SKU', 'PUBLIC-SECOND']);
    const staff = yield* apply(
      imported.state,
      {
        _tag: 'CreateOrder',
        id: 'multi-staff-order',
        lines: [{ productId, quantity: 1, variantId: 'symmy-source-sku-second' }],
        partyId: 'example-party',
      },
      'multi-staff-order',
    );
    expect(exportOrders(staff.state)[0]?.lines[0]?.sku).toBe('PUBLIC-SECOND');
  }),
);
