import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  MerchandiseCommandSchema,
  MerchandiseLifecycleConflict,
  MerchandiseNotFound,
} from '../../shared/actions/apply-command.ts';
import { MerchandiseStateSchema } from '../../shared/apis/records.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import {
  ProductIdSchema,
  StockMovementSchema,
  warehouseDisplayFor,
  StorefrontCatalogSettingsSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import type { OrderStatus, ProductUnit } from '@app/merchandise-storefront-contracts/merchandise-model';
import { exactStockDelta } from '@app/merchandise-storefront-contracts/order-quantity';
import { orderTotals } from '../../shared/domain/order-totals.ts';
import { evolveMerchandiseState, percentChangedPriceMinor } from '../../src/services/persistence.service.ts';
import { computeProductRecords, stockLevelsOf, stockOnHandOf } from '../../src/services/stock-levels.ts';
import { TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const t0 = DateTime.makeUnsafe('2026-10-05T10:00:00Z');
const t1 = DateTime.makeUnsafe('2026-10-06T10:00:00Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };
const decodeCommand = Schema.decodeUnknownSync(MerchandiseCommandSchema);
const productIdOf = (value: string) => Schema.decodeUnknownSync(ProductIdSchema)(value);
const onHand = (state: MerchandiseState, id: string) => stockOnHandOf(state.movements, productIdOf(id));
const isConflict = Schema.is(MerchandiseLifecycleConflict);
const isNotFound = Schema.is(MerchandiseNotFound);

type CommandInput = typeof MerchandiseCommandSchema.Encoded;

const apply = (state: MerchandiseState, command: CommandInput, resourceId: string, now = t0) =>
  evolveMerchandiseState(state, decodeCommand(command), { actor, now, resourceId, tax: TEST_TAX });

it('uses availability for a shop without a display setting and ignores unknown keys on rollback', () => {
  const settings = Schema.decodeUnknownSync(StorefrontCatalogSettingsSchema)({
    'akros-storefront': { futureSetting: 'ignored', mainSourceProductsOnly: false },
  });
  expect(settings).toEqual({ 'akros-storefront': { mainSourceProductsOnly: false } });
  expect(warehouseDisplayFor(settings, 'akros-storefront')).toBe('availability');
  expect(warehouseDisplayFor({}, 'sroubshop-storefront')).toBe('availability');
});

it('preserves listing preferences when the stored warehouse display is unknown', () => {
  const settings = Schema.decodeUnknownSync(StorefrontCatalogSettingsSchema)({
    'akros-storefront': { mainSourceProductsOnly: false, warehouseDisplay: 'future-mode' },
  });
  expect(settings).toMatchObject({ 'akros-storefront': { mainSourceProductsOnly: false } });
  expect(warehouseDisplayFor(settings, 'akros-storefront')).toBe('availability');
});

it.effect('stores listing preferences independently per storefront and preserves unchanged settings', () =>
  Effect.gen(function* configureStorefrontListings() {
    const command = {
      _tag: 'ConfigureStorefrontCatalog',
      mainSourceProductsOnly: false,
      storefrontAppId: 'akros-storefront',
    } as const;
    const first = yield* apply(empty, command, 'settings');
    const second = yield* apply(
      first.state,
      { ...command, mainSourceProductsOnly: true, storefrontAppId: 'n1-storefront' },
      'settings',
    );
    expect(second.state.storefrontCatalogSettings).toEqual({
      'akros-storefront': { mainSourceProductsOnly: false },
      'n1-storefront': { mainSourceProductsOnly: true },
    });
    const unchanged = yield* apply(second.state, command, 'settings');
    expect(unchanged.state).toBe(second.state);
    expect(second.state.products).toBe(empty.products);
  }),
);

it.effect('rotating or publishing one market feed preserves other locks and the listing preference', () =>
  Effect.gen(function* feedLocks() {
    const target = {
      _tag: 'ConfigureFeed',
      feed: 'google.xml',
      marketId: '50000000-0000-4000-8000-000000000001',
      storefrontAppId: 'akros-storefront',
    } as const;
    const other = '50000000-0000-4000-8000-000000000002';
    const first = yield* apply(empty, { ...target, access: 'a'.repeat(64) }, 'settings');
    const second = yield* apply(first.state, { ...target, access: 'b'.repeat(64), marketId: other }, 'settings');
    const rotated = yield* apply(second.state, { ...target, access: 'c'.repeat(64) }, 'settings');
    const display = yield* apply(
      rotated.state,
      {
        _tag: 'ConfigureStorefrontCatalog',
        mainSourceProductsOnly: true,
        storefrontAppId: target.storefrontAppId,
        warehouseDisplay: 'quantity',
      },
      'settings',
    );
    const listing = yield* apply(
      display.state,
      { _tag: 'ConfigureStorefrontCatalog', mainSourceProductsOnly: false, storefrontAppId: target.storefrontAppId },
      'settings',
    );
    const otherLock = { feed: target.feed, marketId: other, tokenDigest: 'b'.repeat(64) };
    expect(listing.state.storefrontCatalogSettings).toEqual({
      'akros-storefront': {
        feedLocks: [otherLock, { feed: target.feed, marketId: target.marketId, tokenDigest: 'c'.repeat(64) }],
        mainSourceProductsOnly: false,
        warehouseDisplay: 'quantity',
      },
    });
    const published = yield* apply(listing.state, { ...target, access: 'public' }, 'settings');
    expect(published.state.storefrontCatalogSettings).toEqual({
      'akros-storefront': { feedLocks: [otherLock], mainSourceProductsOnly: false, warehouseDisplay: 'quantity' },
    });
  }),
);

const addProduct = (
  state: MerchandiseState,
  resourceId: string,
  sku: string,
  priceMinor: number,
  unit: ProductUnit = 'ks',
) =>
  apply(
    state,
    {
      _tag: 'CreateProduct',
      active: true,
      category: 'IT',
      lowStockThreshold: 2,
      name: `Produkt ${sku}`,
      priceMinor,
      sku,
      taxClassificationCode: 'cz.vat.standard',
      unit,
    },
    resourceId,
  );

const receive = (state: MerchandiseState, productId: string, delta: number, resourceId: string) =>
  apply(state, { _tag: 'RecordStockMovement', delta, productId, reason: 'RECEIPT' }, resourceId);

const placeOrder = (
  state: MerchandiseState,
  orderId: string,
  lines: readonly { readonly productId: string; readonly quantity: number }[],
  resourceId: string,
) => apply(state, { _tag: 'CreateOrder', id: orderId, lines, partyId: 'party-1' }, resourceId);

const setOrderStatus = (state: MerchandiseState, orderId: string, status: OrderStatus, resourceId: string) =>
  apply(state, { _tag: 'ChangeOrderStatus', id: orderId, status }, resourceId, t1);

it.effect('CreateProduct uses the invocation id and starts a price history', () =>
  Effect.gen(function* case1() {
    const change = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const [product] = change.state.products;
    expect(change.entityIds).toEqual(['product-1']);
    expect(product?.id).toBe('product-1');
    expect(product?.currentPriceMinor).toBe(19_900);
    expect(product?.priceHistory).toHaveLength(1);
    expect(product?.variants).toBeUndefined();
  }),
);

it.effect('CreateProduct normalizes priced variants and preserves informational variants', () =>
  Effect.gen(function* createVariants() {
    const command: CommandInput = {
      _tag: 'CreateProduct',
      active: true,
      category: 'IT',
      lowStockThreshold: 0,
      name: 'Cable',
      priceMinor: 9900,
      sku: 'CABLE',
      taxClassificationCode: 'cz.vat.standard',
      unit: 'ks',
      variants: [
        { attributes: 'Colour: black', name: 'Black', priceMinor: 1050, sku: 'CABLE-BLACK' },
        { attributes: 'Colour: white', id: 'white-variant', name: 'White', priceMinor: 0 },
        { attributes: 'Material: copper', name: 'Material' },
      ],
    };
    const created = yield* apply(empty, command, 'variant-product');
    const variants = created.state.products[0]?.variants;
    expect(variants).toEqual([
      // Each priced variant stores the gross entered with it at the standard rate then (1050 + 21 % = 1271).
      {
        ...command.variants?.[0],
        grossPriceMinor: 1271,
        id: 'variant-product-v1',
        priceHistory: [{ changedBy: actor, effectiveFrom: t0, priceMinor: 1050 }],
      },
      {
        ...command.variants?.[1],
        grossPriceMinor: 0,
        priceHistory: [{ changedBy: actor, effectiveFrom: t0, priceMinor: 0 }],
      },
      command.variants?.[2],
    ]);
    expect(command.variants?.[0]?.id).toBeUndefined();
    const replay = yield* apply(empty, command, 'variant-product');
    expect(replay.state).toEqual(created.state);
    const encoded = yield* Schema.encodeEffect(MerchandiseStateSchema)(created.state);
    const decoded = yield* Schema.decodeUnknownEffect(MerchandiseStateSchema)(encoded);
    expect(decoded).toEqual(created.state);
    expect(computeProductRecords(decoded, TEST_RATES, {})[0]?.variantRecords?.map((variant) => variant.id)).toEqual([
      'variant-product-v1',
      'white-variant',
    ]);
  }),
);

it.effect('new priced variants immediately accept stock and preserve their own order price', () =>
  Effect.gen(function* useCreatedVariant() {
    const created = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'IT',
        lowStockThreshold: 0,
        name: 'Cable',
        priceMinor: 9900,
        sku: 'CABLE',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
        variants: [{ attributes: 'Colour: black', name: 'Black', priceMinor: 1050 }],
      },
      'variant-product',
    );
    const stocked = yield* apply(
      created.state,
      {
        _tag: 'RecordStockMovement',
        delta: 5,
        productId: 'variant-product',
        reason: 'RECEIPT',
        variantId: 'variant-product-v1',
      },
      'variant-receipt',
    );
    expect(computeProductRecords(stocked.state, TEST_RATES, {})[0]?.variantRecords?.[0]).toMatchObject({
      id: 'variant-product-v1',
      priceMinor: 1050,
      stockOnHand: 5,
    });
    const parentReceipt = yield* receive(stocked.state, 'variant-product', 1, 'parent-receipt').pipe(Effect.flip);
    expect(isConflict(parentReceipt)).toBe(true);
    const ordered = yield* apply(
      stocked.state,
      {
        _tag: 'CreateOrder',
        id: 'variant-order',
        lines: [{ productId: 'variant-product', quantity: 2, variantId: 'variant-product-v1' }],
        partyId: 'party-1',
      },
      'variant-order',
    );
    expect(ordered.state.orders[0]?.lines[0]).toMatchObject({
      unitPriceMinor: 1050,
      variantId: 'variant-product-v1',
      variantName: 'Black',
    });
    expect(computeProductRecords(ordered.state, TEST_RATES, {})[0]?.variantRecords?.[0]?.stockOnHand).toBe(3);
  }),
);

