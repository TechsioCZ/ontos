// SEO texts staff enter survive every ERP (ABRA through Symmy) write: the regular product sync, a full re-import and
// the native catalog import. Only an explicit migration edit (`replaceSeo`) replaces them.
import { DateTime, Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import {
  ImportNativeRowSchema,
  MerchandiseCommandSchema,
  MerchandiseLifecycleConflict,
} from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState, evolveNativeRows } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const input = {
  actor: {
    principalId: '20000000-0000-4000-8000-000000000002',
    tenantId: '20000000-0000-4000-8000-000000000001',
  },
  now: DateTime.makeUnsafe('2027-01-01T10:00:00Z'),
  tax: TEST_TAX,
};
const empty: MerchandiseState = { categories: [], movements: [], orders: [], products: [] };
const seo = { seoDescription: 'Ruční SEO popis', seoTitle: 'Ruční SEO titulek' };
const source = {
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product-1',
  description: 'Popis z ABRY',
  erpCode: 'ERP-1',
  lifecycle: 'ACTIVE',
  name: 'Název z ABRY',
  sourceRecordId: 'product:erpId:ERP-1',
  variants: [{ catalogVariantId: 'catalog-variant-1', priceNetMinor: 10_000, sku: 'ERP-1', stockOnHand: 7 }],
} as const;
const renamed = { ...source, description: 'Nový popis z ABRY', name: 'Nový název z ABRY' } as const;
const native = {
  _tag: 'CreateProduct',
  active: true,
  category: 'Import',
  lowStockThreshold: 0,
  name: 'Název v e-shopu',
  priceMinor: 9000,
  sku: 'ERP-1',
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
} as const;
const category = {
  _tag: 'CreateCategory',
  id: 'category-1',
  name: 'Kategorie z ABRY',
  parentId: null,
  position: 0,
  slug: 'kategorie',
} as const;

const apply = (state: MerchandiseState, command: typeof MerchandiseCommandSchema.Encoded, resourceId: string) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), { ...input, resourceId });
const decodeRow = Schema.decodeSync(ImportNativeRowSchema);
const importRows = (state: MerchandiseState, rows: readonly (typeof ImportNativeRowSchema.Encoded)[]) =>
  evolveNativeRows(
    { revision: 0, state, synced: false },
    rows.map((row) => decodeRow(row)),
    { ...input, resourceId: 'native' },
  );
const onlyProduct = ({ products }: MerchandiseState) => {
  const [product] = products;
  assert.ok(product);
  expect(products).toHaveLength(1);
  return product;
};
const editOf = (
  state: MerchandiseState,
  patch: Extract<typeof ImportNativeRowSchema.Encoded, { readonly _tag: 'UpdateNativeProduct' }>['patch'],
) => {
  const { id, updatedAt } = onlyProduct(state);
  return { _tag: 'UpdateNativeProduct', expectedUpdatedAt: DateTime.formatIso(updatedAt), id, patch } as const;
};

it.effect(
  'the regular sync and a full re-import change the ERP name and description and keep the staff SEO texts',
  () =>
    Effect.gen(function* syncedProduct() {
      const imported = yield* apply(empty, source, 'import');
      const { id } = onlyProduct(imported.state);
      const edited = yield* apply(imported.state, { _tag: 'UpdateProduct', id, patch: seo }, 'staff');
      const synced = yield* apply(edited.state, renamed, 'sync');
      expect(synced.sourceUpsert?.outcome).toBe('UPDATED');
      expect(onlyProduct(synced.state)).toMatchObject({ ...seo, description: renamed.description, name: renamed.name });
      // A full re-import sends every product again, also one the ERP retired and brought back.
      const retired = yield* apply(synced.state, { ...renamed, lifecycle: 'RETIRED' }, 'retire');
      const again = yield* apply(retired.state, source, 'again');
      expect(onlyProduct(again.state)).toMatchObject({ ...seo, description: source.description, name: source.name });
    }),
);

it.effect('linking a shop product to the ERP and every later sync keep its staff SEO texts', () =>
  Effect.gen(function* linkedProduct() {
    const created = yield* importRows(empty, [{ ...native, ...seo }]);
    const linked = yield* apply(created.state, source, 'link');
    expect(onlyProduct(linked.state)).toMatchObject({ ...seo, importedVia: 'symmy' });
    const synced = yield* apply(
      linked.state,
      { ...renamed, variants: [{ ...source.variants[0], priceNetMinor: 11_000 }] },
      'sync',
    );
    expect(onlyProduct(synced.state)).toMatchObject({ ...seo, currentPriceMinor: 11_000 });
  }),
);

it.effect('no ERP write changes a category staff edited, and a repeated native import is refused', () =>
  Effect.gen(function* keptCategory() {
    const created = yield* importRows(empty, [category, { ...native, ...seo, categoryId: category.id }]);
    const edited = yield* apply(
      created.state,
      {
        _tag: 'UpdateCategory',
        id: category.id,
        patch: { description: 'Ruční popis kategorie', heading: 'Ruční nadpis', name: 'Ruční titulek kategorie' },
      },
      'staff',
    );
    const linked = yield* apply(edited.state, { ...source, categoryName: 'Kategorie z ABRY' }, 'link');
    const synced = yield* apply(linked.state, { ...renamed, categoryName: 'Jiná kategorie z ABRY' }, 'sync');
    // The whole category record stays as staff saved it, so any field it has or gets is covered.
    expect(synced.state.categories).toEqual(edited.state.categories);
    for (const row of [
      { ...category, name: 'Přejmenováno v ABŘE' },
      { ...native, name: 'Přejmenováno v ABŘE' },
    ]) {
      const refused = yield* importRows(synced.state, [row]).pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(refused)).toBe(true);
    }
  }),
);

it.effect('a catalog update fills empty SEO texts and refuses to change or clear filled ones', () =>
  Effect.gen(function* nativeUpdate() {
    const created = yield* importRows(empty, [native]);
    const filled = yield* importRows(created.state, [editOf(created.state, seo)]);
    expect(onlyProduct(filled.state)).toMatchObject(seo);
    const named = yield* importRows(filled.state, [
      editOf(filled.state, { ...seo, description: 'Nový popis', name: 'Nový název' }),
    ]);
    expect(onlyProduct(named.state)).toMatchObject({ ...seo, description: 'Nový popis', name: 'Nový název' });
    for (const patch of [
      { name: 'Jiný název', seoTitle: 'Titulek z ABRY' },
      { seoDescription: 'Popis z ABRY' },
      { seoTitle: '' },
    ]) {
      const refused = yield* importRows(named.state, [editOf(named.state, patch)]).pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(refused)).toBe(true);
    }
  }),
);

it.effect('only an explicit migration edit replaces filled SEO texts', () =>
  Effect.gen(function* migration() {
    const created = yield* importRows(empty, [{ ...native, ...seo }]);
    const migrated = yield* importRows(created.state, [
      { ...editOf(created.state, { seoTitle: 'Titulek z původního e-shopu' }), replaceSeo: true },
    ]);
    expect(onlyProduct(migrated.state)).toMatchObject({ ...seo, seoTitle: 'Titulek z původního e-shopu' });
  }),
);
