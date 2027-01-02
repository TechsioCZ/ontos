// SEO texts are managed only in the e-shop administration: no import writes, replaces or resets one, also when it still
// sends a text, an empty one or null. Without a manual text the page keeps its automatic one.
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
const nativeProduct = {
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
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), {
    ...input,
    resourceId,
  });
const decodeRow = Schema.decodeUnknownSync(ImportNativeRowSchema);
const importRows = (state: MerchandiseState, rows: readonly unknown[]) =>
  evolveNativeRows(
    { revision: 0, state, synced: false },
    rows.map((row) => decodeRow(row)),
    { ...input, resourceId: 'native' },
  );
/** What an import may still send: a text, an empty one and null, each as a plain field and as the dated statement. */
const sentTexts = ['Titulek z ABRY', '', null].flatMap((text) => {
  const dated = { statedAt: '2026-12-31T05:00:00.000Z', text };
  return [
    { seoDescription: text, seoTitle: text },
    { seoDescription: dated, seoTitle: dated },
  ];
});
const onlyProduct = ({ products }: MerchandiseState) => {
  const [product] = products;
  assert.ok(product);
  expect(products).toHaveLength(1);
  return product;
};
const expectAutomatic = (
  record: MerchandiseState['products'][number] | NonNullable<MerchandiseState['categories']>[number] | undefined,
) => {
  assert.ok(record);
  expect(record).not.toHaveProperty('seoTitle');
  expect(record).not.toHaveProperty('seoDescription');
};

it.effect('a manual SEO text survives every product import, whatever SEO the import sends', () =>
  Effect.gen(function* importedProduct() {
    for (const linked of [false, true]) {
      const start = linked ? (yield* importRows(empty, [nativeProduct])).state : empty;
      const imported = yield* apply(start, source, 'import');
      const { id } = onlyProduct(imported.state);
      let { state } = yield* apply(imported.state, { _tag: 'UpdateProduct', id, patch: seo }, 'staff');
      for (const [index, texts] of sentTexts.entries()) {
        const named = index % 2 === 0 ? renamed : source;
        const sent = { ...named, variants: [{ ...source.variants[0], ...texts }] };
        // Twice: the changed product, then its exact repetition.
        for (const run of ['first', 'again']) {
          ({ state } = yield* apply(state, sent, `${run}-${String(index)}`));
          // A linked shop product keeps its own name and description too.
          expect(onlyProduct(state)).toMatchObject(
            linked ? seo : { ...seo, description: named.description, name: named.name },
          );
        }
      }
      const retired = yield* apply(state, { ...renamed, lifecycle: 'RETIRED' }, 'retire');
      const back = yield* apply(retired.state, source, 'back');
      expect(onlyProduct(back.state)).toMatchObject(seo);
    }
  }),
);

it.effect('linking a shop product to the ERP keeps its manual SEO texts', () =>
  Effect.gen(function* linkedProduct() {
    const created = yield* importRows(empty, [nativeProduct]);
    const { id } = onlyProduct(created.state);
    const edited = yield* apply(created.state, { _tag: 'UpdateProduct', id, patch: seo }, 'staff');
    const linked = yield* apply(edited.state, source, 'link');
    expect(onlyProduct(linked.state)).toMatchObject({ ...seo, importedVia: 'symmy' });
  }),
);

it.effect('a catalog update never changes a manual SEO text, also one that sends nothing else', () =>
  Effect.gen(function* nativeUpdate() {
    const created = yield* importRows(empty, [nativeProduct]);
    const { id } = onlyProduct(created.state);
    let { state } = yield* apply(created.state, { _tag: 'UpdateProduct', id, patch: seo }, 'staff');
    for (const patch of sentTexts.flatMap((texts) => [texts, { ...texts, shortDescription: 'Nerez A2' }])) {
      const expectedUpdatedAt = DateTime.formatIso(onlyProduct(state).updatedAt);
      ({ state } = yield* importRows(state, [{ _tag: 'UpdateNativeProduct', expectedUpdatedAt, id, patch }]));
      expect(onlyProduct(state)).toMatchObject(seo);
    }
    expect(onlyProduct(state).shortDescription).toBe('Nerez A2');
  }),
);

it.effect('a category sent again is kept as staff left it and the rows after it are imported', () =>
  Effect.gen(function* importedCategory() {
    const created = yield* importRows(empty, [category]);
    const edited = yield* apply(created.state, { _tag: 'UpdateCategory', id: category.id, patch: seo }, 'staff');
    const other = { ...category, id: 'category-2', slug: 'jina' };
    for (const texts of sentTexts) {
      const resent = { ...category, ...texts, keepExisting: true, name: 'Nový název z ABRY' };
      const next = yield* importRows(edited.state, [resent, other]);
      expect(next.applied.map(({ entityId }) => String(entityId))).toEqual([category.id, other.id]);
      expect(next.state.categories?.[0]).toEqual(edited.state.categories?.[0]);
      expect(next.state.categories).toHaveLength(2);
    }
    expect(edited.state.categories?.[0]).toMatchObject(seo);
    const refused = yield* importRows(edited.state, [category]).pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(refused)).toBe(true);
  }),
);

it.effect('an import leaves a product and a category without a manual SEO text on the automatic one', () =>
  Effect.gen(function* automatic() {
    for (const texts of sentTexts) {
      const sent = { ...source, variants: [{ ...source.variants[0], ...texts }] };
      expectAutomatic(onlyProduct((yield* apply(empty, sent, 'import')).state));
      expectAutomatic(onlyProduct((yield* importRows(empty, [{ ...nativeProduct, ...texts }])).state));
      expectAutomatic((yield* importRows(empty, [{ ...category, ...texts }])).state.categories?.[0]);
    }
  }),
);