it.effect('rejects a micro-receipt when either the product or variant cannot represent its next balance', () =>
  Effect.gen(function* rejectUnrepresentableBalance() {
    const created = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'IT',
        lowStockThreshold: 0,
        name: 'Cable',
        priceMinor: 100,
        sku: 'CABLE',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
        variants: [{ attributes: '', id: 'v', name: 'Black', priceMinor: 100 }],
      },
      'p',
    );
    for (const [variantStock, unassignedStock, total] of [
      // Only the parent cannot represent the micro-receipt.
      [1, 8_589_934_591, 8_589_934_592],
      // Only the variant cannot represent it.
      [8_589_934_592, 0.00001, 8_589_934_592.00001],
    ] as const) {
      const opening = { at: DateTime.formatIso(t0), productId: 'p', reason: 'ADJUSTMENT' };
      const movements = yield* Schema.decodeUnknownEffect(Schema.Array(StockMovementSchema))([
        { ...opening, delta: variantStock, id: 'variant-opening', variantId: 'v' },
        { ...opening, delta: unassignedStock, id: 'parent-opening' },
      ]);
      const seeded = { ...created.state, movements };
      const error = yield* apply(
        seeded,
        { _tag: 'RecordStockMovement', delta: 0.000001, productId: 'p', reason: 'RECEIPT', variantId: 'v' },
        'micro-receipt',
      ).pipe(Effect.flip);
      expect(isConflict(error)).toBe(true);
      expect(onHand(seeded, 'p')).toBe(total);
    }
  }),
);

it.effect('creates and cancels staff orders even when their net stock debit does not fit a number', () =>
  Effect.gen(function* foldOrderedDebitsAndRefunds() {
    const productId = 'batch-stock';
    const created = yield* addProduct(empty, productId, 'BATCH', 100);
    for (const [orderId, opening, quantities, expected] of [
      ['order-p4', 17_179_869_184, [0.000002, 17_179_869_183, 0.999997], 0.000001],
      ['order-p2', 4_294_967_296.003, [0.001, 0.001, 4_294_967_296], 0.001],
    ] as const) {
      const movement = yield* Schema.decodeUnknownEffect(StockMovementSchema)({
        at: DateTime.formatIso(t0),
        delta: opening,
        id: 'opening',
        productId,
        reason: 'ADJUSTMENT',
      });
      const ordered = yield* placeOrder(
        { ...created.state, movements: [movement] },
        orderId,
        quantities.map((quantity) => ({ productId, quantity })),
        orderId,
      );
      expect(onHand(ordered.state, productId)).toBe(expected);
      const issued = yield* apply(
        ordered.state,
        { _tag: 'RecordStockMovement', delta: -expected, productId, reason: 'ISSUE' },
        'empty-batch',
      );
      expect(onHand(issued.state, productId)).toBe(0);

      const cancelled = yield* setOrderStatus(ordered.state, orderId, 'CANCELLED', 'cancel-batch');
      expect(cancelled.state.orders[0]?.status).toBe('CANCELLED');
      expect(onHand(cancelled.state, productId)).toBe(opening);
      if (orderId === 'order-p4') {
        const received = yield* receive(ordered.state, productId, 1, 'intervening-receipt');
        expect(onHand(received.state, productId)).toBe(1.000001);
        const cancelledAfterReceipt = yield* setOrderStatus(
          received.state,
          orderId,
          'CANCELLED',
          'cancel-after-receipt',
        );
        expect(
          cancelledAfterReceipt.state.movements
            .slice(received.state.movements.length)
            .map(({ delta, id }) => [delta, id]),
        ).toEqual([
          [0.999999, 'cancel-after-receipt:0'],
          [17_179_869_183, 'cancel-after-receipt:1'],
        ]);
        expect(onHand(cancelledAfterReceipt.state, productId)).toBe(17_179_869_185);
      }
      const repeated = yield* setOrderStatus(cancelled.state, orderId, 'CANCELLED', 'repeat-cancel').pipe(Effect.flip);
      expect(isConflict(repeated)).toBe(true);
      const remove = { _tag: 'RemoveDemoOrder', id: orderId, reason: 'Úklid stornované objednávky' } as const;
      const removed = yield* apply(cancelled.state, remove, 'remove-batch');
      const repaired = yield* apply(removed.state, { ...remove, repairStock: true }, 'repair-batch');
      expect(removed.state.movements).toBe(cancelled.state.movements);
      expect(repaired.state).toBe(removed.state);
    }
  }),
);

it.effect('CreateProduct rejects duplicate variant identities including generated-id collisions', () =>
  Effect.gen(function* duplicateVariantIds() {
    for (const id of ['same-variant', 'variant-product-v1']) {
      const firstVariant =
        id === 'same-variant'
          ? { attributes: '', id, name: 'Black', priceMinor: 1050 }
          : { attributes: '', name: 'Black', priceMinor: 1050 };
      const error = yield* apply(
        empty,
        {
          _tag: 'CreateProduct',
          active: true,
          category: 'IT',
          lowStockThreshold: 0,
          name: 'Cable',
          priceMinor: 9900,
          sku: 'CABLE',
          taxClassificationCode: 'cz.vat.standard',
          unit: 'ks',
          variants: [firstVariant, { attributes: '', id, name: 'White', priceMinor: 1100 }],
        },
        'variant-product',
      ).pipe(Effect.flip);
      expect(isConflict(error)).toBe(true);
      expect(empty.products).toEqual([]);
    }
  }),
);

it.effect('CreateProduct rejects case-insensitive duplicate variant SKUs', () =>
  Effect.gen(function* duplicateVariantSkus() {
    const error = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'IT',
        lowStockThreshold: 0,
        name: 'Cable',
        priceMinor: 9900,
        sku: 'CABLE',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
        variants: [
          { attributes: '', name: 'Black', priceMinor: 1050, sku: 'CABLE-ONE' },
          { attributes: '', name: 'White', priceMinor: 1100, sku: ' cable-one ' },
        ],
      },
      'variant-product',
    ).pipe(Effect.flip);
    expect(isConflict(error)).toBe(true);
    expect(empty.products).toEqual([]);
  }),
);

it.effect('CreateProduct rejects a duplicate SKU', () =>
  Effect.gen(function* case2() {
    const first = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const error = yield* addProduct(first.state, 'product-2', 'KAB-1', 5000).pipe(Effect.flip);
    expect(isConflict(error)).toBe(true);
    const lowercase = yield* addProduct(first.state, 'product-3', 'kab-1', 5000).pipe(Effect.flip);
    expect(isConflict(lowercase)).toBe(true);
  }),
);

it.effect('ChangePrice appends an effective-dated entry and leaves existing order lines unchanged', () =>
  Effect.gen(function* case3() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const stocked = yield* receive(created.state, 'product-1', 5, 'rec-1');
    const ordered = yield* placeOrder(stocked.state, 'order-1', [{ productId: 'product-1', quantity: 2 }], 'ord-1');
    const repriced = yield* apply(
      ordered.state,
      { _tag: 'ChangePrice', id: 'product-1', priceMinor: 24_900 },
      'price-1',
      t1,
    );
    const [product] = repriced.state.products;
    const [order] = repriced.state.orders;
    expect(product?.currentPriceMinor).toBe(24_900);
    expect(product?.priceHistory.map((entry) => entry.priceMinor)).toEqual([19_900, 24_900]);
    expect(product?.priceHistory[1]?.effectiveFrom).toEqual(t1);
    expect(product?.priceHistory[1]?.changedBy).toEqual(actor);
    expect(order?.lines[0]?.unitPriceMinor).toBe(19_900);
    expect(order?.lines).toEqual(ordered.state.orders[0]?.lines);
    expect(order?.totalMinor).toBe(ordered.state.orders[0]?.totalMinor);
  }),
);

it.effect('ChangePrice to the current price adds no history entry', () =>
  Effect.gen(function* case4() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const same = yield* apply(created.state, { _tag: 'ChangePrice', id: 'product-1', priceMinor: 19_900 }, 'price-1');
    expect(same.state.products[0]?.priceHistory).toHaveLength(1);
  }),
);

it.effect('RecordStockMovement rejects an issue that would take stock below zero', () =>
  Effect.gen(function* case5() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const received = yield* receive(created.state, 'product-1', 3, 'rec-1');
    const error = yield* apply(
      received.state,
      { _tag: 'RecordStockMovement', delta: -4, productId: 'product-1', reason: 'ISSUE' },
      'iss-1',
    ).pipe(Effect.flip);
    expect(isConflict(error)).toBe(true);
    const issued = yield* apply(
      received.state,
      { _tag: 'RecordStockMovement', delta: -3, productId: 'product-1', reason: 'ISSUE' },
      'iss-2',
    );
    expect(onHand(issued.state, 'product-1')).toBe(0);
  }),
);

it.effect('RecordStockMovement rejects a receipt that does not increase stock', () =>
  Effect.gen(function* case6() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const error = yield* receive(created.state, 'product-1', -1, 'rec-1').pipe(Effect.flip);
    expect(isConflict(error)).toBe(true);
  }),
);

it.effect('CreateOrder snapshots the line, totals it with VAT and numbers it in sequence', () =>
  Effect.gen(function* case7() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900, 'm');
    const stocked = yield* receive(created.state, 'product-1', 10, 'rec-1');
    const first = yield* placeOrder(stocked.state, 'order-1', [{ productId: 'product-1', quantity: 2 }], 'ord-1');
    const second = yield* placeOrder(first.state, 'order-2', [{ productId: 'product-1', quantity: 1 }], 'ord-2');
    const [order1, order2] = second.state.orders;
    expect(order1?.number).toBe('OBJ-2026-0001');
    expect(order2?.number).toBe('OBJ-2026-0002');
    expect(order1?.lines[0]).toEqual({
      productId: 'product-1',
      productName: 'Produkt KAB-1',
      quantity: 2,
      sku: 'KAB-1',
      taxClassificationCode: 'cz.vat.standard',
      taxRuleRevisionId: 'revision-standard',
      unit: 'm',
      unitPriceMinor: 19_900,
      vatRate: 21,
    });
    // Net 39_800 plus 21 % VAT (8358 after half-up rounding) is the gross 48_158.
    expect(order1?.totalVatMinor).toBe(8358);
    expect(order1?.totalMinor).toBe(48_158);
    expect(second.state.movements.filter((entry) => entry.reason === 'ORDER').map((entry) => entry.delta)).toEqual([
      -2, -1,
    ]);
  }),
);

