// The ERP (ABRA through Symmy) is the source of SEO texts: a text it sends replaces the shop's, null returns to the
// automatic one, and a sync that sends none keeps what the shop has, staff edits included.
import { DateTime, Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';
import {
  ImportNativeRowSchema,
  MerchandiseCommandSchema,
  MerchandiseLifecycleConflict,
} from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState, evolveNativeRows } from '../../src/services/persistence.service.ts';
import type { TakenSourcePrice } from '../../src/services/source-price-order.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const input = {
  actor: {
    principalId: '20000000-0000-4000-8000-000000000002',
    tenantId: '20000000-0000-4000-8000-000000000001',
  },
  now: DateTime.makeUnsafe('2027-01-01T10:00:00Z'),
  tax: TEST_TAX,
};
const at = (minute: number) => `2026-12-31T05:0${String(minute)}:00.000Z`;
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

const apply = (
  state: MerchandiseState,
  command: typeof MerchandiseCommandSchema.Encoded,
  resourceId: string,
  takenSourcePrices: ReadonlyMap<string, TakenSourcePrice> = new Map(),
) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), {
    ...input,
    resourceId,
    takenSourcePrices,
  });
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

/** The product as a copy sends it when the ERP last stated terms at `minute` and SEO texts as given. */
const stated = (
  minute: number,
  texts: Pick<
    Extract<typeof MerchandiseCommandSchema.Encoded, { readonly _tag: 'UpsertSourceProduct' }>['variants'][number],
    'seoDescription' | 'seoTitle'
  >,
) => ({
  ...source,
  variants: [{ ...source.variants[0], ...texts, termsStatedAt: at(minute) }],
});

it.effect('a stated SEO text replaces the staff one once, null returns to the automatic one', () =>
  Effect.gen(function* statedSeo() {
    for (const shopRow of [false, true]) {
      const start = shopRow ? (yield* importRows(empty, [{ ...native, ...seo }])).state : empty;
      const title = { statedAt: at(1), text: ' Titulek z ABRY ' };
      const first = yield* apply(start, stated(1, { seoTitle: title }), 'first');
      expect(onlyProduct(first.state)).toMatchObject({ seoTitle: 'Titulek z ABRY' });
      expect(onlyProduct(first.state).seoDescription).toBe(shopRow ? seo.seoDescription : undefined);
      const taken = new Map((first.takenSourcePrices ?? []).map((row) => [row.catalogVariantId, row]));
      const { id } = onlyProduct(first.state);

      // The same statement copied again, also beside newer terms, is not stated anew: what staff wrote since stays.
      const edited = yield* apply(first.state, { _tag: 'UpdateProduct', id, patch: seo }, 'staff');
      const again = yield* apply(edited.state, stated(2, { seoTitle: title }), 'again', taken);
      expect(onlyProduct(again.state)).toMatchObject(seo);

      const later = yield* apply(
        again.state,
        stated(3, { seoDescription: { statedAt: at(3), text: null }, seoTitle: { statedAt: at(3), text: 'Nový' } }),
        'later',
        taken,
      );
      expect(later.sourceUpsert?.outcome).toBe('UPDATED');
      expect(onlyProduct(later.state).seoTitle).toBe('Nový');
      expect(onlyProduct(later.state)).not.toHaveProperty('seoDescription');
    }
  }),
);

it.effect('the newest statement among the variants names the product', () =>
  Effect.gen(function* newestStatement() {
    const [first] = source.variants;
    const change = yield* apply(
      empty,
      {
        ...source,
        variants: [
          { ...first, seoTitle: { statedAt: at(1), text: 'Starší' } },
          {
            ...first,
            catalogVariantId: 'catalog-variant-2',
            seoTitle: { statedAt: at(2), text: 'Novější' },
            sku: 'ERP-2',
          },
        ],
      },
      'variants',
    );
    expect(onlyProduct(change.state).seoTitle).toBe('Novější');
  }),
);

it.effect('a catalog update writes the SEO texts it is sent and keeps the ones it is not', () =>
  Effect.gen(function* nativeUpdate() {
    const created = yield* importRows(empty, [{ ...native, ...seo }]);
    const replaced = yield* importRows(created.state, [editOf(created.state, { seoTitle: 'Titulek z ABRY' })]);
    expect(onlyProduct(replaced.state)).toMatchObject({ ...seo, seoTitle: 'Titulek z ABRY' });
    const cleared = yield* importRows(replaced.state, [editOf(replaced.state, { seoDescription: '' })]);
    expect(onlyProduct(cleared.state)).toMatchObject({ seoDescription: '', seoTitle: 'Titulek z ABRY' });
  }),
);

it.effect('a category takes the SEO texts of its import, and later ones without any other change', () =>
  Effect.gen(function* categorySeo() {
    const created = yield* importRows(empty, [{ ...category, ...seo }]);
    expect(created.state.categories?.[0]).toMatchObject(seo);
    const edited = yield* apply(
      created.state,
      { _tag: 'UpdateCategory', id: category.id, patch: { description: 'Ruční popis', name: 'Ruční název' } },
      'staff',
    );
    const resent = yield* importRows(edited.state, [{ ...category, seoTitle: 'Titulek z ABRY' }]);
    expect(resent.state.categories?.[0]).toMatchObject({
      ...seo,
      description: 'Ruční popis',
      name: 'Ruční název',
      seoTitle: 'Titulek z ABRY',
    });
    const refused = yield* importRows(resent.state, [category]).pipe(Effect.flip);
    expect(Schema.is(MerchandiseLifecycleConflict)(refused)).toBe(true);
  }),
);
