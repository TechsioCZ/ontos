import { DateTime, Effect, Result, Schema } from 'effect';
import { ImportSourceCatalogPayloadSchema } from '../../shared/actions/import-source-catalog.ts';
import { assert, expect, it } from 'effect-rstest';
import { MerchandiseCommandSchema, MerchandiseLifecycleConflict } from '../../shared/actions/apply-command.ts';
import { hydrateProducts, productRowsOf } from '../../src/services/merchandise-store.ts';
import { stockLevelsOf } from '../../src/services/stock-levels.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const originalTime = DateTime.makeUnsafe('2026-11-20T10:00:00Z');
const changedTime = DateTime.makeUnsafe('2026-11-21T10:00:00Z');
const newerTime = DateTime.makeUnsafe('2026-11-22T10:00:00Z');
const empty: MerchandiseState = { movements: [], orders: [], products: [] };
const source = {
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product-1',
  erpCode: 'ERP-1',
  lifecycle: 'ACTIVE',
  name: 'ERP product',
  sourceRecordId: 'product:erpId:ERP-1',
  sourceUpdatedAt: '2026-11-20T10:00:00Z',
  variants: [{ catalogVariantId: 'catalog-variant-1', priceNetMinor: 10_000, sku: 'ERP-V1', stockOnHand: 7 }],
} as const;
const apply = (
  state: MerchandiseState,
  command: typeof MerchandiseCommandSchema.Encoded,
  resourceId: string,
  now = originalTime,
) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), {
    actor,
    now,
    resourceId,
    tax: TEST_TAX,
  });
const nativeProduct = {
  _tag: 'CreateProduct',
  active: true,
  category: 'Staff category',
  lowStockThreshold: 0,
  name: 'Staff title',
  priceMinor: 9000,
  sku: 'ERP-1',
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
} as const;

it.effect(
  'the public source import refuses excess quantity precision before normalization and preserves exact accepted balances',
  () =>
    Effect.gen(function* exactSourceQuantity() {
      for (const stockOnHand of [0.9999999, 1_000_000_000.0000001]) {
        const command = { ...source, variants: [{ ...source.variants[0], stockOnHand }] };
        expect(
          Result.isFailure(
            Schema.decodeUnknownResult(ImportSourceCatalogPayloadSchema)({
              command,
              expectedRevision: 0,
              sourceRequestDigest: 'a'.repeat(64),
            }),
          ),
        ).toBe(true);
        expect(Result.isFailure(Schema.decodeUnknownResult(MerchandiseCommandSchema)(command))).toBe(true);
      }
      for (const stockOnHand of [0.999999, 10_000_000_000.000011]) {
        const command = { ...source, variants: [{ ...source.variants[0], stockOnHand }] };
        expect(
          Result.isSuccess(
            Schema.decodeUnknownResult(ImportSourceCatalogPayloadSchema)({
              command,
              expectedRevision: 0,
              sourceRequestDigest: 'a'.repeat(64),
            }),
          ),
        ).toBe(true);
        const created = yield* apply(empty, command, `exact-source-${String(stockOnHand)}`);
        expect(created.state.movements.map(({ delta }) => delta)).toEqual([stockOnHand]);
      }
      expect(empty.movements).toEqual([]);
    }),
);

it.effect('creates the source product once and preserves the state on an identical later sweep', () =>
  Effect.gen(function* replaySourceProduct() {
    const created = yield* apply(empty, source, 'first');
    expect(created.sourceUpsert?.outcome).toBe('CREATED');
    const [product] = created.state.products;
    expect(product?.currentPriceMinor).toBe(10_000);
    expect(product?.published).toBe(true);
    expect(product?.catalogVariantId).toBe('catalog-variant-1');
    expect(created.state.movements.map(({ delta }) => delta)).toEqual([7]);
    const replay = yield* apply(created.state, source, 'replay', changedTime);
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(replay.state).toBe(created.state);
  }),
);

