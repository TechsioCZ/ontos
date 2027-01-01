import { DateTime, Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { ApplyUpsertSourceProductCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { netForQuantity } from '../../shared/domain/unit-price.ts';
import { hydrateProducts } from '../../src/services/merchandise-store.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import type { TakenSourcePrice } from '../../src/services/source-price-order.ts';
import { stockLevelsOf, stockOnHandOf, toProductRecord, variantStockOf } from '../../src/services/stock-levels.ts';
import { TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';

// The rows ec7d7a3c7b wrote of a made-up product sold by the metre, 9.00 from ten metres on. That release kept no time of
// a tier, and the table of taken prices (20261231150728_source-prices) began empty: nothing says when the ERP stated it.
const ROW = {
  document: {
    active: true,
    catalogProductId: '33333333-0000-4000-8000-000000000000',
    catalogVariantId: '44444444-0000-4000-8000-000000000000',
    category: 'Symmy',
    createdAt: '2026-12-20T09:00:00.000Z',
    currentPriceMinor: 1000,
    erpCode: 'P-0000',
    grossPriceMinor: 1210,
    id: 'symmy-33333333-0000-4000-8000-000000000000',
    importedVia: 'symmy',
    lowStockThreshold: 0,
    name: 'P-0000',
    priceHistory: [
      {
        changedBy: {
          principalId: '99999999-0000-4000-8000-000000000001',
          tenantId: '11111111-1111-4111-8111-111111111111',
        },
        effectiveFrom: '2026-12-20T09:00:00.000Z',
        priceMinor: 1000,
      },
    ],
    published: true,
    sku: 'SKU-0000',
    slug: 'p-0000',
    sourcePriceTiers: true,
    sourceUnitOwned: true,
    stockTracked: true,
    symmyStock: [
      {
        catalogVariantId: '44444444-0000-4000-8000-000000000000',
        observations: {
          '66666666-0000-4000-8000-000000000001': '2026-11-20T10:00:00.000Z',
        },
        onHand: 3,
      },
    ],
    taxClassificationCode: 'cz.vat.standard',
    unit: 'm',
    updatedAt: '2026-12-20T09:00:00.000Z',
    vatRate: 21,
  },
  grossPriceMinor: 1210,
  id: 'symmy-33333333-0000-4000-8000-000000000000',
  stockOnHand: 3,
};
const TIERS = [
  {
    minimumQuantity: 10,
    position: 0,
    priceExcludingVatMinor: 900,
    priceMinor: 1089,
    productId: 'symmy-33333333-0000-4000-8000-000000000000',
    variantPosition: -1,
  },
];

it.effect('a tier stored before its time was kept is not charged for another unit while the terms are unread', () =>
  Effect.gen(function* undatedTier() {
    const [held] = yield* hydrateProducts([ROW], [], TIERS);
    const before = held?.product ?? expect.unreachable('The stored row cannot be read');
    expect(netForQuantity(before.priceTiers, before.currentPriceMinor, 10)).toBe(900);
    // Inventory counts pieces now and Pricing says 1.20; what the ERP states of the sales could not be read.
    const unread = yield* Schema.decodeUnknownEffect(MerchandiseCommandSchema)({
      _tag: 'UpsertSourceProduct',
      catalogProductId: before.catalogProductId,
      erpCode: 'P-0000',
      lifecycle: 'ACTIVE',
      name: 'P-0000',
      sourceRecordId: 'product:erpId:P-0000',
      sourceUpdatedAt: '2026-11-20T10:00:00.000Z',
      variants: [
        {
          catalogVariantId: before.catalogVariantId,
          priceNetMinor: 120,
          priceSource: {
            observedAt: '2027-01-01T10:00:00.000Z',
            priceId: '30000000-0000-4000-8000-000000000001',
            priceKey: 'k',
            revision: 2,
          },
          sku: 'SKU-0000',
          termsUnread: true,
          unit: 'ks',
        },
      ],
    });
    const { state } = yield* evolveMerchandiseState({ movements: [], orders: [], products: [before] }, unread, {
      actor: {
        principalId: '20000000-0000-4000-8000-000000000002',
        tenantId: '20000000-0000-4000-8000-000000000001',
      },
      now: DateTime.makeUnsafe('2027-01-01T11:00:00.000Z'),
      resourceId: 'undated-tier',
      takenSourcePrices: new Map(),
      tax: TEST_TAX,
    });
    const [after] = state.products;
    const charged = netForQuantity(after?.priceTiers, after?.currentPriceMinor ?? 0, 10);
    // Ten pieces at the price of a metre. Which of the two the row keeps meanwhile is not decided here.
    expect({ charged, unit: after?.unit }).not.toEqual({ charged: 900, unit: 'ks' });
  }),
);

type Variant = (typeof ApplyUpsertSourceProductCommandSchema.Encoded)['variants'][number];
const LATER = '2027-01-01T10:00:00.000Z';
const counted = (unit: 'ks' | 'm', stockOnHand: number, at = LATER) => ({
  stockObservations: { '66666666-0000-4000-8000-000000000001': at },
  stockOnHand,
  unit,
});
const stated = (priceNetMinor: number, more: Partial<Variant> = {}, id = 0): Variant => ({
  catalogVariantId: `44444444-0000-4000-8000-00000000000${String(id)}`,
  priceNetMinor,
  priceSource: { observedAt: LATER, priceId: '30000000-0000-4000-8000-000000000001', priceKey: 'k', revision: 2 },
  sku: `SKU-000${String(id)}`,
  ...more,
});
const unread = { termsUnread: true } as const;
type Held = MerchandiseState['products'][number];

const decemberRow = hydrateProducts([ROW], [], TIERS).pipe(
  Effect.map(([held]) => held?.product ?? expect.unreachable('The stored row cannot be read')),
);
/** A shop that holds the row, if any, with three of it, and what it holds and answers after each write. */
const makeShop = Effect.fnUntraced(function* makeShop(stored?: Held) {
  const taken = new Map<string, TakenSourcePrice>();
  let step = 0;
  let state: MerchandiseState = { movements: [], orders: [], products: [] };
  const run = Effect.fnUntraced(function* run(command: typeof MerchandiseCommandSchema.Encoded) {
    step += 1;
    const change = yield* evolveMerchandiseState(state, yield* Schema.decodeEffect(MerchandiseCommandSchema)(command), {
      actor: {
        principalId: '20000000-0000-4000-8000-000000000002',
        tenantId: '20000000-0000-4000-8000-000000000001',
      },
      now: DateTime.add(DateTime.makeUnsafe('2026-12-20T09:00:00.000Z'), { minutes: step }),
      resourceId: `step-${String(step)}`,
      takenSourcePrices: taken,
      tax: TEST_TAX,
    });
    ({ state } = change);
    for (const row of change.takenSourcePrices ?? []) {
      taken.set(row.catalogVariantId, row);
    }
    return change.sourceUpsert;
  });
  if (stored !== undefined) {
    state = { ...state, products: [stored] };
    yield* run({ _tag: 'RecordStockMovement', delta: 3, productId: stored.id, reason: 'RECEIPT' });
  }
  const product = () => state.products[0] ?? expect.unreachable('The shop holds no product');
  return {
    copy: (...variants: readonly Variant[]) =>
      run({
        _tag: 'UpsertSourceProduct',
        catalogProductId: '33333333-0000-4000-8000-000000000000',
        erpCode: 'P-0000',
        lifecycle: 'ACTIVE',
        name: 'P-0000',
        sourceRecordId: 'product:erpId:P-0000',
        sourceUpdatedAt: '2026-11-20T10:00:00.000Z',
        variants,
      }),
    product,
    row: () => {
      const { currentPriceMinor, priceTiers, unit } = product();
      const stock = stockOnHandOf(state.movements, product().id);
      return { one: currentPriceMinor, stock, ten: netForQuantity(priceTiers, currentPriceMinor, 10), unit };
    },
    run,
    /** What the storefront is given: the unit, and the net price of one, ten and eleven of it. */
    shown: () => {
      const levels = stockLevelsOf(state.movements, product().id);
      const { currentPriceMinor, priceTiers, unit } = toProductRecord(product(), levels, TEST_RATES, {});
      return {
        nets: [1, 10, 11].map((count) => netForQuantity(priceTiers, currentPriceMinor, count)),
        priceTiers,
        unit,
      };
    },
    taken,
    variants: () =>
      (product().variants ?? []).map(({ id, priceMinor, priceTiers, unit }) => ({
        one: priceMinor,
        stock: id === undefined ? 0 : variantStockOf(state.movements, product().id, id),
        ten: netForQuantity(priceTiers, priceMinor ?? 0, 10),
        unit,
      })),
  };
});
const METRES = { one: 1000, stock: 3, ten: 900, unit: 'm' };

it.effect(
  'the December row keeps its price, tiers and count through every retry, and is repaired by the next terms',
  () =>
    Effect.gen(function* repaired() {
      for (const unit of ['ks', 'm'] as const) {
        const shop = yield* makeShop(yield* decemberRow);
        const before = shop.product();
        for (let delivery = 0; delivery < 5; delivery += 1) {
          const answer = yield* shop.copy(stated(120, { ...counted('ks', 7), ...unread }));
          expect(answer?.outcome).toBe('UNCHANGED');
          expect(answer?.notApplied?.map(({ figure, reason }) => `${figure} ${reason}`)).toEqual([
            'TERMS UNDATED',
            'PRICE NOT_STORED',
          ]);
          expect(answer?.stockTaken).toBeUndefined();
          expect(shop.product()).toBe(before);
          expect(shop.taken.size).toBe(0);
          expect(shop.shown()).toMatchObject({ nets: [1000, 900, 900], unit: 'm' });
        }
        // The very same price and count, at the same times, once the terms are read.
        const priceTiers = [{ minimumQuantity: 10, priceNetMinor: 100 }];
        const answer = yield* shop.copy(stated(120, { ...counted(unit, 7), priceTiers, termsStatedAt: LATER }));
        expect(answer?.notApplied).toBeUndefined();
        expect(shop.row()).toEqual({ one: 120, stock: 7, ten: 100, unit });
      }
    }),
);

it.effect('the storefront is given no tier of a metre for a piece, and every tier the ERP states of pieces', () =>
  Effect.gen(function* shownTiers() {
    for (const [priceTiers, nets] of [
      [[], [120, 120, 120]],
      [[{ minimumQuantity: 10, priceNetMinor: 100 }], [120, 100, 100]],
      // A tier is what the ERP states, also above the price of one.
      [[{ minimumQuantity: 11, priceNetMinor: 130 }], [120, 120, 130]],
    ] as const) {
      const shop = yield* makeShop(yield* decemberRow);
      yield* shop.copy(stated(120, { ...counted('ks', 7), ...unread }));
      expect(shop.shown()).toMatchObject({ nets: [1000, 900, 900], unit: 'm' });
      yield* shop.copy(stated(120, { ...counted('ks', 7), priceTiers, termsStatedAt: LATER }));
      expect(shop.shown()).toMatchObject({ nets, unit: 'ks' });
      expect(shop.shown().priceTiers ?? []).toHaveLength(priceTiers.length);
    }
  }),
);

it.effect('a count in another unit is none of the December row, and a newer sell-out is', () =>
  Effect.gen(function* counts() {
    const recorded = '2026-11-20T10:00:00.000Z';
    for (const [count, stock] of [
      [counted('ks', 7, '2026-11-19T10:00:00.000Z'), 3],
      [counted('ks', 7, recorded), 3],
      [counted('ks', 7), 3],
      [counted('ks', 0, recorded), 3],
      [counted('ks', 0), 0],
    ] as const) {
      const shop = yield* makeShop(yield* decemberRow);
      yield* shop.copy(stated(120, { ...count, ...unread }));
      expect(shop.row()).toEqual({ ...METRES, stock });
    }
  }),
);

it.effect('each term marked as the ERP’s is kept in its unit, and nothing else holds a copy back', () =>
  Effect.gen(function* markers() {
    const { priceTiers, sourcePriceTiers, ...bare } = yield* decemberRow;
    assert.isOk(priceTiers);
    assert.isOk(sourcePriceTiers);
    const rule = { minimumQuantity: 5, orderQuantityMode: 'MINIMUM_MULTIPLE' } as const;
    for (const [name, row, unit] of [
      ['tiers', { ...bare, priceTiers, sourcePriceTiers }, 'm'],
      ['order rule', { ...bare, ...rule, sourceOrderMultiple: 5 }, 'm'],
      ['pack', { ...bare, packageQuantity: 5, sourcePackaging: true }, 'm'],
      // The ERP stated that there are no tiers, or only the unit is its own.
      ['empty tiers', { ...bare, sourcePriceTiers }, 'ks'],
      ['unit alone', bare, 'ks'],
      // Nobody recorded whose they are, so they can be the staff's.
      ['unmarked terms', { ...bare, ...rule, packageQuantity: 5 }, 'ks'],
      ['unmarked tiers', { ...bare, priceTiers }, 'ks'],
    ] as const satisfies readonly (readonly [string, Held, string])[]) {
      const shop = yield* makeShop(row);
      yield* shop.copy(stated(120, { ...counted('ks', 7), ...unread }));
      const { one, stock, unit: sold } = shop.row();
      expect({ name, one, sold, stock }).toEqual({
        name,
        one: unit === 'm' ? 1000 : 120,
        sold: unit,
        stock: unit === 'm' ? 3 : 7,
      });
    }
  }),
);

it.effect('a copy of the December row in its own unit, or one that is not unread, is taken as before', () =>
  Effect.gen(function* unchanged() {
    const own = yield* makeShop(yield* decemberRow);
    expect((yield* own.copy(stated(1200, { ...counted('m', 7), ...unread })))?.notApplied).toBeUndefined();
    expect(own.row()).toEqual({ one: 1200, stock: 7, ten: 900, unit: 'm' });
    // Without a count no unit is stated, so nothing conflicts.
    const uncounted = yield* makeShop(yield* decemberRow);
    yield* uncounted.copy(stated(1200, unread));
    expect(uncounted.row()).toEqual({ ...METRES, one: 1200 });
    // That the ERP states no terms is not that they could not be read.
    const absent = yield* makeShop(yield* decemberRow);
    expect((yield* absent.copy(stated(120, counted('ks', 7))))?.notApplied).toBeUndefined();
    expect(absent.row()).toMatchObject({ one: 120, stock: 7, unit: 'ks' });
  }),
);

it.effect('of two variants only the one in another unit waits, also after staff edited the product in between', () =>
  Effect.gen(function* siblings() {
    const shop = yield* makeShop();
    const priceTiers = [{ minimumQuantity: 10, priceNetMinor: 900 }];
    // As in December: terms without their time.
    yield* shop.copy(
      stated(1000, { ...counted('m', 3, '2026-11-20T10:00:00.000Z'), priceTiers }),
      stated(1000, { ...counted('ks', 3, '2026-11-20T10:00:00.000Z'), priceTiers }, 1),
    );
    const late = [120, 1200].map((price, id) => stated(price, { ...counted('ks', 7), ...unread }, id));
    for (const name of ['P-0000', 'Edited by staff']) {
      yield* shop.run({ _tag: 'UpdateProduct', id: shop.product().id, patch: { seoTitle: name } });
      yield* shop.copy(...late);
      expect(shop.variants()).toEqual([METRES, { one: 1200, stock: 7, ten: 900, unit: 'ks' }]);
      expect(shop.product().seoTitle).toBe(name);
    }
  }),
);