it.effect('CreateOrder rejects lines that exceed stock, including a product listed twice', () =>
  Effect.gen(function* case8() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const stocked = yield* receive(created.state, 'product-1', 3, 'rec-1');
    const error = yield* placeOrder(
      stocked.state,
      'order-1',
      [
        { productId: 'product-1', quantity: 2 },
        { productId: 'product-1', quantity: 2 },
      ],
      'ord-1',
    ).pipe(Effect.flip);
    expect(isConflict(error)).toBe(true);
  }),
);

it.effect('EditOrder sums repeated original product and variant lines before reconciling stock', () =>
  Effect.gen(function* editRepeatedLines() {
    for (const variantId of [undefined, 'variants-v1']) {
      const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
      const catalog =
        variantId === undefined
          ? created
          : yield* apply(
              created.state,
              {
                _tag: 'UpdateProduct',
                id: 'product-1',
                patch: {
                  variants: [{ attributes: 'Standard', name: 'Standard', priceMinor: 19_900, sku: 'KAB-1-STD' }],
                },
              },
              'variants',
            );
      const selection = variantId === undefined ? { productId: 'product-1' } : { productId: 'product-1', variantId };
      const stocked = yield* apply(
        catalog.state,
        { _tag: 'RecordStockMovement', delta: 10, reason: 'RECEIPT', ...selection },
        'rec-1',
      );
      const ordered = yield* apply(
        stocked.state,
        {
          _tag: 'CreateOrder',
          id: 'order-1',
          lines: [
            { ...selection, quantity: 2 },
            { ...selection, quantity: 3 },
          ],
          partyId: 'party-1',
        },
        'ord-1',
      );
      expect(ordered.state.orders[0]?.lines.map((line) => line.quantity)).toEqual([2, 3]);
      expect(onHand(ordered.state, 'product-1')).toBe(5);
      for (const quantity of [4, 6]) {
        const command = { _tag: 'EditOrder', id: 'order-1', lines: [{ ...selection, quantity }] } as const;
        const edited = yield* apply(ordered.state, command, `edit-${quantity}`);
        expect(edited.state.orders[0]?.lines.map((line) => line.quantity)).toEqual([quantity]);
        expect(onHand(edited.state, 'product-1')).toBe(10 - quantity);
        expect(edited.state.movements.slice(ordered.state.movements.length)).toEqual([
          expect.objectContaining({ delta: 5 - quantity, reason: 'ORDER', ...selection }),
        ]);
        const unchanged = yield* apply(edited.state, command, `edit-same-${quantity}`);
        expect(unchanged.state.movements).toBe(edited.state.movements);
        const cancelled = yield* setOrderStatus(edited.state, 'order-1', 'CANCELLED', `cancel-${quantity}`);
        expect(onHand(cancelled.state, 'product-1')).toBe(10);
      }
    }
  }),
);

it.effect('cancelling an order restores its stock with compensating movements', () =>
  Effect.gen(function* case9() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const stocked = yield* receive(created.state, 'product-1', 5, 'rec-1');
    const ordered = yield* placeOrder(stocked.state, 'order-1', [{ productId: 'product-1', quantity: 3 }], 'ord-1');
    const cancelled = yield* setOrderStatus(ordered.state, 'order-1', 'CANCELLED', 'cancel-1');
    expect(onHand(ordered.state, 'product-1')).toBe(2);
    expect(onHand(cancelled.state, 'product-1')).toBe(5);
    expect(cancelled.state.orders[0]?.status).toBe('CANCELLED');
  }),
);

it.effect('cancellation credits only the outstanding stock after an order edit and an intervening stock issue', () =>
  Effect.gen(function* cancelAfterEditAndIssue() {
    const productId = 'product-1';
    const created = yield* addProduct(empty, productId, 'KAB-1', 100);
    const stocked = yield* receive(created.state, productId, 10, 'rec-1');
    const ordered = yield* placeOrder(stocked.state, 'order-1', [{ productId, quantity: 10 }], 'ord-1');
    const edited = yield* apply(
      ordered.state,
      { _tag: 'EditOrder', id: 'order-1', lines: [{ productId, quantity: 5 }] },
      'edit-1',
    );
    expect(edited.state.movements.at(-1)?.delta).toBe(5);
    const issued = yield* apply(
      edited.state,
      { _tag: 'RecordStockMovement', delta: -5, productId, reason: 'ISSUE' },
      'iss-1',
    );
    expect(onHand(issued.state, productId)).toBe(0);
    const cancelled = yield* setOrderStatus(issued.state, 'order-1', 'CANCELLED', 'cancel-1');
    expect(cancelled.state.movements.slice(issued.state.movements.length)).toEqual([
      expect.objectContaining({ delta: 5, id: 'cancel-1:0', productId, reason: 'ORDER' }),
    ]);
    expect(onHand(cancelled.state, productId)).toBe(5);
    const remove = { _tag: 'RemoveDemoOrder', id: 'order-1', reason: 'Úklid stornované objednávky' } as const;
    const removed = yield* apply(cancelled.state, remove, 'remove-1');
    const repaired = yield* apply(removed.state, { ...remove, repairStock: true }, 'repair-1');
    expect(removed.state.movements).toBe(cancelled.state.movements);
    expect(repaired.state).toBe(removed.state);
  }),
);

it.effect('cancellation combines micro-debits when no individual credit fits the current stock', () =>
  Effect.gen(function* cancelMicroDebits() {
    const productId = 'p';
    const created = yield* addProduct(empty, productId, 'BATCH', 100);
    const opening = yield* Schema.decodeUnknownEffect(StockMovementSchema)({
      at: DateTime.formatIso(t0),
      delta: 8_589_934_592,
      id: 'opening',
      productId,
      reason: 'ADJUSTMENT',
    });
    const ordered = yield* placeOrder(
      { ...created.state, movements: [opening] },
      'micro-order',
      [
        { productId, quantity: 0.000001 },
        { productId, quantity: 0.000001 },
      ],
      'micro-order',
    );
    const received = yield* receive(ordered.state, productId, 0.000002, 'intervening-receipt');
    expect(onHand(received.state, productId)).toBe(8_589_934_592);
    const cancelled = yield* setOrderStatus(received.state, 'micro-order', 'CANCELLED', 'cancel-micros');
    expect(
      cancelled.state.movements.slice(received.state.movements.length).map(({ delta, id }) => [delta, id]),
    ).toEqual([[0.000002, 'cancel-micros:0']]);
    expect(onHand(cancelled.state, productId)).toBe(8_589_934_592.000002);
  }),
);

for (const quantities of [[0.000001, 0.000001, 0.000001], [0.000003]]) {
  it.effect(
    `cancellation credits partial variant amounts regardless of debit lots (${quantities.length} per variant)`,
    () =>
      Effect.gen(function* cancelPartialVariantDebits() {
        const productId = 'p';
        const created = yield* apply(
          empty,
          {
            _tag: 'CreateProduct',
            active: true,
            category: 'IT',
            lowStockThreshold: 0,
            name: 'Cable',
            priceMinor: 100,
            sku: 'CABLE',
            taxClassificationCode: 'cz.vat.standard',
            unit: 'ks',
            variants: ['a', 'b', 'c'].map((id) => ({ attributes: '', id, name: id, priceMinor: 100 })),
          },
          productId,
        );
        const opening = { at: DateTime.formatIso(t0), productId, reason: 'ADJUSTMENT' };
        const movements = yield* Schema.decodeUnknownEffect(Schema.Array(StockMovementSchema))([
          { ...opening, delta: 0.000003, id: 'opening-a', variantId: 'a' },
          { ...opening, delta: 0.000003, id: 'opening-b', variantId: 'b' },
          { ...opening, delta: 8_589_934_591, id: 'opening-c', variantId: 'c' },
        ]);
        const ordered = yield* apply(
          { ...created.state, movements },
          {
            _tag: 'CreateOrder',
            id: 'variant-order',
            lines: ['a', 'b'].flatMap((variantId) =>
              quantities.map((quantity) => ({ productId, quantity, variantId })),
            ),
            partyId: 'party-1',
          },
          'variant-order',
        );
        expect(stockLevelsOf(ordered.state.movements, productId)).toEqual({
          total: 8_589_934_591,
          variants: new Map([
            ['a', 0],
            ['b', 0],
            ['c', 8_589_934_591],
          ]),
        });
        const received = yield* apply(
          ordered.state,
          { _tag: 'RecordStockMovement', delta: 1.000015, productId, reason: 'RECEIPT', variantId: 'c' },
          'intervening-receipt',
        );
        expect(onHand(received.state, productId)).toBe(8_589_934_592.000015);
        const cancelled = yield* setOrderStatus(received.state, 'variant-order', 'CANCELLED', 'cancel-variants');
        const credits = cancelled.state.movements.slice(received.state.movements.length);
        expect(credits.map(({ delta, id }) => [delta, id])).toEqual([
          [0.000002, 'cancel-variants:0'],
          [0.000003, 'cancel-variants:1'],
          [0.000001, 'cancel-variants:2'],
        ]);
        expect(
          credits.map((_, index) =>
            onHand(
              { ...received.state, movements: [...received.state.movements, ...credits.slice(0, index + 1)] },
              productId,
            ),
          ),
        ).toEqual([8_589_934_592.000017, 8_589_934_592.00002, 8_589_934_592.000021]);
        expect(stockLevelsOf(cancelled.state.movements, productId)).toEqual({
          total: 8_589_934_592.000021,
          variants: new Map([
            ['a', 0.000003],
            ['b', 0.000003],
            ['c', 8_589_934_592.000015],
          ]),
        });
      }),
  );
}

