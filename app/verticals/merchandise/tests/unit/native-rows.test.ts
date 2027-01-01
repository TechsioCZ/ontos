// The rows of a native catalog import (`ImportNativeRows`), applied one after another in one owner command.
import { DateTime, Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, expect, it } from 'effect-rstest';
import {
  ImportNativeRowSchema,
  MerchandiseLifecycleConflict,
  MerchandiseNotFound,
  MerchandiseRevisionConflict,
  MerchandiseCommandSchema,
} from '../../shared/actions/apply-command.ts';
import type { ImportNativeRow } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { merchandiseStaffTarget } from '../../src/services/merchandise-staff-index.service.ts';
import {
  evolveMerchandiseState,
  evolveNativeRows,
  nativeRowsWorkingSetOf,
} from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const input = { actor, resourceId: 'import', tax: TEST_TAX };
const empty: MerchandiseState = { categories: [], movements: [], orders: [], products: [] };
const decodeRow = Schema.decodeSync(ImportNativeRowSchema);
const create = (sku: string, extra: { readonly categoryId?: string; readonly slug?: string } = {}) =>
  decodeRow({
    _tag: 'CreateProduct',
    active: true,
    category: 'Import',
    lowStockThreshold: 0,
    name: `Šroub ${sku}`,
    priceMinor: 1000,
    sku,
    taxClassificationCode: 'cz.vat.standard',
    unit: 'ks',
    ...extra,
  });
const category = (id: string, parentId: string | null) =>
  decodeRow({ _tag: 'CreateCategory', id, name: id, parentId, position: 0, slug: id });
const edit = (id: string, expectedUpdatedAt: string) =>
  decodeRow({ _tag: 'UpdateNativeProduct', expectedUpdatedAt, id, patch: { name: 'Změna' } });
const from = (state: MerchandiseState, rows: readonly ImportNativeRow[], revision = 0, synced = false) =>
  evolveNativeRows({ revision, state, synced }, rows, input);
const versionOf = (state: MerchandiseState, id: string) => {
  const product = state.products.find((entry) => entry.id === id);
  assert.ok(product);
  return DateTime.formatIso(product.updatedAt);
};

it.effect('creates 500 products in one command, each with its own id and the revision after it', () =>
  Effect.gen(function* createdRows() {
    const rows = Array.from({ length: 500 }, (_, index) => create(`S-${index}`));
    const created = yield* from(empty, rows, 40);
    expect(created.revision).toBe(540);
    expect(created.applied.map(({ revision }) => revision)).toEqual(rows.map((_, index) => 41 + index));
    expect(created.applied.map(({ entityId }) => String(entityId))).toEqual(rows.map((_, index) => `import-${index}`));
    expect(created.state.products.map(({ sku }) => sku)).toEqual(rows.map((_, index) => `S-${index}`));

    const edits = created.applied.map(({ entityId }, index) =>
      decodeRow({
        _tag: 'UpdateNativeProduct',
        expectedUpdatedAt: versionOf(created.state, entityId),
        id: entityId,
        patch: { name: `Nový ${index}` },
      }),
    );
    const edited = yield* from(created.state, edits, created.revision);
    expect(edited.revision).toBe(1040);
    expect(edited.state.products.map(({ name }) => name)).toEqual(edits.map((_, index) => `Nový ${index}`));
    for (const { entityId, updatedAt } of edited.applied) {
      assert.ok(updatedAt);
      expect(DateTime.formatIso(updatedAt)).toBe(versionOf(edited.state, entityId));
    }
  }),
);

it.effect('stops at the first row that cannot be applied and keeps the rows before it', () =>
  Effect.gen(function* refusedRows() {
    // The SKU and the address the first row took are taken for the rows after it, as if it were saved already.
    for (const refused of [create(' a '), create('C', { slug: 'sroub-a' }), create('C', { categoryId: 'missing' })]) {
      const partial = yield* from(empty, [create('A'), create('B'), refused, create('D')], 5);
      expect(partial.state.products.map(({ sku }) => sku)).toEqual(['A', 'B']);
      expect(partial.revision).toBe(7);
      expect(partial.applied).toHaveLength(2);
      const failure = yield* from(partial.state, [refused, create('D')], 7).pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(failure)).toBe(true);
    }
  }),
);