it.effect('updates a source-owned display name without changing identity, price or stock and replays unchanged', () =>
  Effect.gen(function* renameSourceProduct() {
    // The source-copy boundary supplies the current Czech localized name, not Catalog's immutable creation name.
    const initial = { ...source, name: 'Vrut DIN 7997 A2 4 × 20' };
    const created = yield* apply(empty, initial, 'initial-czech-name');
    const [before] = created.state.products;
    expect(before?.name).toBe(initial.name);
    const renamed = {
      ...initial,
      name: 'Vrut zápustný DIN 7997 A2 4 × 20',
      sourceUpdatedAt: '2026-11-21T10:00:00Z',
    };
    const updated = yield* apply(created.state, renamed, 'updated-czech-name', changedTime);
    expect(updated.sourceUpsert?.outcome).toBe('UPDATED');
    expect(updated.state.products).toHaveLength(1);
    const [after] = updated.state.products;
    expect(after?.name).toBe(renamed.name);
    expect(after?.id).toBe(before?.id);
    expect(after?.slug).toBe(before?.slug);
    expect(after?.sku).toBe(before?.sku);
    expect(after?.catalogProductId).toBe(source.catalogProductId);
    expect(after?.catalogVariantId).toBe(source.variants[0].catalogVariantId);
    expect(after?.createdAt).toEqual(before?.createdAt);
    expect(after?.updatedAt).toEqual(changedTime);
    expect(after?.currentPriceMinor).toBe(before?.currentPriceMinor);
    expect(after?.priceHistory).toBe(before?.priceHistory);
    expect(updated.state.movements).toBe(created.state.movements);
    expect(updated.state.orders).toBe(created.state.orders);
    const replay = yield* apply(updated.state, renamed, 'repeated-czech-name', newerTime);
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(replay.state).toBe(updated.state);
  }),
);

it.effect('updates the source price and records only the difference in on-hand', () =>
  Effect.gen(function* changeSourceFigures() {
    const created = yield* apply(empty, source, 'first');
    const updated = yield* apply(
      created.state,
      {
        ...source,
        variants: [{ ...source.variants[0], priceNetMinor: 12_000, stockOnHand: 4 }],
      },
      'second',
      changedTime,
    );
    expect(updated.sourceUpsert?.outcome).toBe('UPDATED');
    expect(updated.state.products[0]?.currentPriceMinor).toBe(12_000);
    expect(updated.state.products[0]?.priceHistory).toHaveLength(2);
    expect(updated.state.movements.map(({ delta }) => delta)).toEqual([7, -3]);
  }),
);

it.effect('keeps source variant identities and replays a product with multiple variants without a write', () =>
  Effect.gen(function* replayVariants() {
    const command = {
      ...source,
      variants: [source.variants[0], { ...source.variants[0], catalogVariantId: 'catalog-variant-2', sku: 'ERP-V2' }],
    };
    const created = yield* apply(empty, command, 'first');
    expect(created.state.products[0]?.variants?.map(({ catalogVariantId }) => catalogVariantId)).toEqual([
      'catalog-variant-1',
      'catalog-variant-2',
    ]);
    const replay = yield* apply(created.state, command, 'replay', changedTime);
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(replay.state).toBe(created.state);
  }),
);