it.effect('order edits can credit an exact refund that does not fit one movement', () =>
  Effect.gen(function* editLargeOrder() {
    const productId = 'p';
    const created = yield* addProduct(empty, productId, 'BATCH', 100);
    const opening = yield* Schema.decodeUnknownEffect(StockMovementSchema)({
      at: DateTime.formatIso(t0),
      delta: 17_179_869_184,
      id: 'opening',
      productId,
      reason: 'ADJUSTMENT',
    });
    const ordered = yield* placeOrder(
      { ...created.state, movements: [opening] },
      'large-order',
      [0.000002, 17_179_869_183, 0.999997].map((quantity) => ({ productId, quantity })),
      'large-order',
    );
    const edited = yield* apply(
      ordered.state,
      { _tag: 'EditOrder', id: 'large-order', lines: [{ productId, quantity: 1 }] },
      'edit-large',
    );
    expect(edited.state.orders[0]?.lines.map(({ quantity }) => quantity)).toEqual([1]);
    expect(onHand(edited.state, productId)).toBe(17_179_869_183);
    const cancelled = yield* setOrderStatus(edited.state, 'large-order', 'CANCELLED', 'cancel-large');
    expect(cancelled.state.movements.slice(edited.state.movements.length).map(({ delta }) => delta)).toEqual([1]);
    expect(onHand(cancelled.state, productId)).toBe(17_179_869_184);
    const removed = yield* apply(
      cancelled.state,
      { _tag: 'RemoveDemoOrder', id: 'large-order', reason: 'Úklid stornované objednávky' },
      'remove-large',
    );
    expect(removed.state.movements).toBe(cancelled.state.movements);
  }),
);

it.effect('cancellation plans variant credits against the current parent and variant balances', () =>
  Effect.gen(function* cancelVariantOrder() {
    const productId = 'p';
    const created = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'IT',
        lowStockThreshold: 0,
        name: 'Cable',
        priceMinor: 100,
        sku: 'CABLE',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
        variants: [
          { attributes: '', id: 'v1', name: 'Black', priceMinor: 100 },
          { attributes: '', id: 'v2', name: 'White', priceMinor: 100 },
        ],
      },
      productId,
    );
    const opening = { at: DateTime.formatIso(t0), productId, reason: 'ADJUSTMENT' };
    const movements = yield* Schema.decodeUnknownEffect(Schema.Array(StockMovementSchema))([
      { ...opening, delta: 17_179_869_183.000002, id: 'opening-v1', variantId: 'v1' },
      { ...opening, delta: 0.999998, id: 'opening-v2', variantId: 'v2' },
    ]);
    const ordered = yield* apply(
      { ...created.state, movements },
      {
        _tag: 'CreateOrder',
        id: 'order-variants',
        lines: [
          { productId, quantity: 0.000002, variantId: 'v1' },
          { productId, quantity: 17_179_869_183, variantId: 'v1' },
          { productId, quantity: 0.999997, variantId: 'v2' },
        ],
        partyId: 'party-1',
      },
      'order-variants',
    );
    expect(stockLevelsOf(ordered.state.movements, productId)).toEqual({
      total: 0.000001,
      variants: new Map([
        ['v1', 0],
        ['v2', 0.000001],
      ]),
    });
    const cancelled = yield* setOrderStatus(ordered.state, 'order-variants', 'CANCELLED', 'cancel-variants');
    expect(stockLevelsOf(cancelled.state.movements, productId)).toEqual({
      total: 17_179_869_184,
      variants: new Map([
        ['v1', 17_179_869_183.000002],
        ['v2', 0.999998],
      ]),
    });
    const received = yield* apply(
      ordered.state,
      { _tag: 'RecordStockMovement', delta: 1, productId, reason: 'RECEIPT', variantId: 'v2' },
      'intervening-receipt',
    );
    expect(stockLevelsOf(received.state.movements, productId).total).toBe(1.000001);
    const cancelledAfterReceipt = yield* setOrderStatus(
      received.state,
      'order-variants',
      'CANCELLED',
      'cancel-received',
    );
    expect(stockLevelsOf(cancelledAfterReceipt.state.movements, productId)).toEqual({
      total: 17_179_869_185,
      variants: new Map([
        ['v1', 17_179_869_183.000002],
        ['v2', 1.999998],
      ]),
    });

    // The same receipt on v1 leaves a representable parent target but an unrepresentable v1 target.
    const receivedOnV1 = yield* apply(
      ordered.state,
      { _tag: 'RecordStockMovement', delta: 1, productId, reason: 'RECEIPT', variantId: 'v1' },
      'intervening-v1-receipt',
    );
    const impossible = yield* setOrderStatus(
      receivedOnV1.state,
      'order-variants',
      'CANCELLED',
      'cancel-impossible',
    ).pipe(Effect.flip);
    expect(isConflict(impossible)).toBe(true);
  }),
);

it.effect('cancellation prefers whole credits across variants before splitting a refund', () =>
  Effect.gen(function* preferWholeVariantRefunds() {
    const productId = 'p';
    const created = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'IT',
        lowStockThreshold: 0,
        name: 'Cable',
        priceMinor: 100,
        sku: 'CABLE',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
        variants: [
          { attributes: '', id: 'v1', name: 'Black', priceMinor: 100 },
          { attributes: '', id: 'v2', name: 'White', priceMinor: 100 },
        ],
      },
      productId,
    );
    const opening = { at: DateTime.formatIso(t0), productId, reason: 'ADJUSTMENT' };
    const movements = yield* Schema.decodeUnknownEffect(Schema.Array(StockMovementSchema))([
      { ...opening, delta: 8_589_934_590.000006, id: 'opening-v1', variantId: 'v1' },
      { ...opening, delta: 0.000014, id: 'opening-v2', variantId: 'v2' },
    ]);
    const ordered = yield* apply(
      { ...created.state, movements },
      {
        _tag: 'CreateOrder',
        id: 'variant-order',
        lines: [
          { productId, quantity: 0.000001, variantId: 'v2' },
          { productId, quantity: 0.000001, variantId: 'v1' },
          { productId, quantity: 0.000001, variantId: 'v2' },
          { productId, quantity: 8_589_934_590, variantId: 'v1' },
        ],
        partyId: 'party-1',
      },
      'variant-order',
    );
    const received = yield* apply(
      ordered.state,
      { _tag: 'RecordStockMovement', delta: 2, productId, reason: 'RECEIPT', variantId: 'v2' },
      'intervening-receipt',
    );
    expect(onHand(received.state, productId)).toBe(2.000017);
    const cancelled = yield* setOrderStatus(received.state, 'variant-order', 'CANCELLED', 'cancel-variant');
    expect(
      cancelled.state.movements
        .slice(received.state.movements.length)
        .map(({ delta, variantId }) => [variantId, delta]),
    ).toEqual([
      ['v2', 0.000002],
      ['v1', 8_589_934_590.000001],
    ]);
    expect(stockLevelsOf(cancelled.state.movements, productId)).toEqual({
      total: 8_589_934_592.00002,
      variants: new Map([
        ['v1', 8_589_934_590.000006],
        ['v2', 2.000014],
      ]),
    });
  }),
);

const sourceStock = (stock: readonly number[], sourceUpdatedAt = t0): CommandInput => ({
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product',
  erpCode: 'BATCH',
  lifecycle: 'ACTIVE',
  name: 'Imported product',
  sourceRecordId: 'product:erpId:BATCH',
  sourceUpdatedAt: DateTime.formatIso(sourceUpdatedAt),
  variants: stock.map((stockOnHand, index) => ({
    catalogVariantId: `catalog-variant-${index}`,
    priceNetMinor: 100,
    sku: `BATCH-${index}`,
    stockOnHand,
  })),
});

const sourceRefundOrder = Effect.fn('Test.sourceRefundOrder')(function* sourceRefundOrder(
  owed: readonly number[],
  importedStock: readonly number[],
) {
  const opened = yield* apply(empty, sourceStock([...owed, 0]), 'import-product');
  const product = yield* Effect.fromNullishOr(opened.state.products[0]);
  const productId = product.id;
  const variants = yield* Effect.fromNullishOr(product.variants);
  const lines = variants.flatMap(({ id: variantId }, index) => {
    const quantity = owed[index];
    return quantity === undefined || quantity === 0 || variantId === undefined
      ? []
      : [{ productId, quantity, variantId }];
  });
  const order = yield* apply(
    opened.state,
    { _tag: 'CreateOrder', id: 'variant-order', lines, partyId: 'party-1' },
    'variant-order',
  );
  expect(onHand(order.state, productId)).toBe(0);
  const imported = yield* apply(order.state, sourceStock(importedStock, t1), 'import-stock', t1);
  return { imported, productId, variantIds: variants.map(({ id }) => id) };
});

for (const [otherCredit, final] of [
  [0.009999, 68_719_476_736.01],
  [999_999.999999, 68_720_476_736],
] as const) {
  it.effect(`cancellation rejects an off-grid variant credit alongside ${otherCredit}`, () =>
    Effect.gen(function* rejectOffGridCredit() {
      const opening = 68_719_476_736;
      const owed = [0.000001, otherCredit];
      const { imported, productId } = yield* sourceRefundOrder(owed, [0, 0, opening]);
      expect(onHand(imported.state, productId)).toBe(opening);
      expect(exactStockDelta(String(opening), String(final), owed)).toBe(true);
      const error = yield* setOrderStatus(imported.state, 'variant-order', 'CANCELLED', 'cancel-order').pipe(
        Effect.flip,
      );
      expect(error).toMatchObject({ reason: 'Stock change cannot be represented at six decimal places' });
    }),
  );
}

it.effect('cancellation rejects credits smaller than any exact parent step even on the six-place grid', () =>
  Effect.gen(function* rejectTinyCredits() {
    const opening = 17_179_869_184;
    const owed = [...Array.from({ length: 10 }, () => 1), 0.000001, 0.000001, 0.000001, 0.000001];
    const { imported, productId } = yield* sourceRefundOrder(owed, [...owed.map(() => 0), opening]);
    expect(onHand(imported.state, productId)).toBe(opening);
    expect(exactStockDelta(String(opening), String(17_179_869_194.000004), owed)).toBe(true);
    const error = yield* setOrderStatus(imported.state, 'variant-order', 'CANCELLED', 'cancel-order').pipe(Effect.flip);
    expect(error).toMatchObject({ reason: 'Stock change cannot be represented at six decimal places' });
  }),
);

it.effect('cancellation still splits credits on the coarser parent grid', () =>
  Effect.gen(function* splitOnParentGrid() {
    const opening = 68_719_476_736;
    const { imported, productId, variantIds } = yield* sourceRefundOrder([0.00001, 0.00004], [0, 0, opening]);
    const [a, b, c] = variantIds;
    const cancelled = yield* setOrderStatus(imported.state, 'variant-order', 'CANCELLED', 'cancel-order');
    expect(cancelled.state.movements.slice(imported.state.movements.length).map(({ delta }) => delta)).toEqual([
      0.00002, 0.00001, 0.00002,
    ]);
    expect(stockLevelsOf(cancelled.state.movements, productId)).toEqual({
      total: 68_719_476_736.00005,
      variants: new Map([
        [a, 0.00001],
        [b, 0.00004],
        [c, opening],
      ]),
    });
  }),
);