it.effect('guards the version of every edited product, also one an earlier row edited', () =>
  Effect.gen(function* versions() {
    const { state } = yield* from(empty, [create('A'), create('B')]);
    const stale = edit('import-1', '2020-01-01T00:00:00.000Z');
    const partial = yield* from(state, [edit('import-0', versionOf(state, 'import-0')), stale], 2);
    expect(partial.applied).toHaveLength(1);
    expect(partial.state.products.map(({ name }) => name)).toEqual(['Změna', 'Šroub B']);
    expect(Schema.is(MerchandiseRevisionConflict)(yield* from(partial.state, [stale], 3).pipe(Effect.flip))).toBe(true);
    const missing = yield* from(state, [edit('unknown', '2020-01-01T00:00:00.000Z')], 2).pipe(Effect.flip);
    expect(Schema.is(MerchandiseNotFound)(missing)).toBe(true);
  }),
);

it.effect('creates a category tree whose parents come first, and counts a VAT sync with the first row', () =>
  Effect.gen(function* categoryTree() {
    const tree = yield* from(empty, [category('a', null), category('b', 'a'), category('c', 'b')], 1, true);
    expect(tree.applied).toEqual([
      { entityId: 'a', revision: 2 },
      { entityId: 'b', revision: 3 },
      { entityId: 'c', revision: 4 },
    ]);
    expect(
      tree.state.categories?.map(({ hasChildren, id, parentId }) => [id, Option.getOrNull(parentId), hasChildren]),
    ).toEqual([
      ['a', null, true],
      ['b', 'a', true],
      ['c', 'b', false],
    ]);
    expect(Schema.is(MerchandiseNotFound)(yield* from(empty, [category('x', 'absent')]).pipe(Effect.flip))).toBe(true);
  }),
);

it('reads the catalog once for all rows and indexes every written product, never a category', () => {
  const rows = [
    create('A', { slug: 'adresa' }),
    create('B', { categoryId: 'b-category' }),
    category('c', 'parent'),
    decodeRow({
      _tag: 'UpdateNativeProduct',
      expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
      id: 'd',
      patch: {
        addVariants: [{ attributes: '', name: 'M6', priceMinor: 1, sku: 'D-6' }],
        categoryId: 'd-category',
      },
    }),
  ] as const;
  expect(nativeRowsWorkingSetOf(rows, 'import')).toEqual({
    categoryIds: ['b-category', 'c', 'parent', 'd-category'],
    categorySlugPrefixes: [],
    categorySlugs: ['c'],
    movements: true,
    productCategoryMemberships: true,
    productIds: ['import-0', 'import-1', 'd'],
    productKeys: { skus: ['A', 'B', 'D-6'], slugPrefixes: ['sroub-b'], slugs: ['adresa'] },
    productRows: true,
  });
  expect(merchandiseStaffTarget({ _tag: 'ImportNativeRows', rows }, ['import-0', 'import-1', 'c', 'd'])).toEqual({
    orderIds: [],
    productIds: ['import-0', 'import-1', 'd'],
  });
});

it.effect('an imported edit keeps the siblings of an edited variant, and a later ERP price keeps the edited name', () =>
  Effect.gen(function* nativeContent() {
    const { state } = yield* from(empty, [
      decodeRow({
        _tag: 'CreateProduct',
        active: true,
        category: 'Import',
        lowStockThreshold: 0,
        name: 'Skupina',
        priceMinor: 100,
        sku: 'GROUP',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
        variants: [
          { attributes: 'A', name: 'First', priceMinor: 111, sku: 'ERP-V1' },
          { attributes: 'B', name: 'Second', priceMinor: 222, sku: 'ERP-V2' },
        ],
      }),
    ]);
    const before = state.products[0]?.variants;
    const edited = yield* from(state, [
      decodeRow({
        _tag: 'UpdateNativeProduct',
        expectedUpdatedAt: versionOf(state, 'import-0'),
        id: 'import-0',
        patch: { name: 'Upravená', variants: [{ id: 'import-0-v1', name: 'Upravená varianta' }] },
      }),
    ]);
    expect(edited.state.products[0]?.variants).toEqual([{ ...before?.[0], name: 'Upravená varianta' }, before?.[1]]);
    yield* TestClock.adjust('1 second');
    const priced = yield* evolveMerchandiseState(
      edited.state,
      yield* Schema.decodeEffect(MerchandiseCommandSchema)({
        _tag: 'UpsertSourceProduct',
        catalogProductId: 'catalog-product',
        erpCode: 'ERP-V1',
        lifecycle: 'ACTIVE',
        name: 'Název z ABRA',
        sourceRecordId: 'product:ERP-V1',
        variants: [{ catalogVariantId: 'catalog-variant', priceNetMinor: 411, sku: 'ERP-V1' }],
      }),
      { ...input, now: yield* DateTime.now, resourceId: 'price' },
    );
    expect(priced.state.products[0]).toMatchObject({
      name: 'Upravená',
      variants: [{ name: 'Upravená varianta', priceMinor: 411 }, { priceMinor: 222 }],
    });
  }),
);