it.effect('does not create a new product or stock movement without an accepted price', () =>
  Effect.gen(function* refuseUnpricedProduct() {
    const result = yield* apply(
      empty,
      {
        ...source,
        variants: [{ ...source.variants[0], priceNetMinor: null }],
      },
      'unpriced',
    );
    expect(result.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(result.state).toBe(empty);
  }),
);

it.effect('takes an existing source row off sale when the ERP price is not sellable, and back on with a price', () =>
  Effect.gen(function* unsellablePrice() {
    const created = yield* apply(empty, source, 'priced');
    expect(created.state.products[0]?.published).toBe(true);
    const imprecise = { ...source, variants: [{ ...source.variants[0], priceNetMinor: null }] };
    const offSale = yield* apply(created.state, imprecise, 'imprecise', changedTime);
    expect(offSale.sourceUpsert?.outcome).toBe('UPDATED');
    expect(offSale.state.products[0]?.published).toBe(false);
    const repriced = yield* apply(offSale.state, source, 'repriced', newerTime);
    expect(repriced.state.products[0]?.published).toBe(true);
  }),
);

it.effect('treats either sign of a zero variant price as an unchanged source value', () =>
  Effect.gen(function* replayZeroPrice() {
    const zeroVariant = {
      ...source.variants[0],
      catalogVariantId: 'catalog-variant-2',
      priceNetMinor: 0,
      sku: 'ERP-V2',
    };
    const created = yield* apply(empty, { ...source, variants: [source.variants[0], zeroVariant] }, 'first');
    const replay = yield* apply(
      created.state,
      {
        ...source,
        variants: [source.variants[0], { ...zeroVariant, priceNetMinor: -0 }],
      },
      'replay',
      changedTime,
    );
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(replay.state).toBe(created.state);
  }),
);

it.effect('links the SKU holder while preserving its staff title and category', () =>
  Effect.gen(function* linkNativeProduct() {
    const native = yield* apply(empty, nativeProduct, 'native');
    const linked = yield* apply(native.state, source, 'link');
    expect(linked.state.products).toHaveLength(1);
    const [product] = linked.state.products;
    expect(product?.id).toBe('native');
    expect(product?.name).toBe(nativeProduct.name);
    expect(product?.category).toBe(nativeProduct.category);
    expect(product?.currentPriceMinor).toBe(10_000);
    expect(product?.importedVia).toBe('symmy');
    expect(product?.catalogVariantId).toBe('catalog-variant-1');
    expect(linked.state.movements.map(({ delta }) => delta)).toEqual([7]);
  }),
);

it.effect('preserves staff-authored names on an existing SKU link when the localized source name changes', () =>
  Effect.gen(function* preserveLinkedStaffName() {
    const native = yield* apply(empty, nativeProduct, 'native');
    const linked = yield* apply(native.state, { ...source, name: 'Vrut DIN 7997 A2' }, 'initial-source-link');
    const renamed = {
      ...source,
      name: 'Vrut zápustný DIN 7997 A2',
      sourceUpdatedAt: '2026-11-21T10:00:00Z',
    };
    const updated = yield* apply(linked.state, renamed, 'renamed-linked-source', changedTime);
    expect(updated.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(updated.state).toBe(linked.state);
    const [product] = updated.state.products;
    expect(product?.id).toBe('native');
    expect(product?.name).toBe(nativeProduct.name);
    expect(product?.category).toBe(nativeProduct.category);
    expect(product?.catalogProductId).toBe(source.catalogProductId);
    expect(product?.catalogVariantId).toBe(source.variants[0].catalogVariantId);
    expect(product?.currentPriceMinor).toBe(10_000);
    expect(updated.state.movements).toBe(linked.state.movements);
    const replay = yield* apply(updated.state, renamed, 'repeat-renamed-linked-source', newerTime);
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(replay.state).toBe(updated.state);
  }),
);

it.effect(
  'preserves the DIN2642 native parent and all four existing item references while linking their own canonical variants',
  () =>
    Effect.gen(function* linkExistingNativeVariants() {
      const items = [
        { id: 'item-33637', priceMinor: 43_608, sku: '3f264228050000054' },
        { id: 'item-33356', priceMinor: 44_571, sku: '3f264228050000603' },
        { id: 'item-32733', priceMinor: 50_768, sku: '3f264228065000761' },
        { id: 'item-32996', priceMinor: 60_499, sku: '3f264228080000889' },
      ];
      const created = yield* apply(
        empty,
        {
          ...nativeProduct,
          sku: '3f264228',
          variants: items.map((item) => ({ ...item, attributes: '', name: item.sku })),
        },
        'product-32729',
      );
      const stocked = yield* Effect.reduce(
        items,
        () => created.state,
        (state, item, index) =>
          apply(
            state,
            {
              _tag: 'RecordStockMovement',
              delta: 1,
              productId: 'product-32729',
              reason: 'RECEIPT',
              variantId: item.id,
            },
            `item-opening-${String(index)}`,
          ).pipe(Effect.map((result) => result.state)),
      );
      const order = yield* apply(
        stocked,
        {
          _tag: 'CreateOrder',
          id: 'existing-variant-order',
          lines: items.map(({ id }) => ({ productId: 'product-32729', quantity: 1, variantId: id })),
          partyId: 'party-1',
        },
        'existing-variant-order',
      );
      const command = {
        ...source,
        erpCode: '3f264228',
        variants: items.map((item, index) => ({
          catalogVariantId: `catalog-variant-${String(index)}`,
          priceNetMinor: 2000 + index,
          sku: item.sku,
          stockOnHand: index + 1,
        })),
      };
      const linked = yield* apply(order.state, command, 'link-native-container', changedTime);
      expect(linked.sourceUpsert?.outcome).toBe('UPDATED');
      expect(linked.state.products).toHaveLength(1);
      const [parent] = linked.state.products;
      expect(parent?.id).toBe('product-32729');
      expect(parent?.catalogProductId).toBe(source.catalogProductId);
      expect(parent?.catalogVariantId).toBeUndefined();
      expect(parent?.currentPriceMinor).toBe(nativeProduct.priceMinor);
      expect(
        parent?.variants?.map(({ catalogVariantId, id, priceMinor, sku }) => ({
          catalogVariantId,
          id,
          priceMinor,
          sku,
        })),
      ).toEqual(
        items.map((item, index) => ({
          catalogVariantId: `catalog-variant-${String(index)}`,
          id: item.id,
          priceMinor: 2000 + index,
          sku: item.sku,
        })),
      );
      expect(linked.state.orders).toBe(order.state.orders);
      expect(
        linked.state.orders[0]?.lines.map(({ productId, unitPriceMinor, variantId }) => ({
          productId,
          unitPriceMinor,
          variantId,
        })),
      ).toEqual(
        items.map((item) => ({ productId: 'product-32729', unitPriceMinor: item.priceMinor, variantId: item.id })),
      );
      const replay = yield* apply(linked.state, command, 'replay-native-container', newerTime);
      expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
      expect(replay.state).toBe(linked.state);
    }),
);

it.effect('retires the imported row and restores it when the source becomes active again', () =>
  Effect.gen(function* restoreImportedProduct() {
    const created = yield* apply(empty, source, 'first');
    const retired = yield* apply(created.state, { ...source, lifecycle: 'RETIRED' }, 'retire', changedTime);
    expect(retired.state.products[0]?.active).toBe(false);
    expect(retired.state.products[0]?.demoArchive).toBeDefined();
    const restored = yield* apply(retired.state, source, 'restore', newerTime);
    expect(restored.state.products[0]?.active).toBe(true);
    expect(restored.state.products[0]?.demoArchive).toBeUndefined();
    expect(restored.state.movements).toHaveLength(1);
  }),
);

it.effect('a retired source unlinks a native SKU holder without archiving its shop row', () =>
  Effect.gen(function* retireLinkedProduct() {
    const native = yield* apply(empty, nativeProduct, 'native');
    const linked = yield* apply(native.state, source, 'link');
    const retired = yield* apply(linked.state, { ...source, lifecycle: 'RETIRED' }, 'retire', changedTime);
    const [product] = retired.state.products;
    expect(product?.active).toBe(true);
    expect(product?.demoArchive).toBeUndefined();
    expect(product?.importedVia).toBeUndefined();
    expect(product?.catalogProductId).toBeUndefined();
    expect(product?.name).toBe(nativeProduct.name);
  }),
);

it.effect('honors a staff unlink until the source product has changed after it', () =>
  Effect.gen(function* respectStaffUnlink() {
    const native = yield* apply(empty, nativeProduct, 'native');
    const linked = yield* apply(native.state, source, 'link');
    const unlinked = yield* apply(
      linked.state,
      { _tag: 'SetSymmyLink', action: 'UNLINK', id: 'native' },
      'unlink',
      changedTime,
    );
    const refused = yield* apply(unlinked.state, source, 'older-source', newerTime);
    expect(refused.sourceUpsert?.reason).toBe('UNLINKED_BY_STAFF');
    expect(refused.state).toBe(unlinked.state);
    const relinked = yield* apply(
      refused.state,
      { ...source, sourceUpdatedAt: '2026-11-22T10:00:00Z' },
      'new-source',
      newerTime,
    );
    expect(relinked.state.products[0]?.importedVia).toBe('symmy');
    expect(relinked.state.products[0]?.symmyLinkRefusedAt).toBeUndefined();
  }),
);

it.effect('refuses staff unlinking of a row created by the source import', () =>
  Effect.gen(function* keepImportedIdentity() {
    const created = yield* apply(empty, source, 'first');
    const failure = yield* apply(
      created.state,
      {
        _tag: 'SetSymmyLink',
        action: 'UNLINK',
        id: 'symmy-catalog-product-1',
      },
      'unlink',
    ).pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(failure)).toBe(true);
  }),
);

const reloadStock = Effect.fn('Test.reloadStock')(function* reloadStock(state: MerchandiseState) {
  const product = yield* Effect.fromNullishOr(state.products[0]);
  const { row } = yield* productRowsOf(
    { legalEntityId: '20000000-0000-4000-8000-000000000003', tenantId: actor.tenantId },
    product,
    stockLevelsOf(state.movements, product.id),
    TEST_TAX.rates,
    TEST_TAX.held,
  );
  const loaded = yield* hydrateProducts([{ ...row, grossPriceMinor: row.grossPriceMinor ?? null }], [], []);
  const { product: stored } = yield* Effect.fromNullishOr(loaded[0]);
  expect(stored.symmyStock).toEqual(product.symmyStock);
  return { ...state, products: [stored] };
});

const confirmedReplacement = {
  ...source,
  catalogProductId: 'replacement-product',
  erpCode: 'CARD-42',
  sourceContinuation: {
    previousProductId: source.catalogProductId,
    previousSku: source.variants[0].sku,
    previousVariantId: source.variants[0].catalogVariantId,
    rootProductId: source.catalogProductId,
  },
  sourceRecordId: 'product:erpId:CARD-42',
  variants: [{ ...source.variants[0], catalogVariantId: 'replacement-variant', priceNetMinor: 1234 }],
} as const;

it.effect('continues a confirmed ERP item in place without replenishing an intervening sale, even after reload', () =>
  Effect.gen(function* continueSourceItem() {
    const created = yield* apply(empty, source, 'original');
    const before = yield* Effect.fromNullishOr(created.state.products[0]);
    const ordered = yield* apply(
      created.state,
      {
        _tag: 'CreateOrder',
        id: 'existing-order',
        lines: [{ productId: before.id, quantity: 2 }],
        partyId: 'party-1',
      },
      'order',
      changedTime,
    );
    const changed = yield* apply(ordered.state, confirmedReplacement, 'new-erp-identity', newerTime);
    expect(changed.sourceUpsert).toEqual({ outcome: 'UPDATED', productId: before.id });
    expect(changed.state.orders).toBe(ordered.state.orders);
    expect(changed.state.movements.map(({ delta }) => delta)).toEqual([7, -2]);
    expect(changed.state.products).toHaveLength(1);
    expect(changed.state.products[0]).toMatchObject({
      catalogProductId: 'replacement-product',
      catalogVariantId: 'replacement-variant',
      currentPriceMinor: 1234,
      erpCode: 'CARD-42',
      id: before.id,
      sku: before.sku,
      slug: before.slug,
      symmyStock: [{ catalogVariantId: 'replacement-variant', onHand: 7 }],
    });
    const stored = yield* reloadStock(changed.state);
    const replay = yield* apply(stored, confirmedReplacement, 'repeat');
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(replay.state).toBe(stored);
    const stale = yield* apply(stored, source, 'late-previous-source');
    expect(stale.sourceUpsert?.reason).toBe('SOURCE_IDENTITY_CONFLICT');
    expect(stale.state).toBe(stored);
    const renamed = yield* apply(
      stored,
      {
        ...confirmedReplacement,
        variants: [{ ...confirmedReplacement.variants[0], sku: 'NEW-SKU', stockOnHand: 9 }],
      },
      'new-code',
    );
    expect(renamed.state.products).toHaveLength(1);
    expect(renamed.state.products[0]).toMatchObject({ id: before.id, sku: 'NEW-SKU', slug: before.slug });
    expect(renamed.state.movements.map(({ delta }) => delta)).toEqual([7, -2, 4]);
  }),
);

it.effect('refuses an unconfirmed collision, incorrect predecessor, duplicate row or incomplete replacement', () =>
  Effect.gen(function* rejectSourceTakeover() {
    const created = yield* apply(empty, source, 'original');
    const { sourceContinuation, ...unconfirmed } = confirmedReplacement;
    for (const command of [
      unconfirmed,
      { ...confirmedReplacement, sourceContinuation: { ...sourceContinuation, previousVariantId: 'different' } },
      { ...confirmedReplacement, sourceContinuation: { ...sourceContinuation, previousSku: 'different' } },
      { ...confirmedReplacement, variants: [...confirmedReplacement.variants, source.variants[0]] },
    ]) {
      const refused = yield* apply(created.state, command, 'other');
      expect(refused.sourceUpsert?.reason).toBe('SOURCE_IDENTITY_CONFLICT');
      expect(refused.state).toBe(created.state);
    }
    for (const variants of [
      [{ ...confirmedReplacement.variants[0], priceNetMinor: null }],
      [{ ...confirmedReplacement.variants[0], stockOnHand: null }],
    ]) {
      const refused = yield* apply(created.state, { ...confirmedReplacement, variants }, 'incomplete');
      expect(refused.sourceUpsert?.reason).toBe('SOURCE_FIGURES_INCOMPLETE');
      expect(refused.state).toBe(created.state);
    }
    const separate = yield* apply(
      created.state,
      {
        ...unconfirmed,
        variants: [{ ...unconfirmed.variants[0], sku: 'DIFFERENT-SKU' }],
      },
      'second',
    );
    expect(separate.state.products).toHaveLength(2);
    const conflict = yield* apply(separate.state, confirmedReplacement, 'refuse-merge');
    expect(conflict.sourceUpsert?.reason).toBe('SOURCE_IDENTITY_CONFLICT');
    expect(conflict.state).toBe(separate.state);
  }),
);

const replacementAt = (time: DateTime.Utc, position = 'main') => ({
  ...confirmedReplacement,
  variants: [
    {
      ...confirmedReplacement.variants[0],
      sku: 'REVISED',
      stockObservations: { [position]: DateTime.formatIso(time) },
      stockOnHand: 11,
    },
  ],
});

it.effect('requires a current balance before adopting a replacement with its own code', () =>
  Effect.gen(function* priorObservation() {
    const created = yield* apply(
      empty,
      {
        ...source,
        variants: [{ ...source.variants[0], stockObservations: { main: DateTime.formatIso(changedTime) } }],
      },
      'original',
    );
    for (const position of ['main', 'new-position']) {
      const delayed = yield* apply(created.state, replacementAt(originalTime, position), 'old-observation');
      expect(delayed.sourceUpsert?.reason).toBe('SOURCE_FIGURES_INCOMPLETE');
      expect(delayed.state).toBe(created.state);
    }
    const current = yield* apply(created.state, replacementAt(newerTime), 'current');
    expect(current.state.products[0]).toMatchObject({ id: created.state.products[0]?.id, sku: 'REVISED' });
    expect(current.state.movements.map(({ delta }) => delta)).toEqual([7, 4]);
  }),
);

it.effect('a replacement count taken before a sale cannot undo it, even with a new Inventory position', () =>
  Effect.gen(function* saleBeforeHandover() {
    const created = yield* apply(empty, source, 'original');
    const product = yield* Effect.fromNullishOr(created.state.products[0]);
    const ordered = yield* apply(
      created.state,
      { _tag: 'CreateOrder', id: 'later-sale', lines: [{ productId: product.id, quantity: 2 }], partyId: 'party-1' },
      'order',
      changedTime,
    );
    const delayed = yield* apply(ordered.state, replacementAt(originalTime, 'new-position'), 'delayed', newerTime);
    expect(delayed.sourceUpsert?.reason).toBe('SOURCE_FIGURES_INCOMPLETE');
    expect(delayed.state).toBe(ordered.state);
    const fresh = replacementAt(newerTime, 'new-position');
    const updated = yield* apply(delayed.state, fresh, 'fresh', newerTime);
    expect(updated.sourceUpsert?.outcome).toBe('UPDATED');
    expect(updated.state.movements.map(({ delta }) => delta)).toEqual([7, -2, 6]);
    expect((yield* apply(updated.state, fresh, 'repeat', newerTime)).state).toBe(updated.state);
  }),
);

it.effect('a sweep or product refresh cannot replenish an ordered native SKU from the same Inventory balance', () =>
  Effect.gen(function* replayLinkedStock() {
    const sku = '10799700040016';
    const native = yield* apply(empty, { ...nativeProduct, sku }, 'native');
    const stock = {
      ...source.variants[0],
      sku,
      stockObservations: { main: DateTime.formatIso(originalTime) },
      stockOnHand: 577,
    };
    const command = { ...source, variants: [stock] };
    const linked = yield* apply(native.state, command, 'link');
    const ordered = yield* apply(
      linked.state,
      {
        _tag: 'PlaceStorefrontOrder',
        clientRequestId: 'native-sku-order',
        contact: { email: 'orders@example.test', name: 'Example contact' },
        deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
        lines: [{ expectedUnitPriceMinor: 10_000, productId: 'native', quantity: 10 }],
        shippingMethod: 'PPL',
      },
      'order',
      changedTime,
    );
    expect(ordered.storefrontOrder?.outcome).toBe('PLACED');
    expect(ordered.state.movements.map(({ delta }) => delta)).toEqual([577, -10]);
    const product = yield* Effect.fromNullishOr(ordered.state.products[0]);
    const stored = yield* reloadStock(ordered.state);
    expect(stored.products[0]?.symmyStock?.[0]?.observations).toEqual({ main: originalTime });
    const sweep = yield* apply(stored, command, 'sweep', newerTime);
    expect(sweep.state.movements.map(({ delta }) => delta)).toEqual([577, -10]);
    expect(sweep.state).toBe(stored);
    // A delayed reading newer than the checkpoint but no newer than the order is still stale.
    const queued = yield* apply(
      sweep.state,
      {
        ...command,
        variants: [{ ...stock, stockObservations: { main: DateTime.formatIso(changedTime) }, stockOnHand: 580 }],
      },
      'queued-sweep',
      newerTime,
    );
    expect(queued.state.movements).toBe(ordered.state.movements);
    // The deployed row predates the checkpoint. Its first refresh must also preserve the order.
    const { symmyStock: _checkpoint, ...legacy } = product;
    const upgraded = yield* apply({ ...stored, products: [legacy] }, command, 'first-sweep', newerTime);
    expect(upgraded.state.movements).toBe(ordered.state.movements);
    const refresh = yield* apply(
      sweep.state,
      {
        ...command,
        sourceUpdatedAt: DateTime.formatIso(newerTime),
        variants: [{ ...stock, priceNetMinor: 12_000 }],
      },
      'product',
      newerTime,
    );
    expect(refresh.state.products[0]?.currentPriceMinor).toBe(12_000);
    expect(refresh.state.movements).toBe(ordered.state.movements);
    // A freshly published ERP snapshot can still repeat its balance before the sale is exported.
    const republished = yield* apply(
      refresh.state,
      { ...command, variants: [{ ...stock, stockObservations: { main: DateTime.formatIso(newerTime) } }] },
      'republished',
      newerTime,
    );
    expect(republished.state.movements).toBe(ordered.state.movements);
    expect(republished.state.products[0]?.symmyStock?.[0]?.observations).toEqual({ main: newerTime });
    const updated = yield* apply(
      refresh.state,
      {
        ...command,
        variants: [{ ...stock, stockObservations: { main: DateTime.formatIso(newerTime) }, stockOnHand: 580 }],
      },
      'receipt',
      newerTime,
    );
    expect(updated.state.movements.map(({ delta }) => delta)).toEqual([577, -10, 13]);
    const reloaded = yield* reloadStock(updated.state);
    const delayed = yield* apply(reloaded, command, 'delayed-sweep', newerTime);
    expect(delayed.state).toBe(reloaded);
    expect(delayed.state.products[0]?.symmyStock?.[0]?.observations).toEqual({ main: newerTime });
    const undated = yield* apply(
      delayed.state,
      { ...command, variants: [{ ...source.variants[0], sku, stockOnHand: 590 }] },
      'undated',
      newerTime,
    );
    expect(undated.state).toBe(reloaded);
  }),
);

it.effect('an imported variant remembers even a zero-delta source change independently of its siblings', () =>
  Effect.gen(function* replaySourceStock() {
    const [first] = source.variants;
    const second = { ...first, catalogVariantId: 'second', sku: 'second' };
    const seeded = yield* apply(empty, { ...source, variants: [first, second] }, 'seed');
    const order = (id: string) => ({
      _tag: 'CreateOrder' as const,
      id,
      lines: [
        { productId: `symmy-${source.catalogProductId}`, quantity: 1, variantId: `symmy-${first.catalogVariantId}` },
      ],
      partyId: 'party-1',
    });
    const ordered = yield* apply(seeded.state, order('first'), 'first');
    const counted = { ...first, stockOnHand: 6 };
    const matched = yield* apply(ordered.state, { ...source, variants: [counted, second] }, 'match');
    expect(matched.state.movements).toBe(ordered.state.movements);
    const again = yield* apply(matched.state, order('again'), 'again');
    const copied = yield* apply(again.state, { ...source, variants: [counted, { ...second, stockOnHand: 9 }] }, 'poll');
    expect(copied.state.movements.map(({ delta }) => delta)).toEqual([7, 7, -1, -1, 2]);
    const returned = yield* apply(
      copied.state,
      { ...source, variants: [first, { ...second, stockOnHand: 9 }] },
      'return',
    );
    expect(returned.state.movements.map(({ delta }) => delta)).toEqual([7, 7, -1, -1, 2, 2]);
  }),
);

it.effect('the ERP description replaces the shop text when sent, an empty one clears it, a left-out one keeps it', () =>
  Effect.gen(function* sourceDescription() {
    const created = yield* apply(empty, { ...source, description: 'Původní popis z Abry' }, 'described');
    expect(created.state.products[0]?.description).toBe('Původní popis z Abry');
    const changed = yield* apply(
      created.state,
      { ...source, description: 'Nový popis z Abry', sourceUpdatedAt: '2026-11-21T10:00:00Z' },
      'redescribed',
      changedTime,
    );
    expect(changed.sourceUpsert?.outcome).toBe('UPDATED');
    expect(changed.state.products[0]?.description).toBe('Nový popis z Abry');
    const kept = yield* apply(
      changed.state,
      { ...source, sourceUpdatedAt: '2026-11-21T10:00:00Z' },
      'kept',
      changedTime,
    );
    expect(kept.state.products[0]?.description).toBe('Nový popis z Abry');
    const cleared = yield* apply(
      changed.state,
      { ...source, description: '', sourceUpdatedAt: '2026-11-22T10:00:00Z' },
      'cleared',
      newerTime,
    );
    expect(cleared.sourceUpsert?.outcome).toBe('UPDATED');
    expect(cleared.state.products[0]).not.toHaveProperty('description');
  }),
);

it.effect('edits a linked native group and one variant without replacing siblings or ERP facts', () =>
  Effect.gen(function* nativeContent() {
    const group = yield* apply(
      empty,
      {
        ...nativeProduct,
        images: ['https://www.akros.cz/data/group.jpg'],
        sku: 'group',
        variants: [
          { attributes: 'A', name: 'First', priceMinor: 111, sku: 'ERP-V1' },
          { attributes: 'B', name: 'Second', priceMinor: 222, sku: 'ERP-V2' },
        ],
      },
      'native',
    );
    const linked = yield* apply(group.state, source, 'link');
    const [before] = linked.state.products;
    assert.ok(before?.variants);
    const edit = {
      _tag: 'UpdateNativeProduct',
      expectedUpdatedAt: DateTime.formatIso(originalTime),
      id: 'native',
      patch: {
        description: 'Popis',
        localized: { en: { name: 'Group' } },
        name: 'Změněná skupina',
        variants: [{ id: 'native-v1', name: 'Změněná varianta' }],
      },
    } as const;
    const updated = yield* apply(linked.state, edit, 'edit', changedTime);
    const [after] = updated.state.products;
    assert.ok(after?.variants);
    expect(after.name).toBe(edit.patch.name);
    expect(after.localized?.en?.name).toBe('Group');
    expect(after.description).toBe('Popis');
    expect(after.images).toEqual(before.images);
    expect(after.variants[0]?.catalogVariantId).toBe('catalog-variant-1');
    expect(after.variants).toEqual([{ ...before.variants[0], name: 'Změněná varianta' }, before.variants[1]]);
    expect(updated.state.movements).toBe(linked.state.movements);
    const again = yield* apply(
      updated.state,
      { ...source, name: 'Another card title', variants: [{ ...source.variants[0], priceNetMinor: 411 }] },
      'next-price',
      newerTime,
    );
    expect(again.state.products[0]?.name).toBe(edit.patch.name);
    expect(again.state.products[0]?.variants?.[0]).toMatchObject({
      grossPriceMinor: 497,
      name: 'Změněná varianta',
      priceMinor: 411,
    });
    const variant = { attributes: 'C', name: 'Third', priceMinor: 333, sku: 'ERP-V3' };
    const added = yield* apply(updated.state, { ...edit, patch: { addVariants: [variant] } }, 'more', newerTime);
    expect(added.state.products[0]?.variants?.[2]).toMatchObject({ ...variant, id: 'more-v3' });
    for (const patch of [
      { variants: [{ description: 'wrong group', id: 'foreign' }] },
      {
        variants: [
          { id: 'native-v2', name: 'A' },
          { id: 'native-v2', name: 'B' },
        ],
      },
      { addVariants: [{ ...variant, sku: 'erp-v1' }] },
    ] as const) {
      expect(Result.isFailure(yield* Effect.result(apply(updated.state, { ...edit, patch }, 'bad')))).toBe(true);
    }
    expect(
      Result.isFailure(yield* Effect.result(apply(updated.state, { ...nativeProduct, sku: 'erp-v2' }, 'duplicate'))),
    ).toBe(true);
  }),
);