it.effect('order edits split debits on the coarser parent grid and can release the same stock', () =>
  Effect.gen(function* splitDebitsOnParentGrid() {
    const opening = 68_719_476_736;
    const opened = yield* apply(empty, sourceStock([0.00001, 0.00004, opening + 1]), 'import-product');
    const product = yield* Effect.fromNullishOr(opened.state.products[0]);
    const productId = product.id;
    const a = yield* Effect.fromNullishOr(product.variants?.[0]?.id);
    const b = yield* Effect.fromNullishOr(product.variants?.[1]?.id);
    const c = yield* Effect.fromNullishOr(product.variants?.[2]?.id);
    const line = { productId, quantity: 1, variantId: c };
    const order = yield* placeOrder(opened.state, 'variant-order', [line], 'variant-order');
    const existing = yield* Effect.fromNullishOr(order.state.orders[0]);
    expect(onHand(order.state, productId)).toBe(68_719_476_736.00005);

    // Exercise the native planner with the exact mirror of the coarse-grid refund, below the edit ingress minimum.
    const edited = yield* evolveMerchandiseState(
      order.state,
      {
        _tag: 'EditOrder',
        id: existing.id,
        lines: [line, { productId, quantity: 0.00001, variantId: a }, { productId, quantity: 0.00004, variantId: b }],
      },
      { actor, now: t1, resourceId: 'edit-order', tax: TEST_TAX },
    );
    const debits = edited.state.movements.slice(order.state.movements.length);
    expect(debits.map(({ delta, variantId }) => [variantId, delta])).toEqual([
      [b, -0.00002],
      [a, -0.00001],
      [b, -0.00002],
    ]);
    expect(
      debits.map((_, index) =>
        onHand({ ...order.state, movements: [...order.state.movements, ...debits.slice(0, index + 1)] }, productId),
      ),
    ).toEqual([68_719_476_736.00003, 68_719_476_736.00002, opening]);
    expect(stockLevelsOf(edited.state.movements, productId)).toEqual({
      total: opening,
      variants: new Map([
        [a, 0],
        [b, 0],
        [c, opening],
      ]),
    });

    const reversed = yield* apply(
      edited.state,
      { _tag: 'EditOrder', id: existing.id, lines: [line] },
      'reverse-edit',
      t1,
    );
    expect(stockLevelsOf(reversed.state.movements, productId)).toEqual(stockLevelsOf(order.state.movements, productId));
    const cancelled = yield* setOrderStatus(edited.state, existing.id, 'CANCELLED', 'cancel-edited');
    expect(stockLevelsOf(cancelled.state.movements, productId)).toEqual(
      stockLevelsOf(opened.state.movements, productId),
    );
  }),
);

it.effect('order edits split a debit below a binade to make a finer credit possible', () =>
  Effect.gen(function* splitDebitBeforeCredit() {
    const sourceC = 68_719_476_735.99994;
    const { imported, productId, variantIds } = yield* sourceRefundOrder(
      [0.00001, 1, 1],
      [0, 0.000004, 0.000056, sourceC],
    );
    const [creditId, aId, bId, c] = variantIds;
    const credit = yield* Effect.fromNullishOr(creditId);
    const a = yield* Effect.fromNullishOr(aId);
    const b = yield* Effect.fromNullishOr(bId);
    expect(onHand(imported.state, productId)).toBe(68_719_476_736);
    const edited = yield* apply(
      imported.state,
      {
        _tag: 'EditOrder',
        id: 'variant-order',
        lines: [
          { productId, quantity: 1.000004, variantId: a },
          { productId, quantity: 1.000056, variantId: b },
        ],
      },
      'edit-mixed',
      t1,
    );
    const movements = edited.state.movements.slice(imported.state.movements.length);
    expect(movements[0]?.variantId).toBe(b);
    expect(movements[0]?.delta).toBeLessThan(0);
    expect(movements[0]?.delta).toBeGreaterThan(-0.000056);
    expect(movements.every(({ delta, variantId }) => (variantId === credit ? delta > 0 : delta < 0))).toBe(true);
    expect(stockLevelsOf(edited.state.movements, productId)).toEqual({
      total: 68_719_476_735.99995,
      variants: new Map([
        [credit, 0.00001],
        [a, 0],
        [b, 0],
        [c, sourceC],
      ]),
    });
  }),
);

it.effect('order edits find exact partial debits between the preferred decimal cuts', () =>
  Effect.gen(function* findDescendingNativeEndpoint() {
    const { imported, productId, variantIds } = yield* sourceRefundOrder(
      [1, 0, 1],
      [34_359_738_368.00105, 34_359_738_367.99887, 68_719_476_736.00185],
    );
    const [aId, c, bId] = variantIds;
    const a = yield* Effect.fromNullishOr(aId);
    const b = yield* Effect.fromNullishOr(bId);
    expect(onHand(imported.state, productId)).toBe(137_438_953_472.00177);
    const edited = yield* apply(
      imported.state,
      {
        _tag: 'EditOrder',
        id: 'variant-order',
        lines: [
          { productId, quantity: 1.00002, variantId: a },
          { productId, quantity: 1.00029, variantId: b },
        ],
      },
      'edit-descending',
      t1,
    );
    expect(
      edited.state.movements.slice(imported.state.movements.length).map(({ delta, variantId }) => [variantId, delta]),
    ).toEqual([
      [b, -0.00003],
      [b, -0.00012],
      [a, -0.00002],
      [b, -0.00014],
    ]);
    expect(stockLevelsOf(edited.state.movements, productId)).toEqual({
      total: 137_438_953_472.00146,
      variants: new Map([
        [a, 34_359_738_368.00103],
        [c, 34_359_738_367.99887],
        [b, 68_719_476_736.00156],
      ]),
    });
  }),
);

it.effect('order edits reject a debit key off the reachable parent grid even when the net target fits', () =>
  Effect.gen(function* rejectOffGridDebit() {
    const opening = 68_719_476_736;
    const { imported, productId, variantIds } = yield* sourceRefundOrder([1, 1], [0.000001, 0.009999, opening]);
    const a = yield* Effect.fromNullishOr(variantIds[0]);
    const b = yield* Effect.fromNullishOr(variantIds[1]);
    expect(onHand(imported.state, productId)).toBe(68_719_476_736.01);
    const error = yield* apply(
      imported.state,
      {
        _tag: 'EditOrder',
        id: 'variant-order',
        lines: [
          { productId, quantity: 1.000001, variantId: a },
          { productId, quantity: 1.009999, variantId: b },
        ],
      },
      'edit-impossible',
      t1,
    ).pipe(Effect.flip);
    expect(error).toMatchObject({ reason: 'Stock change cannot be represented at six decimal places' });
  }),
);

it.effect('order edits reject an impossible seven-micro debit before searching a million-unit sibling', () =>
  Effect.gen(function* rejectImpossibleMicroDebit() {
    const sourceC = 34_359_738_367.999992;
    const { imported, productId, variantIds } = yield* sourceRefundOrder(
      [1, 1.000007],
      [0.000007, 999_999.000001, sourceC],
    );
    const a = yield* Effect.fromNullishOr(variantIds[0]);
    const b = yield* Effect.fromNullishOr(variantIds[1]);
    expect(stockLevelsOf(imported.state.movements, productId)).toEqual({
      total: 34_360_738_367,
      variants: new Map([
        [a, 0.000007],
        [b, 999_999.000001],
        [variantIds[2], sourceC],
      ]),
    });
    // Both variants can end at zero and the parent can end exactly on 2^35. Every
    // prefix must stay at or above it, where no movement partition can debit A.
    expect(exactStockDelta('34360738367', '34359738368', [-0.000007, -999_998.999993])).toBe(true);
    const error = yield* apply(
      imported.state,
      {
        _tag: 'EditOrder',
        id: 'variant-order',
        lines: [
          { productId, quantity: 1.000007, variantId: a },
          { productId, quantity: 1_000_000, variantId: b },
        ],
      },
      'edit-impossible-residue',
      t1,
    ).pipe(Effect.flip);
    expect(error).toMatchObject({ reason: 'Stock change cannot be represented at six decimal places' });
  }),
);

for (const [microUnits, aDebit, bDebit] of [
  [13, 0.000013, 0.000056],
  [17, 0.000017, 0.000058],
] as const) {
  it.effect(`order edits can split a ${microUnits}-micro debit on the same parent grid`, () =>
    Effect.gen(function* splitMicroDebit() {
      const sourceC = 34_359_738_368.000015;
      const { imported, productId, variantIds } = yield* sourceRefundOrder([1, 1], [aDebit, bDebit, sourceC]);
      const a = yield* Effect.fromNullishOr(variantIds[0]);
      const b = yield* Effect.fromNullishOr(variantIds[1]);
      const edited = yield* apply(
        imported.state,
        {
          _tag: 'EditOrder',
          id: 'variant-order',
          lines: [
            { productId, quantity: 1 + aDebit, variantId: a },
            { productId, quantity: 1 + bDebit, variantId: b },
          ],
        },
        'edit-split-residue',
        t1,
      );
      const aSteps = edited.state.movements
        .slice(imported.state.movements.length)
        .filter(({ variantId }) => variantId === a);
      expect(aSteps.length).toBeGreaterThan(1);
      expect(
        exactStockDelta(
          String(aDebit),
          '0',
          aSteps.map(({ delta }) => delta),
        ),
      ).toBe(true);
      expect(stockLevelsOf(edited.state.movements, productId)).toEqual({
        total: sourceC,
        variants: new Map([
          [a, 0],
          [b, 0],
          [variantIds[2], sourceC],
        ]),
      });
    }),
  );
}

it.effect('order edits consider all pending debits before pruning a seven-micro credit', () =>
  Effect.gen(function* allowCombinedDebitsIntoFinerBinade() {
    const sourceC = 34_359_738_367.999985;
    const { imported, productId, variantIds } = yield* sourceRefundOrder(
      [0.000007, 1, 1],
      [0, 0.000015, 0.000015, sourceC],
    );
    const a = yield* Effect.fromNullishOr(variantIds[1]);
    const b = yield* Effect.fromNullishOr(variantIds[2]);
    // Neither 15-micro debit alone could bring the parent below 2^35.
    expect(onHand(imported.state, productId)).toBe(34_359_738_368.000015);
    const edited = yield* apply(
      imported.state,
      {
        _tag: 'EditOrder',
        id: 'variant-order',
        lines: [
          { productId, quantity: 1.000015, variantId: a },
          { productId, quantity: 1.000015, variantId: b },
        ],
      },
      'edit-mixed-residue',
      t1,
    );
    expect(stockLevelsOf(edited.state.movements, productId)).toEqual({
      total: 34_359_738_367.999992,
      variants: new Map([
        [variantIds[0], 0.000007],
        [a, 0],
        [b, 0],
        [variantIds[3], sourceC],
      ]),
    });
  }),
);

