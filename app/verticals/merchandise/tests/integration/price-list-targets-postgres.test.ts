import { randomUUID } from 'node:crypto';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { PriceListItemsSchema } from '../../shared/apis/records.ts';
import { priceListTargets } from '../../src/services/merchandise-queries.ts';
import { catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';

const ref = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const item = (parent: number, leaf: number, ...skus: string[]) => ({
  catalogProductId: ref(parent),
  catalogVariantId: ref(leaf),
  skus,
});
const single = {
  ...catalogInput.products[1],
  catalogProductId: ref(10),
  catalogVariantId: ref(11),
  currentPriceMinor: 0,
  id: 'single',
  importedVia: 'symmy',
  name: 'Same name',
  sku: '0001',
};
const variant = (leaf: number, id: string, sku: string, priceMinor: number | null = 0) => {
  const fields = { attributes: '', catalogVariantId: ref(leaf), id, name: single.name, sku };
  return priceMinor === null ? fields : { ...fields, priceMinor };
};

// Persist through the normal snapshot writer: the product document and its normalized rows are distinct.
const state = decodeState({
  movements: [],
  orders: [],
  products: [
    single,
    {
      ...single,
      catalogProductId: ref(20),
      catalogVariantId: ref(21),
      id: 'group',
      sku: '0002',
      variants: [
        variant(21, 'first', '0002'),
        variant(22, '0002 + green', '0003'),
        variant(23, 'other', '0003'),
        variant(24, 'one', '0004'),
        variant(24, 'two', '0004'),
        { ...variant(25, 'inactive', '0005'), active: false },
        variant(26, 'unpriced', '0006', null),
        variant(27, 'conflict', '0007'),
        variant(28, 'duplicate', '0008'),
        variant(29, 'duplicate', '0009'),
      ],
    },
    { ...single, catalogVariantId: ref(27), id: 'conflict', sku: '0007' },
  ],
});

const page = Schema.decodeSync(PriceListItemsSchema)([
  item(10, 11, '0001'),
  // Same SKU and ref on the parent and first row: only the row is a destination.
  item(20, 21, '0002'),
  // A grouped leaf can have another Catalog parent, and a sibling can share its display SKU.
  item(30, 22, '0003', 'CAT-0003'),
  item(20, 24, '0004'),
  item(20, 25, '0005'),
  item(20, 26, '0006'),
  item(10, 27, '0007'),
  item(20, 28, '0008'),
  item(20, 99, '0003'),
]);
const wrongParent = Schema.decodeSync(PriceListItemsSchema)([item(20, 11, '0001')]);

it.live('links only one exact company target across singles and grouped leaves, including a zero price', () =>
  withMerchandise(state, ({ db, scope }) =>
    Effect.gen(function* resolveTargets() {
      const targets = yield* priceListTargets(db, scope, page);
      expect(targets.toSorted((a, b) => a.catalogVariantId.localeCompare(b.catalogVariantId))).toEqual([
        { catalogVariantId: ref(11), productId: 'single' },
        { catalogVariantId: ref(21), productId: 'group', variantId: 'first' },
        { catalogVariantId: ref(22), productId: 'group', variantId: '0002 + green' },
        { catalogVariantId: ref(26), productId: 'group', variantId: 'unpriced' },
      ]);
      expect(yield* priceListTargets(db, scope, wrongParent)).toEqual([]);
      expect(yield* priceListTargets(db, { ...scope, legalEntityId: randomUUID() }, page)).toEqual([]);
      expect(yield* priceListTargets(db, { ...scope, tenantId: randomUUID() }, page)).toEqual([]);
    }),
  ),
);
