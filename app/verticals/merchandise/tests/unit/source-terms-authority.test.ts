import { DateTime, Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { ApplyUpsertSourceProductCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import type { TakenSourcePrice } from '../../src/services/source-price-order.ts';
import { stockOnHandOf, variantStockOf } from '../../src/services/stock-levels.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

// A copy that could not read the ERP's terms names the unit Inventory counted in. It can reach the shop after a copy that
// read them: what the ERP said of the unit then stands, and a count or a price in another one is none of the row.
type Upsert = typeof ApplyUpsertSourceProductCommandSchema.Encoded;
type Variant = Upsert['variants'][number];
type Command = typeof MerchandiseCommandSchema.Encoded;

const start = DateTime.makeUnsafe('2026-12-31T05:00:00.000Z');
const instant = (minute: number) => DateTime.formatIso(DateTime.add(start, { minutes: minute }));
const counted = (minute: number, unit: 'ks' | 'm', stockOnHand: number, id = 'a'): Variant => ({
  catalogVariantId: `catalog-${id}`,
  priceNetMinor: 1000,
  priceSource: {
    observedAt: instant(minute),
    priceId: '30000000-0000-4000-8000-000000000001',
    priceKey: 'k',
    revision: 1,
  },
  sku: `LATE-${id}`,
  stockObservations: { main: instant(minute) },
  stockOnHand,
  unit,
});
const withTerms = (minute: number, variant: Variant): Variant => ({
  ...variant,
  minimumQuantity: 5,
  priceTiers: [{ minimumQuantity: 10, priceNetMinor: 900 }],
  termsStatedAt: instant(minute),
});
const unread = (variant: Variant): Variant => ({ ...variant, termsUnread: true });
const source = (...variants: Upsert['variants']): Upsert => ({
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product',
  erpCode: 'LATE-ERP',
  lifecycle: 'ACTIVE',
  name: 'ERP product',
  sourceRecordId: 'product:erpId:LATE-ERP',
  sourceUpdatedAt: '2026-11-20T10:00:00Z',
  variants,
});
const staffMade = {
  _tag: 'CreateProduct',
  active: true,
  category: 'Synthetic',
  lowStockThreshold: 0,
  name: 'Staff product',
  priceMinor: 1000,
  sku: 'LATE-a',
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
} as const;

const makeShop = () => {
  const taken = new Map<string, TakenSourcePrice>();
  let state: MerchandiseState = { movements: [], orders: [], products: [] };
  let step = 0;
  const product = () => state.products[0] ?? expect.unreachable('The shop holds no product');
  return {
    product,
    row: (id = 'a') => {
      const held = product();
      const variant = held.variants?.find((entry) => entry.catalogVariantId === `catalog-${id}`);
      const { minimumQuantity, priceTiers, unit } = variant ?? held;
      return {
        minimum: minimumQuantity,
        price: variant === undefined ? held.currentPriceMinor : variant.priceMinor,
        stock:
          variant?.id === undefined
            ? stockOnHandOf(state.movements, held.id)
            : variantStockOf(state.movements, held.id, variant.id),
        tiers: priceTiers?.length,
        unit,
      };
    },
    run: Effect.fnUntraced(function* run(command: Command) {
      step += 1;
      const change = yield* evolveMerchandiseState(
        state,
        yield* Schema.decodeEffect(MerchandiseCommandSchema)(command),
        {
          actor: {
            principalId: '20000000-0000-4000-8000-000000000002',
            tenantId: '20000000-0000-4000-8000-000000000001',
          },
          now: DateTime.add(start, { hours: -24 + step }),
          resourceId: `step-${String(step)}`,
          takenSourcePrices: taken,
          tax: TEST_TAX,
        },
      );
      ({ state } = change);
      for (const row of change.takenSourcePrices ?? []) {
        taken.set(row.catalogVariantId, row);
      }
      return change.sourceUpsert;
    }),
    state: () => state,
    taken,
  };
};
const observed = (main: number, other: number) => ({
  stockObservations: { main: instant(main), other: instant(other) },
});
const METRES = { minimum: 5, price: 1000, stock: 3, tiers: 1, unit: 'm' };
const undated = (...ids: readonly string[]) =>
  ids.map((id) => ({ catalogVariantId: `catalog-${id}`, figure: 'TERMS', reason: 'UNDATED' }));

it.effect('an unread copy undoes neither the unit the ERP stated nor the count in it, however late it comes', () =>
  Effect.gen(function* lateCopy() {
    // Read before the shop's count, at the very same time, and after it.
    for (const minute of [1, 2, 3]) {
      const shop = makeShop();
      yield* shop.run(source(withTerms(2, counted(2, 'm', 3))));
      const before = shop.product();
      const answer = yield* shop.run(source(unread(counted(minute, 'ks', 7))));
      expect(answer).toMatchObject({ outcome: 'UNCHANGED' });
      expect(answer?.notApplied).toEqual(expect.arrayContaining(undated('a')));
      // No word that the shop holds what the copy counted.
      expect(answer?.stockTaken).toBeUndefined();
      expect(shop.product()).toBe(before);
      expect(shop.row()).toEqual(METRES);

      // What the ERP states next is taken as ever, another unit too.
      const metres = yield* shop.run(source(withTerms(4, counted(4, 'm', 9))));
      expect(metres).toMatchObject({ outcome: 'UPDATED', stockTaken: ['catalog-a'] });
      expect(shop.row()).toEqual({ ...METRES, stock: 9 });
      expect((yield* shop.run(source(withTerms(5, counted(5, 'ks', 8)))))?.notApplied).toBeUndefined();
      expect(shop.row()).toEqual({ ...METRES, stock: 8, unit: 'ks' });
    }
  }),
);

const notStored = (...ids: readonly string[]) =>
  ids.map((id) => ({ catalogVariantId: `catalog-${id}`, figure: 'PRICE', reason: 'NOT_STORED' }));
/** The variant at a price Pricing made later: 1.20 in the unit it is counted in. */
const repriced = (variant: Variant, minute: number, priceNetMinor = 120): Variant => ({
  ...variant,
  priceNetMinor,
  priceSource: {
    observedAt: instant(minute),
    priceId: '30000000-0000-4000-8000-000000000001',
    priceKey: 'k',
    revision: 2,
  },
});

it.effect('a price stated in another unit than the row’s is not taken with its number, tiers or time', () =>
  Effect.gen(function* foreignPrice() {
    // With a count after the shop's, and with one from before it.
    for (const minute of [5, 1]) {
      const shop = makeShop();
      yield* shop.run(source(withTerms(2, counted(2, 'm', 3))));
      const before = shop.product();
      const stamps = [...shop.taken.values()];
      const pieces = repriced(counted(minute, 'ks', 7), 5);
      const answer = yield* shop.run(source(unread(pieces)));
      expect(answer).toMatchObject({ notApplied: [...undated('a'), ...notStored('a')], outcome: 'UNCHANGED' });
      // The row, its tiers and price history, and what the shop knows of the price and when it was said.
      expect(shop.product()).toBe(before);
      expect([...shop.taken.values()]).toEqual(stamps);

      // Read, the very same price at the very same time is taken: in pieces, or as the metre's.
      const sold = yield* shop.run(source(withTerms(6, { ...pieces, ...counted(5, 'ks', 7), ...repriced(pieces, 5) })));
      expect(sold?.notApplied).toBeUndefined();
      expect(shop.row()).toMatchObject({ price: 120, unit: 'ks' });
      const metres = makeShop();
      yield* metres.run(source(withTerms(2, counted(2, 'm', 3))));
      yield* metres.run(source(unread(pieces)));
      yield* metres.run(source(withTerms(2, repriced(counted(6, 'm', 4), 5, 1200))));
      expect(metres.row()).toEqual({ ...METRES, price: 1200, stock: 4 });
    }
  }),
);

it.effect('a price of an equal number is not remembered as taken in another unit', () =>
  Effect.gen(function* equalNumber() {
    const shop = makeShop();
    yield* shop.run(source(withTerms(2, counted(2, 'm', 3))));
    const stamps = [...shop.taken.values()];
    const answer = yield* shop.run(source(unread(repriced(counted(5, 'ks', 7), 5, 1000))));
    expect(answer).toMatchObject({ notApplied: undated('a'), outcome: 'UNCHANGED' });
    expect([...shop.taken.values()]).toEqual(stamps);
  }),
);

it.effect('an unread copy still brings a price and a count in the unit of the row, and a newer sell-out', () =>
  Effect.gen(function* validNews() {
    const shop = makeShop();
    yield* shop.run(source(withTerms(2, counted(2, 'm', 3))));
    const own = yield* shop.run(source(unread(repriced(counted(4, 'm', 6), 4, 1200))));
    expect(own?.notApplied).toBeUndefined();
    expect(shop.row()).toEqual({ ...METRES, price: 1200, stock: 6 });
    // None is none in every unit; the price beside it is not.
    const none = yield* shop.run(source(unread(repriced(counted(5, 'ks', 0), 5))));
    expect(none).toMatchObject({
      notApplied: [...undated('a'), ...notStored('a')],
      outcome: 'UPDATED',
      stockTaken: ['catalog-a'],
    });
    expect(shop.row()).toEqual({ ...METRES, price: 1200, stock: 0 });

    // One place counted again is enough; the other had none before.
    const places = makeShop();
    yield* places.run(source(withTerms(2, { ...counted(2, 'm', 3), ...observed(2, 2) })));
    yield* places.run(source(unread({ ...counted(3, 'ks', 0), ...observed(3, 2) })));
    expect(places.row()).toEqual({ ...METRES, stock: 0 });
  }),
);

it.effect(
  'the end of the price the shop took takes the row off sale, and only a price of its unit brings it back',
  () =>
    Effect.gen(function* endedPrice() {
      const shop = makeShop();
      yield* shop.run(source(withTerms(2, counted(2, 'm', 3))));
      const { priceNetMinor: _price, ...ended } = counted(4, 'ks', 7);
      yield* shop.run(source(unread({ ...ended, priceRemoved: true })));
      expect(shop.product().published).toBe(false);
      yield* shop.run(source(unread(repriced(counted(5, 'ks', 7), 5))));
      expect(shop.product().published).toBe(false);
      expect(shop.row()).toEqual(METRES);
      yield* shop.run(source(withTerms(2, repriced(counted(6, 'm', 4), 6, 1200))));
      expect(shop.product().published).toBe(true);
      expect(shop.row()).toEqual({ ...METRES, price: 1200, stock: 4 });
    }),
);

it.effect('what is left out does not switch the tracking of stock on', () =>
  Effect.gen(function* tracking() {
    for (const [count, tracked] of [
      [{}, false],
      // One place counted after the shop's count and the other before it: no newest word.
      [{ stockOnHand: 0, ...observed(3, 1) }, false],
      [{ stockOnHand: 0, ...observed(3, 2) }, true],
    ] as const) {
      const shop = makeShop();
      yield* shop.run(source(withTerms(2, { ...counted(2, 'm', 3), ...observed(2, 2) })));
      yield* shop.run({ _tag: 'UpdateProduct', id: shop.product().id, patch: { stockTracked: false } });
      yield* shop.run(source(unread({ ...repriced(counted(3, 'ks', 7), 3), ...count })));
      expect(shop.product().stockTracked).toBe(tracked);
      expect(shop.row()).toEqual({ ...METRES, stock: tracked ? 0 : 3 });
    }
  }),
);

it.effect('a zero that is no newer count empties nothing', () =>
  Effect.gen(function* oldZeros() {
    const { stockObservations: _observations, ...timeless } = counted(3, 'ks', 0);
    for (const zero of [counted(1, 'ks', 0), counted(2, 'ks', 0), timeless, { ...timeless, stockObservations: {} }]) {
      const shop = makeShop();
      yield* shop.run(source(withTerms(2, counted(2, 'm', 3))));
      const answer = yield* shop.run(source(unread(zero)));
      expect(answer?.stockTaken).toBeUndefined();
      expect(shop.row()).toEqual(METRES);
    }
  }),
);

it.effect('only the variant in another unit is left out, each by what was stated of it', () =>
  Effect.gen(function* siblings() {
    const shop = makeShop();
    yield* shop.run(source(withTerms(2, counted(2, 'm', 3)), withTerms(2, counted(2, 'ks', 3, 'b'))));
    // The terms of both unread, and those of the first alone.
    for (const [minute, of] of [
      [3, unread],
      [4, (variant: Variant) => withTerms(4, variant)],
    ] as const) {
      const [first, second] = ['a', 'b'].map((id) => repriced(counted(minute, 'ks', 4 + minute, id), minute));
      assert.isOk(first);
      assert.isOk(second);
      const answer = yield* shop.run(source(unread(first), of(second)));
      expect(answer).toMatchObject({
        notApplied: [...undated('a'), ...notStored('a')],
        outcome: 'UPDATED',
        stockTaken: ['catalog-b'],
      });
      expect(shop.row('a')).toEqual(METRES);
      expect(shop.row('b')).toEqual({ ...METRES, price: 120, stock: 4 + minute, unit: 'ks' });
    }
  }),
);

it.effect('where the ERP stated nothing, or the unit is the staff’s, nothing changes', () =>
  Effect.gen(function* otherRows() {
    const receipt = { _tag: 'RecordStockMovement', delta: 40, productId: 'step-1', reason: 'RECEIPT' } as const;
    for (const [name, before, last] of [
      // The ERP states no terms: the unit is Inventory's, and follows it.
      ['never stated', [source(counted(2, 'm', 3))], unread(counted(3, 'ks', 7))],
      ['never stated, unread left out', [source(counted(2, 'm', 3))], counted(3, 'ks', 7)],
      // The terms can be read and the ERP states none any more: not the same as unread.
      ['ordinary absence', [source(withTerms(2, counted(2, 'm', 3)))], counted(3, 'ks', 7)],
      ['staff product', [staffMade, receipt, source(withTerms(2, counted(2, 'ks', 30)))], unread(counted(3, 'm', 7))],
    ] as const) {
      const shop = makeShop();
      for (const command of before) {
        yield* shop.run(command);
      }
      const answer = yield* shop.run(source(last));
      expect(answer?.notApplied).toBeUndefined();
      expect({ name, ...shop.row() }).toMatchObject({ name, stock: 7, unit: 'ks' });
    }
  }),
);