it.effect('order edits can debit below a binade before issuing a finer credit', () =>
  Effect.gen(function* editIntoFinerParentBalance() {
    const sourceC = 68_719_476_735.998985;
    const debit = 0.001015;
    const { imported, productId, variantIds } = yield* sourceRefundOrder([0.000005, 0], [0, debit, sourceC]);
    const [a, b] = variantIds;
    const bId = yield* Effect.fromNullishOr(b);
    expect(onHand(imported.state, productId)).toBe(68_719_476_736);
    const edited = yield* apply(
      imported.state,
      { _tag: 'EditOrder', id: 'variant-order', lines: [{ productId, quantity: debit, variantId: bId }] },
      'edit-variant',
      t1,
    );
    expect(
      edited.state.movements.slice(imported.state.movements.length).map(({ delta, variantId }) => [variantId, delta]),
    ).toEqual([
      [b, -debit],
      [a, 0.000005],
    ]);
    expect(onHand(edited.state, productId)).toBe(68_719_476_735.99899);
  }),
);

it.effect('cancellation finds an exact partial credit between the preferred decimal cuts', () =>
  Effect.gen(function* findNativeEndpoint() {
    const { imported, productId, variantIds } = yield* sourceRefundOrder(
      [0.00002, 0.00029],
      [34_359_738_368.0011, 68_719_476_736.00145, 34_359_738_367.99891],
    );
    const [a, b, c] = variantIds;
    const cancelled = yield* setOrderStatus(imported.state, 'variant-order', 'CANCELLED', 'cancel-order');
    expect(
      cancelled.state.movements
        .slice(imported.state.movements.length)
        .map(({ delta, variantId }) => [variantId, delta]),
    ).toEqual([
      [b, 0.00014],
      [a, 0.00002],
      [b, 0.00015],
    ]);
    expect(stockLevelsOf(cancelled.state.movements, productId)).toEqual({
      total: 137_438_953_472.00177,
      variants: new Map([
        [a, 34_359_738_368.00112],
        [b, 68_719_476_736.00174],
        [c, 34_359_738_367.99891],
      ]),
    });
  }),
);

it.effect('cancellation backtracks when the first eligible partial credit strands other variants', () =>
  Effect.gen(function* backtrackVariantRefund() {
    const opened = yield* apply(empty, sourceStock([0.000002, 0.000013, 0]), 'import-product');
    const product = yield* Effect.fromNullishOr(opened.state.products[0]);
    const a = yield* Effect.fromNullishOr(product.variants?.[0]?.id);
    const b = yield* Effect.fromNullishOr(product.variants?.[1]?.id);
    const c = yield* Effect.fromNullishOr(product.variants?.[2]?.id);
    const productId = product.id;
    const ordered = yield* apply(
      opened.state,
      {
        _tag: 'CreateOrder',
        id: 'variant-order',
        lines: [
          { productId, quantity: 0.000002, variantId: a },
          ...[0.000002, 0.000006, 0.000005].map((quantity) => ({ productId, quantity, variantId: b })),
        ],
        partyId: 'party-1',
      },
      'variant-order',
    );
    expect(onHand(ordered.state, productId)).toBe(0);
    const imported = yield* apply(ordered.state, sourceStock([0, 0, 17_179_869_184], t1), 'import-stock', t1);
    expect(onHand(imported.state, productId)).toBe(17_179_869_184);
    const cancelled = yield* setOrderStatus(imported.state, 'variant-order', 'CANCELLED', 'cancel-variants');
    // A 10-micro credit fits first, but neither variant can advance from that prefix.
    expect(
      cancelled.state.movements
        .slice(imported.state.movements.length)
        .map(({ delta, variantId }) => [variantId, delta]),
    ).toEqual([
      [b, 0.000008],
      [a, 0.000002],
      [b, 0.000005],
    ]);
    expect(stockLevelsOf(cancelled.state.movements, productId)).toEqual({
      total: 17_179_869_184.000015,
      variants: new Map([
        [a, 0.000002],
        [b, 0.000013],
        [c, 17_179_869_184],
      ]),
    });
  }),
);

it.effect('cancellation separates the exact fractional tail from a large refund after a source adjustment', () =>
  Effect.gen(function* cancelMixedScaleRefund() {
    const opened = yield* apply(empty, sourceStock([17_179_869_184.000004]), 'import-product');
    const productId = yield* Effect.fromNullishOr(opened.state.products[0]?.id);
    const ordered = yield* placeOrder(
      opened.state,
      'plain-order',
      [17_179_869_184, 0.000001, 0.000001].map((quantity) => ({ productId, quantity })),
      'plain-order',
    );
    expect(onHand(ordered.state, productId)).toBeCloseTo(0.000002, 6);
    const imported = yield* apply(ordered.state, sourceStock([8_589_934_592.000002], t1), 'import-stock', t1);
    expect(imported.state.movements.at(-1)?.delta).toBe(8_589_934_592);
    const cancelled = yield* setOrderStatus(imported.state, 'plain-order', 'CANCELLED', 'cancel-order');
    expect(cancelled.state.movements.slice(imported.state.movements.length).map(({ delta }) => delta)).toEqual([
      0.000002, 17_179_869_184,
    ]);
    expect(onHand(cancelled.state, productId)).toBeCloseTo(25_769_803_776.000004, 6);
  }),
);

it.effect('cancellation finds partial credits at the current parent and variant precision', () =>
  Effect.gen(function* cancelAtNativePrecision() {
    const opened = yield* apply(empty, sourceStock([0.000267, 0.000328]), 'import-product');
    const product = yield* Effect.fromNullishOr(opened.state.products[0]);
    const a = yield* Effect.fromNullishOr(product.variants?.[0]?.id);
    const b = yield* Effect.fromNullishOr(product.variants?.[1]?.id);
    const productId = product.id;
    const ordered = yield* apply(
      opened.state,
      {
        _tag: 'CreateOrder',
        id: 'variant-order',
        lines: [
          { productId, quantity: 0.000267, variantId: a },
          { productId, quantity: 0.000328, variantId: b },
        ],
        partyId: 'party-1',
      },
      'variant-order',
    );
    const imported = yield* apply(
      ordered.state,
      sourceStock([17_179_869_184.000343, 17_179_869_184.000267], t1),
      'import-stock',
      t1,
    );
    expect(onHand(imported.state, productId)).toBeCloseTo(34_359_738_368.00061, 6);
    const cancelled = yield* setOrderStatus(imported.state, 'variant-order', 'CANCELLED', 'cancel-variants');
    expect(stockLevelsOf(cancelled.state.movements, productId)).toEqual({
      total: 34_359_738_368.001205,
      variants: new Map([
        [a, 17_179_869_184.00061],
        [b, 17_179_869_184.000595],
      ]),
    });
  }),
);

it.effect('ChangeOrderStatus follows the order lifecycle and rejects skipped steps', () =>
  Effect.gen(function* case10() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const stocked = yield* receive(created.state, 'product-1', 5, 'rec-1');
    const ordered = yield* placeOrder(stocked.state, 'order-1', [{ productId: 'product-1', quantity: 1 }], 'ord-1');
    const skipped = yield* setOrderStatus(ordered.state, 'order-1', 'SHIPPED', 'st-1').pipe(Effect.flip);
    expect(isConflict(skipped)).toBe(true);
    const confirmed = yield* setOrderStatus(ordered.state, 'order-1', 'CONFIRMED', 'st-2');
    const shipped = yield* setOrderStatus(confirmed.state, 'order-1', 'SHIPPED', 'st-3');
    const delivered = yield* setOrderStatus(shipped.state, 'order-1', 'DELIVERED', 'st-4');
    expect(delivered.state.orders[0]?.status).toBe('DELIVERED');
    const cancelDelivered = yield* setOrderStatus(delivered.state, 'order-1', 'CANCELLED', 'st-5').pipe(Effect.flip);
    expect(isConflict(cancelDelivered)).toBe(true);
  }),
);

it.effect('BulkUpdateProducts applies a whole-CZK percent change and a category in one command', () =>
  Effect.gen(function* case11() {
    const first = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const second = yield* addProduct(first.state, 'product-2', 'MYS-1', 1050);
    const bulk = yield* apply(
      second.state,
      {
        _tag: 'BulkUpdateProducts',
        ids: ['product-1', 'product-2'],
        patch: { category: 'Hardware', priceChangePercent: 10 },
      },
      'bulk-1',
      t1,
    );
    const [a, b] = bulk.state.products;
    expect(bulk.entityIds).toEqual(['product-1', 'product-2']);
    expect(a?.currentPriceMinor).toBe(21_900);
    expect(b?.currentPriceMinor).toBe(1200);
    expect(a?.category).toBe('Hardware');
    expect(a?.priceHistory).toHaveLength(2);
    expect(b?.priceHistory[1]?.effectiveFrom).toEqual(t1);
  }),
);

it.effect('BulkUpdateProducts fails as a whole when one id is unknown', () =>
  Effect.gen(function* case12() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 19_900);
    const error = yield* apply(
      created.state,
      { _tag: 'BulkUpdateProducts', ids: ['product-1', 'missing'], patch: { active: false } },
      'bulk-1',
    ).pipe(Effect.flip);
    expect(isNotFound(error)).toBe(true);
  }),
);

it('percent price changes round half-up to whole CZK', () => {
  expect(percentChangedPriceMinor(19_900, 10)).toBe(21_900);
  expect(percentChangedPriceMinor(1050, 10)).toBe(1200);
  expect(percentChangedPriceMinor(19_900, -10)).toBe(17_900);
});

it('order totals take VAT once per rate in whole minor units', () => {
  const totals = orderTotals({
    lines: [
      { quantity: 1, unitPriceMinor: 1050, vatRate: 21 },
      { quantity: 1, unitPriceMinor: 1000, vatRate: 0 },
    ],
  });
  // 1050 at 21 % is 220.5, rounded half-up to 221; the 0 % line adds nothing.
  expect(totals).toEqual({ totalMinor: 2271, totalVatMinor: 221 });
});

it.effect('old JSONB products decode and metadata roundtrips and clears without changing snapshots or stock', () =>
  Effect.gen(function* metadataCompatibility() {
    const created = yield* addProduct(empty, 'product-1', 'KAB-1', 1050);
    const stocked = yield* receive(created.state, 'product-1', 4, 'receipt-1');
    const ordered = yield* placeOrder(stocked.state, 'order-1', [{ productId: 'product-1', quantity: 1 }], 'order-1');
    const oldJson = yield* Schema.encodeEffect(MerchandiseStateSchema)(ordered.state);
    const oldState = yield* Schema.decodeUnknownEffect(MerchandiseStateSchema)(oldJson);
    expect(oldState.products[0]?.description).toBeUndefined();
    const patch = {
      description: 'Long description',
      heightMm: 10,
      lengthMm: 100,
      shortDescription: 'Short description',
      variants: [{ attributes: 'Colour: black', name: 'Black' }],
      weightGrams: 120,
      widthMm: 50,
    };
    const edited = yield* apply(oldState, { _tag: 'UpdateProduct', id: 'product-1', patch }, 'edit-1', t1);
    const encoded = yield* Schema.encodeEffect(MerchandiseStateSchema)(edited.state);
    const decoded = yield* Schema.decodeUnknownEffect(MerchandiseStateSchema)(encoded);
    expect(encoded.products[0]).toMatchObject(patch);
    expect(decoded.products[0]?.priceHistory).toEqual(oldState.products[0]?.priceHistory);
    expect(decoded.orders).toEqual(oldState.orders);
    expect(decoded.movements).toEqual(oldState.movements);
    const cleared = yield* apply(
      decoded,
      {
        _tag: 'UpdateProduct',
        id: 'product-1',
        patch: {
          description: '',
          heightMm: null,
          lengthMm: null,
          shortDescription: '',
          variants: [],
          weightGrams: null,
          widthMm: null,
        },
      },
      'clear-1',
      t1,
    );
    const clearedJson = yield* Schema.encodeEffect(MerchandiseStateSchema)(cleared.state);
    const clearedState = yield* Schema.decodeUnknownEffect(MerchandiseStateSchema)(clearedJson);
    expect(clearedJson.products[0]).toMatchObject({
      description: '',
      lengthMm: null,
      variants: [],
      weightGrams: null,
    });
    expect(clearedState.orders).toEqual(oldState.orders);
  }),
);

it('metadata takes decimals and rejects negative and excessive measurements and unnamed variants', () => {
  const valid = Schema.is(MerchandiseCommandSchema);
  const base = { _tag: 'UpdateProduct', id: productIdOf('p') } as const;
  expect(valid({ ...base, patch: { weightGrams: Option.some(7.07) } })).toBe(true);
  for (const weightGrams of [-1, 0, 1_000_000_001]) {
    expect(valid({ ...base, patch: { weightGrams: Option.some(weightGrams) } })).toBe(false);
  }
  expect(valid({ ...base, patch: { variants: [{ attributes: '', name: '' }] } })).toBe(false);
  expect(valid({ ...base, patch: { description: 'x'.repeat(20_001) } })).toBe(false);
  expect(
    valid({ ...base, patch: { variants: Array.from({ length: 1001 }, () => ({ attributes: '', name: 'A' })) } }),
  ).toBe(false);
});

it('unit gross prices use the same half-up VAT arithmetic for zero and non-zero rates', () => {
  expect(orderTotals({ lines: [{ quantity: 1, unitPriceMinor: 1050, vatRate: 21 }] })).toEqual({
    totalMinor: 1271,
    totalVatMinor: 221,
  });
  expect(orderTotals({ lines: [{ quantity: 1, unitPriceMinor: 1050, vatRate: 0 }] })).toEqual({
    totalMinor: 1050,
    totalVatMinor: 0,
  });
});

it.effect('CreateProduct retains informational metadata and encodes optional measurements', () =>
  Effect.gen(function* createMetadata() {
    const change = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'IT',
        description: 'Description',
        heightMm: null,
        lowStockThreshold: 0,
        name: 'Cable',
        priceMinor: 1050,
        sku: 'CABLE',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
        variants: [{ attributes: 'Colour: black', name: 'Black' }],
        weightGrams: 100,
      },
      'metadata-product',
    );
    const encoded = yield* Schema.encodeEffect(MerchandiseStateSchema)(change.state);
    expect(encoded.products[0]).toMatchObject({
      description: 'Description',
      heightMm: null,
      variants: [{ attributes: 'Colour: black', name: 'Black' }],
      weightGrams: 100,
    });
  }),
);

const bulkMembershipState = Schema.decodeUnknownSync(MerchandiseStateSchema)({
  categories: [
    {
      description: '',
      hasChildren: true,
      heading: 'Primary',
      id: 'r',
      imageAlt: '',
      imageSrc: '',
      longDescription: '',
      name: 'Primary',
      parentId: null,
      position: 0,
      slug: 'primary',
    },
    {
      description: '',
      hasChildren: false,
      heading: 'Child',
      id: 'c',
      imageAlt: '',
      imageSrc: '',
      longDescription: '',
      name: 'Child',
      parentId: 'r',
      position: 0,
      slug: 'child',
    },
    {
      description: '',
      hasChildren: false,
      heading: 'Secondary',
      id: 's',
      imageAlt: '',
      imageSrc: '',
      longDescription: '',
      name: 'Secondary',
      parentId: null,
      position: 1,
      slug: 'secondary',
    },
  ],
  movements: [],
  orders: [],
  products: ['one', 'two'].map((id) => ({
    active: true,
    category: 'Primary',
    categoryId: 'r',
    categoryPathIds: ['r'],
    createdAt: '2026-10-05T10:00:00.000Z',
    currentPriceMinor: 100,
    id,
    lowStockThreshold: 0,
    name: id,
    priceHistory: [],
    sku: id,
    taxClassificationCode: 'cz.vat.standard',
    unit: 'ks',
    updatedAt: '2026-10-05T10:00:00.000Z',
  })),
});

it('Bulk native category fields retain the existing finite command bounds and wire representation', () => {
  const wire: CommandInput = {
    _tag: 'BulkUpdateProducts',
    ids: ['one'],
    patch: { additionalCategoryIds: ['s'], categoryId: 'r' },
  };
  expect(
    Schema.toEquivalence(Schema.toEncoded(MerchandiseCommandSchema))(
      Schema.encodeSync(MerchandiseCommandSchema)(decodeCommand(wire)),
      wire,
    ),
  ).toBe(true);
  expect(Schema.is(MerchandiseCommandSchema)({ ...wire, ids: [] })).toBe(false);
  expect(Schema.is(MerchandiseCommandSchema)({ ...wire, ids: Array.from({ length: 500 }, () => 'one') })).toBe(true);
  expect(Schema.is(MerchandiseCommandSchema)({ ...wire, ids: Array.from({ length: 501 }, () => 'one') })).toBe(false);
  expect(Schema.is(MerchandiseCommandSchema)({ ...wire, patch: { additionalCategoryIds: [12] } })).toBe(false);
});

it.effect('Bulk native membership deduplicates products, audits, retains on a move, and removes explicitly', () =>
  Effect.gen(function* bulkNativeCategoryMemberships() {
    const added = yield* apply(
      bulkMembershipState,
      {
        _tag: 'BulkUpdateProducts',
        ids: ['one', 'one', 'two'],
        patch: { additionalCategoryIds: ['s', 'r', 's'], categoryId: 'r' },
      },
      'bulk-add',
      t1,
    );
    expect(added.entityIds).toEqual(['one', 'two']);
    for (const product of added.state.products) {
      expect(product.categoryId).toBe('r');
      expect(product.additionalCategoryIds).toEqual(['s']);
      expect(product.categoryPathIds).toEqual(['r', 's']);
      expect(product.contentHistory?.at(-1)?.fields).toEqual(['Další kategorie']);
      expect(product.currentPriceMinor).toBe(100);
      expect(product.priceHistory).toEqual([]);
    }
    const moved = yield* apply(
      added.state,
      {
        _tag: 'BulkUpdateProducts',
        ids: ['one', 'two'],
        patch: { categoryId: 'c' },
      },
      'bulk-move',
      t1,
    );
    expect(moved.state.products.every((product) => product.categoryPathIds?.join(',') === 'c,r,s')).toBe(true);
    const removed = yield* apply(
      moved.state,
      {
        _tag: 'BulkUpdateProducts',
        ids: ['one', 'two'],
        patch: { additionalCategoryIds: [] },
      },
      'bulk-remove',
      t1,
    );
    for (const product of removed.state.products) {
      expect(product.categoryId).toBe('c');
      expect(product.categoryPathIds).toEqual(['c', 'r']);
      expect(product.additionalCategoryIds).toEqual([]);
      expect(product.contentHistory?.at(-1)?.fields).toEqual(['Další kategorie']);
    }
  }),
);

it.effect('Bulk native assignment rejects mixed display fields and any invalid product/category without mutation', () =>
  Effect.gen(function* invalidBulkNativeMemberships() {
    const before = yield* Schema.encodeEffect(MerchandiseStateSchema)(bulkMembershipState);
    const mixed = yield* Effect.flip(
      apply(
        bulkMembershipState,
        {
          _tag: 'BulkUpdateProducts',
          ids: ['one', 'two'],
          patch: { additionalCategoryIds: ['s'], category: 'Legacy display', categoryId: 'r' },
        },
        'bulk-mixed',
        t1,
      ),
    );
    expect(isConflict(mixed)).toBe(true);
    const unknownProduct = yield* Effect.flip(
      apply(
        bulkMembershipState,
        {
          _tag: 'BulkUpdateProducts',
          ids: ['one', 'missing'],
          patch: { additionalCategoryIds: ['s'] },
        },
        'bulk-unknown-product',
        t1,
      ),
    );
    expect(isNotFound(unknownProduct)).toBe(true);
    const unknownCategory = yield* Effect.flip(
      apply(
        bulkMembershipState,
        {
          _tag: 'BulkUpdateProducts',
          ids: ['one', 'two'],
          patch: { additionalCategoryIds: ['missing'] },
        },
        'bulk-unknown-category',
        t1,
      ),
    );
    expect(isConflict(unknownCategory)).toBe(true);
    expect(yield* Schema.encodeEffect(MerchandiseStateSchema)(bulkMembershipState)).toEqual(before);
  }),
);

it.effect('requires product stock reconciliation before adding the first sellable variant', () =>
  Effect.gen(function* firstVariantWithStock() {
    const created = yield* addProduct(empty, 'stocked-parent', 'PARENT', 100);
    const stocked = yield* receive(created.state, 'stocked-parent', 3, 'parent-stock');
    const command: CommandInput = {
      _tag: 'UpdateProduct',
      id: 'stocked-parent',
      patch: { variants: [{ attributes: '', id: 'new-variant', name: 'New', priceMinor: 100 }] },
    };
    const refused = yield* apply(stocked.state, command, 'add-first-variant').pipe(Effect.flip);
    expect(isConflict(refused)).toBe(true);
    expect(onHand(stocked.state, 'stocked-parent')).toBe(3);
    const reconciled = yield* apply(
      stocked.state,
      { _tag: 'RecordStockMovement', delta: -3, productId: 'stocked-parent', reason: 'ADJUSTMENT' },
      'reconcile-parent',
    );
    const accepted = yield* apply(reconciled.state, command, 'add-after-reconciliation');
    expect(accepted.state.products[0]?.variants?.[0]?.id).toBe('new-variant');
  }),
);

it.effect('refuses to remove a stocked variant even while another variant remains', () =>
  Effect.gen(function* removingStockedVariant() {
    const created = yield* addProduct(empty, 'variant-stock', 'VARIANT-STOCK', 100);
    const first = { attributes: '', id: 'stocked-variant', name: 'Stocked', priceMinor: 100 };
    const second = { attributes: '', id: 'empty-variant', name: 'Empty', priceMinor: 200 };
    const variants = yield* apply(
      created.state,
      { _tag: 'UpdateProduct', id: 'variant-stock', patch: { variants: [first, second] } },
      'add-variants',
    );
    const stocked = yield* apply(
      variants.state,
      { _tag: 'RecordStockMovement', delta: 3, productId: 'variant-stock', reason: 'RECEIPT', variantId: first.id },
      'stock-variant',
    );
    for (const remaining of [[], [second], [{ attributes: '', id: first.id, name: first.name }]]) {
      const refused = yield* apply(
        stocked.state,
        { _tag: 'UpdateProduct', id: 'variant-stock', patch: { variants: remaining } },
        'remove-stocked',
      ).pipe(Effect.flip);
      expect(isConflict(refused)).toBe(true);
    }
    const accepted = yield* apply(
      stocked.state,
      { _tag: 'UpdateProduct', id: 'variant-stock', patch: { variants: [first] } },
      'remove-empty',
    );
    expect(accepted.state.products[0]?.variants).toHaveLength(1);
    expect(accepted.state.movements).toBe(stocked.state.movements);
  }),
);

it.effect('refuses a bulk price selection containing sellable variants instead of changing unused parent prices', () =>
  Effect.gen(function* bulkVariantPriceRefusal() {
    const parent = yield* addProduct(empty, 'bulk-plain', 'PLAIN', 1000);
    const created = yield* addProduct(parent.state, 'bulk-variant', 'VARIANT', 2000);
    const variants = yield* apply(
      created.state,
      {
        _tag: 'UpdateProduct',
        id: 'bulk-variant',
        patch: {
          variants: [{ attributes: '', id: 'bulk-v1', name: 'Sellable', priceMinor: 3000 }],
        },
      },
      'bulk-variants',
    );
    const refused = yield* apply(
      variants.state,
      { _tag: 'BulkUpdateProducts', ids: ['bulk-plain', 'bulk-variant'], patch: { priceChangePercent: 10 } },
      'bulk-price-change',
    ).pipe(Effect.flip);
    expect(isConflict(refused)).toBe(true);
    expect(variants.state.products.map((product) => product.currentPriceMinor)).toEqual([1000, 2000]);
    const accepted = yield* apply(
      variants.state,
      { _tag: 'BulkUpdateProducts', ids: ['bulk-plain'], patch: { priceChangePercent: 10 } },
      'plain-price-change',
    );
    expect(accepted.state.products[0]?.currentPriceMinor).toBe(1100);
    expect(accepted.state.products[1]).toBe(variants.state.products[1]);
  }),
);

it.effect('scales gross and net discount tiers by their respective base price ratios', () =>
  Effect.gen(function* discountedTierRepricing() {
    const created = yield* addProduct(empty, 'tiered-base', 'TIERED', 1000);
    const tier = { minimumQuantity: 10, priceExcludingVatMinor: 800, priceMinor: 968 };
    const tiered: MerchandiseState = {
      ...created.state,
      products: created.state.products.map((product) => ({ ...product, priceTiers: [tier] })),
    };
    const repriced = yield* apply(tiered, { _tag: 'ChangePrice', id: 'tiered-base', priceMinor: 2000 }, 'tier-reprice');
    expect(repriced.state.products[0]?.priceTiers).toEqual([
      { minimumQuantity: 10, priceExcludingVatMinor: 1600, priceMinor: 1936 },
    ]);
    expect(repriced.state.products[0]?.priceTiers?.[0]?.priceMinor).not.toBe(2420);
    const historicalGross: MerchandiseState = {
      ...created.state,
      products: created.state.products.map((product) => ({
        ...product,
        grossPriceMinor: 1100,
        priceTiers: [{ ...tier, priceMinor: 880 }],
      })),
    };
    const currentGross = yield* apply(
      historicalGross,
      { _tag: 'ChangePrice', id: 'tiered-base', priceMinor: 2000 },
      'reprice-historical-gross',
    );
    expect(currentGross.state.products[0]?.priceTiers?.[0]).toMatchObject({
      priceExcludingVatMinor: 1600,
      priceMinor: 1936,
    });
    const variant = yield* apply(
      created.state,
      {
        _tag: 'UpdateProduct',
        id: 'tiered-base',
        patch: {
          variants: [{ attributes: '', id: 'tier-v1', name: 'Tiered', priceMinor: 1000, priceTiers: [tier] }],
        },
      },
      'add-tier-variant',
    );
    const changedVariant = yield* apply(
      variant.state,
      {
        _tag: 'ChangePrice',
        id: 'tiered-base',
        priceMinor: 2000,
        variantId: 'tier-v1',
      },
      'variant-tier-reprice',
    );
    expect(changedVariant.state.products[0]?.variants?.[0]?.priceTiers).toEqual([
      { minimumQuantity: 10, priceExcludingVatMinor: 1600, priceMinor: 1936 },
    ]);
  }),
);

it.effect('records fractional manual receipts and issues without rounding the quantity', () =>
  Effect.gen(function* fractionalManualMovements() {
    const created = yield* addProduct(empty, 'fraction-product', 'FRACTION', 1000);
    const received = yield* receive(created.state, 'fraction-product', 0.3, 'fraction-receipt');
    const first = yield* apply(
      received.state,
      {
        _tag: 'RecordStockMovement',
        delta: -0.1,
        productId: 'fraction-product',
        reason: 'ISSUE',
      },
      'fraction-issue-1',
    );
    const second = yield* apply(
      first.state,
      {
        _tag: 'RecordStockMovement',
        delta: -0.2,
        productId: 'fraction-product',
        reason: 'ISSUE',
      },
      'fraction-issue-2',
    );
    expect(second.state.movements.map((movement) => movement.delta)).toEqual([0.3, -0.1, -0.2]);
    expect(onHand(second.state, 'fraction-product')).toBe(0);
    const refused = yield* apply(
      second.state,
      {
        _tag: 'RecordStockMovement',
        delta: -0.001,
        productId: 'fraction-product',
        reason: 'ISSUE',
      },
      'fraction-overdraw',
    ).pipe(Effect.flip);
    expect(isConflict(refused)).toBe(true);
  }),
);

it('rejects manual movements that are non-finite, unbounded or more precise than stock', () => {
  const encodedCommand = Schema.is(Schema.toEncoded(MerchandiseCommandSchema));
  const command = { _tag: 'RecordStockMovement', productId: 'fraction-product', reason: 'RECEIPT' } as const;
  expect(encodedCommand({ ...command, delta: 0.125 })).toBe(true);
  for (const delta of [Number.NaN, Number.POSITIVE_INFINITY, 1_000_001, -1_000_001, 0.0000001]) {
    expect(encodedCommand({ ...command, delta })).toBe(false);
  }
});

it.effect('requires an explicit bounded SKU when a generated variant SKU would exceed the order contract', () =>
  Effect.gen(function* boundedVariantSku() {
    const created = yield* addProduct(empty, 'long-sku-product', 'P'.repeat(64), 1000);
    const variant = { attributes: '', id: 'V'.repeat(300), name: 'Long identity', priceMinor: 1000 };
    const command: CommandInput = { _tag: 'UpdateProduct', id: 'long-sku-product', patch: { variants: [variant] } };
    const refused = yield* apply(created.state, command, 'too-long-generated-sku').pipe(Effect.flip);
    expect(isConflict(refused)).toBe(true);
    const accepted = yield* apply(
      created.state,
      {
        _tag: 'UpdateProduct',
        id: 'long-sku-product',
        patch: { variants: [{ ...variant, sku: 'S'.repeat(64) }] },
      },
      'explicit-bounded-sku',
    );
    expect(accepted.state.products[0]?.variants?.[0]?.sku).toHaveLength(64);
    const stocked = yield* apply(
      accepted.state,
      {
        _tag: 'RecordStockMovement',
        delta: 1,
        productId: 'long-sku-product',
        reason: 'RECEIPT',
        variantId: variant.id,
      },
      'bounded-sku-stock',
    );
    const ordered = yield* apply(
      stocked.state,
      {
        _tag: 'CreateOrder',
        id: 'bounded-sku-order',
        lines: [{ productId: 'long-sku-product', quantity: 1, variantId: variant.id }],
        partyId: 'party-1',
      },
      'bounded-sku-order',
    );
    expect(Schema.is(MerchandiseStateSchema)(ordered.state)).toBe(true);
    expect(ordered.state.orders[0]?.lines[0]?.sku).toHaveLength(64);
  }),
);

it.effect('refuses tier repricing without a usable old base price instead of inventing tier prices', () =>
  Effect.gen(function* noBaseForTierRatio() {
    const created = yield* addProduct(empty, 'zero-tier-base', 'ZERO-TIER', 0);
    const tier = { minimumQuantity: 10, priceExcludingVatMinor: 0, priceMinor: 0 };
    const tiered: MerchandiseState = {
      ...created.state,
      products: created.state.products.map((product) => ({ ...product, priceTiers: [tier] })),
    };
    const refused = yield* apply(
      tiered,
      { _tag: 'ChangePrice', id: 'zero-tier-base', priceMinor: 1000 },
      'zero-ratio',
    ).pipe(Effect.flip);
    expect(isConflict(refused)).toBe(true);
    expect(tiered.products[0]?.priceTiers).toEqual([tier]);
  }),
);
