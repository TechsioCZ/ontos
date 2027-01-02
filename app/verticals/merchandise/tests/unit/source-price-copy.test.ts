import { DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema, MerchandiseLifecycleConflict } from '../../shared/actions/apply-command.ts';
import type { ApplyUpsertSourceProductCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { productSearchText } from '../../src/services/merchandise-store.ts';
import type { TakenSourcePrice } from '../../src/services/source-price-order.ts';
import { toProductRecord } from '../../src/services/stock-levels.ts';
import { TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';

// What the copy of Pricing's prices leaves in the shop, command after command, as persistence applies them: each one
// sees what the shop took with those before it.
type Upsert = typeof ApplyUpsertSourceProductCommandSchema.Encoded;
type Variant = Upsert['variants'][number];
type Command = typeof MerchandiseCommandSchema.Encoded;

const start = DateTime.makeUnsafe('2026-12-31T05:00:00.000Z');
const instant = (minute: number) => DateTime.formatIso(DateTime.add(start, { minutes: minute }));
const [priceA, priceB] = ['30000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000002'] as const;

/** Pricing's answer about one price, said in the given minute. */
const from = (minute: number, revision = 1, priceId: string = priceA, priceKey = 'CZ|B2C|CZK|piece|1') => ({
  priceSource: { observedAt: instant(minute), priceId, priceKey, revision },
});
const costs = (priceNetMinor: number, minute: number, revision = 1) => ({ priceNetMinor, ...from(minute, revision) });
const ended = (minute: number, priceId: string = priceA) => ({
  priceRemoved: true as const,
  ...from(minute, 1, priceId),
});
/** A price of more than two decimals: the shop cannot take it. */
const imprecise = { priceNetMinor: null };
/** No price under the company's price key, or none that could be read. */
const silent = {};

const variant = (stated: Partial<Variant>, code = 'V1'): Variant => ({
  catalogVariantId: `catalog-${code}`,
  sku: `ERP-${code}`,
  stockOnHand: 7,
  ...stated,
});
const source = (variants: Upsert['variants'], lifecycle: Upsert['lifecycle'] = 'ACTIVE'): Upsert => ({
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product-1',
  erpCode: 'ERP-1',
  lifecycle,
  name: 'ERP product',
  sourceRecordId: 'product:erpId:ERP-1',
  sourceUpdatedAt: '2026-11-20T10:00:00Z',
  variants,
});
const one = (stated: Partial<Variant>, lifecycle?: Upsert['lifecycle']) => source([variant(stated)], lifecycle);
/** A product staff created in the shop, which the copy links by its SKU. */
const native = {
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

/** `akros`: the shop that shows nothing Pricing has no price of. */
const makeShop = ({ akros = false } = {}) => {
  const taken = new Map<string, TakenSourcePrice>();
  let state: MerchandiseState = { movements: [], orders: [], products: [] };
  let step = 0;
  const run = Effect.fn('SourcePriceCopy.run')(function* run(command: Command) {
    step += 1;
    const decoded = yield* Schema.decodeEffect(MerchandiseCommandSchema)(command);
    const change = yield* evolveMerchandiseState(state, decoded, {
      actor: {
        principalId: '20000000-0000-4000-8000-000000000002',
        tenantId: '20000000-0000-4000-8000-000000000001',
      },
      akrosStorefront: akros,
      now: DateTime.add(start, { hours: step }),
      resourceId: `step-${String(step)}`,
      takenSourcePrices: taken,
      tax: TEST_TAX,
    });
    ({ state } = change);
    for (const row of change.takenSourcePrices ?? []) {
      taken.set(row.catalogVariantId, row);
    }
    return { ...change.sourceUpsert, recorded: change.takenSourcePrices?.length ?? 0 };
  });
  const product = () => {
    const [row] = state.products;
    return row ?? expect.unreachable('The shop holds no product');
  };
  return {
    product,
    /** Staff put the product on sale or take it off. */
    publish: (published: boolean) =>
      Effect.suspend(() => run({ _tag: 'UpdateProduct', id: product().id, patch: { published } })),
    /** The row as it was stored before the shop recorded who took it off sale. */
    forgetWhoHidIt: () => {
      const { offSaleBy: _offSaleBy, ...row } = product();
      state = { ...state, products: [row] };
    },
    /** The product as the storefront reads it: undefined when it is hidden, else its offered variants. */
    run,
    shown: () => {
      const record = toProductRecord(product(), { total: 0, variants: new Map() }, TEST_RATES, {});
      return record.published === false
        ? undefined
        : (record.variantRecords ?? []).flatMap(({ active, sku }) => (active ? [sku] : []));
    },
    taken,
  };
};
type Shop = ReturnType<typeof makeShop>;
const eachRow = <E>(test: (shop: Shop, kind: string) => Effect.Effect<void, E>) =>
  Effect.gen(function* ownAndLinked() {
    yield* test(makeShop(), 'own');
    const linked = makeShop();
    yield* linked.run(native);
    yield* test(linked, 'linked');
  });

it.effect('takes a product off sale when the very price it sells at ended, and back on sale with the next one', () =>
  eachRow(
    Effect.fnUntraced(function* endAndReturn(shop, kind) {
      yield* shop.run(one(costs(10_000, 1)));
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 10_000 });
      expect(shop.product().published, kind).not.toBe(false);
      expect(yield* shop.run(one(ended(2))), kind).toMatchObject({ outcome: 'UPDATED' });
      expect(shop.product().published, kind).toBe(false);
      expect(yield* shop.run(one(ended(3))), kind).toMatchObject({ outcome: 'UNCHANGED', recorded: 0 });
      // A price that could not be read does not bring the old one back on sale.
      yield* shop.run(one(silent));
      expect(shop.product().published, kind).toBe(false);
      yield* shop.run(one(costs(11_000, 4, 2)));
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 11_000, published: true });
      expect(shop.product().priceHold, kind).toBeUndefined();
    }),
  ),
);

it.effect('takes nothing off sale for the end of a price that is not known to be the one it sells at', () =>
  eachRow(
    Effect.fnUntraced(function* unknownEnd(shop, kind) {
      yield* shop.run(one(costs(10_000, 1)));
      // The company's price key changed, and under the new one the variant once had a price that ended.
      expect(yield* shop.run(one(ended(2, priceB))), kind).toMatchObject({ outcome: 'UNCHANGED', priceEndsUnknown: 1 });
      expect(shop.product().published, kind).not.toBe(false);
      const otherKey = { priceRemoved: true as const, ...from(2, 1, priceA, 'CZ|B2B|CZK|piece|1') };
      expect(yield* shop.run(one(otherKey)), kind).toMatchObject({ outcome: 'UNCHANGED', priceEndsUnknown: 1 });
      // A row priced before the shop recorded which price it took.
      shop.taken.clear();
      expect(yield* shop.run(one(ended(3))), kind).toMatchObject({ outcome: 'UNCHANGED', priceEndsUnknown: 1 });
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 10_000 });
      expect(shop.product().published, kind).not.toBe(false);
    }),
  ),
);

it.effect('does not let an older answer put a price back whose end the shop could not tie to the one it stores', () =>
  eachRow(
    Effect.fnUntraced(function* fencedEnd(shop, kind) {
      yield* shop.run(one(costs(10_000, 1)));
      // A row priced before the shop recorded which price it took: its first news is an end.
      shop.taken.clear();
      expect(yield* shop.run(one(ended(3))), kind).toMatchObject({ priceEndsUnknown: 1, recorded: 1 });
      expect(shop.product().published, kind).not.toBe(false);
      expect(yield* shop.run(one(costs(9000, 2))), kind).toMatchObject({ outcome: 'UNCHANGED', recorded: 0 });
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 10_000 });
      // The time alone ties no price to the row: a second end still takes nothing off sale.
      expect(yield* shop.run(one(ended(4))), kind).toMatchObject({ priceEndsUnknown: 1 });
      expect(shop.product().published, kind).not.toBe(false);
      yield* shop.run(one(costs(11_000, 5, 2)));
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 11_000 });
      expect(yield* shop.run(one(ended(6))), kind).not.toHaveProperty('priceEndsUnknown');
      expect(shop.product().published, kind).toBe(false);
    }),
  ),
);

it.effect('keeps which price it took when another one ends, and a hidden product hidden', () =>
  eachRow(
    Effect.fnUntraced(function* otherEnd(shop, kind) {
      yield* shop.run(one(costs(10_000, 1)));
      yield* shop.publish(false);
      expect(yield* shop.run(one(ended(3, priceB))), kind).toMatchObject({ priceEndsUnknown: 1, recorded: 1 });
      expect(shop.taken.get('catalog-V1'), kind).toMatchObject({ priceId: priceA, priceMinor: 10_000, removed: false });
      yield* shop.run(one(costs(9000, 2)));
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 10_000, published: false });
      // The very price it took ends, and the next one comes: staff hid the product, so it stays hidden.
      yield* shop.run(one(ended(4)));
      yield* shop.run(one(costs(12_000, 5, 2)));
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 12_000, published: false });
    }),
  ),
);

it.effect('creates no product at a price older than an end it heard of', () =>
  Effect.gen(function* neverCreated() {
    const shop = makeShop();
    expect(yield* shop.run(one(ended(3)))).toMatchObject({ outcome: 'UNCHANGED', recorded: 1 });
    expect(yield* shop.run(one(costs(10_000, 2)))).toMatchObject({ outcome: 'UNCHANGED' });
    expect(yield* shop.run(one(costs(11_000, 4, 2)))).toMatchObject({ outcome: 'CREATED' });
    expect(shop.product()).toMatchObject({ currentPriceMinor: 11_000 });
  }),
);

it.effect('leaves a linked product at the price staff set after the copy, when the copied price ends', () =>
  Effect.gen(function* staffPrice() {
    const shop = makeShop();
    yield* shop.run(native);
    yield* shop.run(one(costs(10_000, 1)));
    yield* shop.run({ _tag: 'BulkUpdateProducts', ids: [shop.product().id], patch: { priceChangePercent: 20 } });
    expect(yield* shop.run(one(ended(2)))).toMatchObject({ priceEndsUnknown: 1 });
    expect(shop.product()).toMatchObject({ currentPriceMinor: 12_000 });
    expect(shop.product().published).not.toBe(false);
  }),
);

it.effect('leaves a linked ŠroubShop product exactly as it is when Pricing never held its price', () =>
  Effect.gen(function* neverPriced() {
    const shop = makeShop();
    yield* shop.run(native);
    yield* shop.run(one(silent));
    const before = shop.product();
    expect(before).toMatchObject({ currentPriceMinor: 9000 });
    expect(before.published).not.toBe(false);
    expect(yield* shop.run(one(silent))).toMatchObject({ outcome: 'UNCHANGED', recorded: 0 });
    expect(shop.product()).toBe(before);
  }),
);

it.effect('keeps a product on sale at its last good price when the new one has more than two decimals', () =>
  eachRow(
    Effect.fnUntraced(function* imprecisePrice(shop, kind) {
      yield* shop.run(one(costs(10_000, 1)));
      const before = shop.product();
      expect(yield* shop.run(one(imprecise)), kind).toMatchObject({ outcome: 'UNCHANGED', recorded: 0 });
      expect(shop.product(), kind).toBe(before);
      expect(before.published, kind).not.toBe(false);
    }),
  ),
);

it.effect('never puts on sale what staff took off, whatever the ERP or a price does later', () =>
  eachRow(
    Effect.fnUntraced(function* staffChoice(shop, kind) {
      yield* shop.run(one(costs(10_000, 1)));
      yield* shop.publish(false);
      yield* shop.run(one(costs(10_000, 2)));
      expect(shop.product().published, `${kind}: a daily check`).toBe(false);
      // Only the hold changes on a hidden row, and it is kept all the same.
      expect(yield* shop.run(one(ended(3))), kind).toMatchObject({ outcome: 'UPDATED' });
      expect(shop.product().priceHold?.catalogVariantIds, kind).toEqual(['catalog-V1']);
      yield* shop.run(one(costs(11_000, 4, 2)));
      expect(shop.product().published, `${kind}: a returning price`).toBe(false);

      yield* shop.publish(true);
      yield* shop.run(one(costs(11_000, 5, 2)));
      expect(shop.product().published, `${kind}: staff put it back`).toBe(true);

      yield* shop.run(one({ priceRemoved: true, ...from(6, 2) }));
      const refused = yield* shop.publish(true).pipe(Effect.result);
      expect(Result.isFailure(refused) && Schema.is(MerchandiseLifecycleConflict)(refused.failure), kind).toBe(true);
      yield* shop.publish(false);
      yield* shop.run(one(costs(12_000, 7, 3)));
      expect(shop.product().published, `${kind}: hidden while the price was missing`).toBe(false);
    }),
  ),
);

it.effect('keeps an archived product off sale when its price or its source comes back', () =>
  Effect.gen(function* archived() {
    const shop = makeShop();
    yield* shop.run(one(costs(10_000, 1)));
    yield* shop.run(one(ended(2)));
    yield* shop.run({ _tag: 'ArchiveProduct', id: shop.product().id, reason: 'Staff archived it' });
    expect(shop.product().priceHold?.publish).toBe(false);
    yield* shop.run(one(costs(11_000, 3, 2)));
    expect(shop.product().published).toBe(false);
  }),
);

it.effect(
  'brings back only what the ERP took off sale itself, and leaves rows hidden by nobody known as they are',
  () =>
    Effect.gen(function* lifecycle() {
      const shop = makeShop();
      yield* shop.run(one(costs(10_000, 1)));
      for (const off of ['DRAFT', 'RETIRED'] as const) {
        yield* shop.run(one(costs(10_000, 2), off));
        expect(shop.product().published, off).toBe(false);
        yield* shop.run(one(costs(10_000, 3)));
        expect(shop.product().published, off).toBe(true);
      }
      // A row the ERP had archived before this was recorded: its archive names the ERP.
      yield* shop.run(one(costs(10_000, 4), 'RETIRED'));
      shop.forgetWhoHidIt();
      yield* shop.run(one(costs(10_000, 5)));
      expect(shop.product().published).toBe(true);

      yield* shop.publish(false);
      shop.forgetWhoHidIt();
      expect(yield* shop.run(one(costs(10_000, 6)))).toMatchObject({ outcome: 'UNCHANGED' });
      yield* shop.run(one(costs(11_000, 7, 2)));
      expect(shop.product()).toMatchObject({ currentPriceMinor: 11_000, published: false });
      yield* shop.publish(true);
      yield* shop.run(one(costs(11_000, 8, 2)));
      expect(shop.product().published).toBe(true);

      // The ERP archives and brings back a row staff had hidden before: it stays the staff's to publish.
      yield* shop.publish(false);
      yield* shop.run(one(costs(11_000, 9, 2), 'RETIRED'));
      expect(shop.product().demoArchive).toBeDefined();
      yield* shop.run(one(costs(11_000, 10, 2)));
      expect(shop.product().demoArchive).toBeUndefined();
      expect(shop.product().published).toBe(false);
    }),
);

const draft = (...variants: Variant[]) => source(variants, 'DRAFT');
it.effect('puts a draft product whose variants were all replaced back on sale once one of them has a price', () =>
  Effect.gen(function* replacedVariants() {
    const shop = makeShop();
    yield* shop.run(
      draft(
        variant({ ...costs(10_000, 1), stockOnHand: 0 }, 'V1'),
        variant({ ...costs(20_000, 1), stockOnHand: 0 }, 'V2'),
      ),
    );
    yield* shop.publish(true);
    yield* shop.run(draft(variant(silent, 'N1'), variant(silent, 'N2')));
    expect(shop.product().published).toBe(false);
    yield* shop.run(draft(variant(costs(30_000, 2), 'N1'), variant(silent, 'N2')));
    expect(shop.product().published).toBe(true);
    expect(shop.product().priceHold).toBeUndefined();
  }),
);

const group = {
  ...native,
  sku: 'GROUP',
  variants: ['A', 'B'].map((sku) => ({ attributes: '', id: `v-${sku}`, name: sku, priceMinor: 500, sku })),
} as const;
const part = (code: string, stated: Partial<Variant>, lifecycle?: Upsert['lifecycle']): Upsert => ({
  ...source([{ ...variant(stated, code), sku: code }], lifecycle),
  catalogProductId: `catalog-product-${code}`,
  erpCode: code,
  sourceRecordId: `product:erpId:${code}`,
});

it.effect('keeps a shop product off sale until every ERP product linked to it has its price back', () =>
  Effect.gen(function* twoSources() {
    const shop = makeShop();
    yield* shop.run(group);
    yield* shop.run(part('A', costs(700, 1)));
    yield* shop.run(part('B', costs(700, 1)));
    yield* shop.run(part('A', ended(2)));
    yield* shop.run(part('B', costs(800, 3, 2)));
    expect(shop.product().published).toBe(false);
    yield* shop.run(part('A', costs(700, 4, 2)));
    expect(shop.product().published).toBe(true);
  }),
);

it.effect('leaves a product off sale when a link whose price ended goes, however it goes', () =>
  Effect.gen(function* unlinkedWhileHeld() {
    const unlinked = makeShop();
    yield* unlinked.run(native);
    yield* unlinked.run(one(costs(10_000, 1)));
    yield* unlinked.run(one(ended(2)));
    yield* unlinked.run({ _tag: 'SetSymmyLink', action: 'UNLINK', id: unlinked.product().id });
    expect(unlinked.product().published).toBe(false);
    expect(unlinked.product().priceHold).toBeUndefined();

    const shop = makeShop();
    yield* shop.run(group);
    for (const code of ['A', 'B']) {
      yield* shop.run(part(code, costs(700, 1)));
      yield* shop.run(part(code, ended(2)));
    }
    yield* shop.run(part('A', silent, 'RETIRED'));
    expect(shop.product().priceHold).toEqual({ catalogVariantIds: ['catalog-B'], publish: false });
    // The variant that left still has no valid price, so the return of the other does not sell the row.
    yield* shop.run(part('B', costs(800, 3, 2)));
    expect(shop.product().published).toBe(false);
  }),
);

const tiers = (priceNetMinor: number, minute: number) => ({
  minimumQuantity: minute,
  priceTiers: [{ minimumQuantity: 10, priceNetMinor }],
  termsStatedAt: instant(minute),
});
it.effect('leaves out the price, quantity prices and terms a slower copy read before those the shop took', () =>
  Effect.gen(function* slowerCopy() {
    const shop = makeShop();
    yield* shop.run(one({ ...costs(10_000, 5, 2), ...tiers(900, 5) }));
    const newest = shop.product();
    expect(newest).toMatchObject({ currentPriceMinor: 10_000, minimumQuantity: 5 });
    expect(yield* shop.run(one({ ...costs(9000, 4), ...tiers(800, 4) }))).toMatchObject({ outcome: 'UNCHANGED' });
    expect(shop.product()).toBe(newest);
    expect(yield* shop.run(one(ended(4)))).not.toHaveProperty('priceEndsUnknown');
    expect(shop.product()).toBe(newest);
    // Within one instant the later revision is the later answer; a scheduled price can have a lower one than the last.
    yield* shop.run(one(costs(9000, 5)));
    expect(shop.product()).toBe(newest);
    yield* shop.run(one({ ...costs(8000, 6, 1), ...tiers(700, 6) }));
    expect(shop.product()).toMatchObject({ currentPriceMinor: 8000, minimumQuantity: 6 });
    expect(shop.product().priceTiers).not.toEqual(newest.priceTiers);
  }),
);

it.effect('takes newer names and terms of a copy without the older price it carries', () =>
  eachRow(
    Effect.fnUntraced(function* termsRenewed(shop, kind) {
      yield* shop.run(one({ ...costs(10_000, 5, 2), ...tiers(900, 5) }));
      yield* shop.run(one({ ...costs(9000, 4), ...tiers(800, 6) }));
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 10_000, minimumQuantity: 6 });
      expect(shop.taken.get('catalog-V1'), kind).toMatchObject({ priceMinor: 10_000, revision: 2 });
      // Terms alone, without a word of the price, do not open the way for the older one either.
      yield* shop.run(one(tiers(700, 7)));
      yield* shop.run(one(costs(9000, 4)));
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 10_000, minimumQuantity: 7 });
    }),
  ),
);

it.effect(
  'takes the price Pricing announced after a copy without any, and not the one an older copy still carries',
  () =>
    eachRow(
      Effect.fnUntraced(function* silentThenAnnounced(shop, kind) {
        yield* shop.run(one(costs(10_000, 1)));
        yield* shop.run(one(silent));
        yield* shop.run(one(costs(12_000, 5, 2)));
        yield* shop.run(one(silent));
        yield* shop.run(one(costs(10_000, 4)));
        expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 12_000 });
        expect(shop.product().published, kind).not.toBe(false);
      }),
    ),
);

it.effect('records nothing when a check finds the same price and terms again', () =>
  Effect.gen(function* dailyCheck() {
    const shop = makeShop();
    const terms = { minimumQuantity: 2, termsStatedAt: instant(1) };
    expect(yield* shop.run(one({ ...costs(10_000, 1), ...terms }))).toMatchObject({ outcome: 'CREATED', recorded: 1 });
    expect(yield* shop.run(one({ ...costs(10_000, 900), ...terms }))).toMatchObject({
      outcome: 'UNCHANGED',
      recorded: 0,
    });
  }),
);

const left = (figure: 'PRICE' | 'TERMS', reason: 'NOT_STORED' | 'OLDER' | 'UNDATED', code = 'V1') => ({
  catalogVariantId: `catalog-${code}`,
  figure,
  reason,
});
it.effect(
  'names an older price, an older end and older terms it left out, and nothing when it really changed nothing',
  () =>
    eachRow(
      Effect.fnUntraced(function* olderNamed(shop, kind) {
        expect(yield* shop.run(one({ ...costs(10_000, 5, 2), ...tiers(900, 5) })), kind).not.toHaveProperty(
          'notApplied',
        );
        const same = yield* shop.run(one({ ...costs(10_000, 6, 2), ...tiers(900, 5) }));
        expect(same, kind).toMatchObject({ outcome: 'UNCHANGED' });
        expect(same, kind).not.toHaveProperty('notApplied');
        expect(yield* shop.run(one({ ...costs(9000, 4), ...tiers(800, 4) })), kind).toMatchObject({
          notApplied: [left('TERMS', 'OLDER'), left('PRICE', 'OLDER')],
          outcome: 'UNCHANGED',
        });
        expect(yield* shop.run(one(ended(4))), kind).toMatchObject({ notApplied: [left('PRICE', 'OLDER')] });
        // What was left out stays named beside a change of something else.
        expect(yield* shop.run(one({ ...costs(9000, 4), ...tiers(700, 7) })), kind).toMatchObject({
          notApplied: [left('PRICE', 'OLDER')],
          outcome: 'UPDATED',
        });
      }),
    ),
);

it.effect('says that a product it did not create stores no price, a first price of 0 too', () =>
  Effect.gen(function* notCreated() {
    const shop = makeShop();
    expect(yield* shop.run(one(costs(0, 1)))).toMatchObject({
      notApplied: [left('PRICE', 'NOT_STORED')],
      outcome: 'UNCHANGED',
      recorded: 0,
    });
    // Its end was heard after this price was read: left out, and still no row.
    yield* shop.run(one(ended(3)));
    expect(yield* shop.run(one(costs(10_000, 2)))).toMatchObject({
      notApplied: [left('PRICE', 'OLDER')],
      outcome: 'UNCHANGED',
    });
    const created = yield* shop.run(one(costs(11_000, 4, 2)));
    expect(created).toMatchObject({ outcome: 'CREATED' });
    expect(created).not.toHaveProperty('notApplied');
    // A row that exists stores 0 as Pricing says, and is off sale.
    expect(yield* shop.run(one(costs(0, 5, 3)))).not.toHaveProperty('notApplied');
    expect(shop.product()).toMatchObject({ currentPriceMinor: 0, published: false });
  }),
);

it.effect('names the variant its linked shop product lacks', () =>
  Effect.gen(function* lacksVariant() {
    const shop = makeShop();
    yield* shop.run(group);
    const both = source([
      { ...variant(costs(700, 1), 'A'), sku: 'A' },
      { ...variant(costs(800, 1), 'C'), sku: 'C' },
    ]);
    expect(yield* shop.run(both)).toMatchObject({ notApplied: [left('PRICE', 'NOT_STORED', 'C')], outcome: 'UPDATED' });
  }),
);

it.effect('lets no undated price or terms change a variant whose dated price ended', () =>
  eachRow(
    Effect.fnUntraced(function* undated(shop, kind) {
      // Before anything dated, an older release may still write without times.
      expect(yield* shop.run(one({ minimumQuantity: 2, priceNetMinor: 9500 })), kind).not.toHaveProperty('notApplied');
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 9500, minimumQuantity: 2 });
      yield* shop.run(one(costs(10_000, 1)));
      yield* shop.run(one(ended(2)));
      const off = shop.product();
      expect(off.published, kind).toBe(false);
      const legacy = {
        minimumQuantity: 9,
        priceNetMinor: 10_000,
        priceTiers: [{ minimumQuantity: 10, priceNetMinor: 5 }],
      };
      expect(yield* shop.run(one(legacy)), kind).toMatchObject({
        notApplied: [left('TERMS', 'UNDATED'), left('PRICE', 'UNDATED')],
        outcome: 'UNCHANGED',
        recorded: 0,
      });
      expect(shop.product(), kind).toBe(off);
      yield* shop.run(one({ ...costs(11_000, 3, 2), ...tiers(900, 3) }));
      expect(yield* shop.run(one({ minimumQuantity: 9 })), kind).toMatchObject({
        notApplied: [left('TERMS', 'UNDATED')],
      });
      expect(shop.product(), kind).toMatchObject({ currentPriceMinor: 11_000, minimumQuantity: 3, published: true });
      // The unit comes with the stock and has no time of its own.
      expect(yield* shop.run(one({ unit: 'ks' })), kind).not.toHaveProperty('notApplied');
    }),
  ),
);

it.effect('lets no undated price create a product whose end it heard, and keeps what staff hid or priced', () =>
  Effect.gen(function* undatedStaff() {
    const shop = makeShop();
    yield* shop.run(one(ended(3)));
    expect(yield* shop.run(one({ priceNetMinor: 10_000 }))).toMatchObject({
      notApplied: [left('PRICE', 'UNDATED')],
      outcome: 'UNCHANGED',
    });

    const linked = makeShop();
    yield* linked.run(native);
    yield* linked.run(one(costs(10_000, 1)));
    yield* linked.run({ _tag: 'BulkUpdateProducts', ids: [linked.product().id], patch: { priceChangePercent: 20 } });
    yield* linked.publish(false);
    yield* linked.run(one({ priceNetMinor: 10_000 }));
    expect(linked.product()).toMatchObject({ currentPriceMinor: 12_000, published: false });
  }),
);

/** Pricing proved that it never had a price of the variant under the shop's key. */
const missing = (minute: number) => ({
  priceMissing: true as const,
  priceSource: { observedAt: instant(minute), priceKey: 'CZ|B2C|CZK|piece|1' },
});
const akrosShop = () => makeShop({ akros: true });

it.effect('hides an AKROS product sold at an old price Pricing does not have, until a price arrives', () =>
  Effect.gen(function* oldPrice() {
    const own = akrosShop();
    const linked = akrosShop();
    yield* linked.run(native);
    for (const shop of [own, linked]) {
      yield* shop.run(one({ priceNetMinor: 10_000 }));
      expect(shop.shown()).toEqual([]);
      expect(yield* shop.run(one(missing(2)))).toMatchObject({ outcome: 'UPDATED' });
      expect(shop.product()).toMatchObject({ currentPriceMinor: 10_000, published: false });
      // Neither a price that was not read nor one read before it was missing brings it back.
      yield* shop.run(one(silent));
      yield* shop.run(one(costs(9000, 1)));
      expect(shop.shown()).toBeUndefined();
      yield* shop.run(one(costs(11_000, 3)));
      expect(shop.shown()).toEqual([]);
      expect(shop.product()).toMatchObject({ currentPriceMinor: 11_000 });
      // The end of a price the shop did not know to be its own, and a price of 0, hide it too.
      expect(yield* shop.run(one(ended(4, priceB)))).not.toHaveProperty('priceEndsUnknown');
      expect(shop.shown()).toBeUndefined();
      yield* shop.run(one(costs(12_000, 5)));
      expect(shop.shown()).toEqual([]);
      yield* shop.run(one(costs(0, 6)));
      expect(shop.shown()).toBeUndefined();
    }
  }),
);

it.effect('hides only the AKROS variants without a price, and the product once none has one', () =>
  Effect.gen(function* partlyPriced() {
    const shop = akrosShop();
    const copy = (first: Partial<Variant>, second: Partial<Variant>) =>
      shop.run(source([variant(first, 'V1'), variant(second, 'V2')]));
    yield* copy(costs(10_000, 1), costs(20_000, 1));
    expect(shop.shown()).toEqual(['ERP-V1', 'ERP-V2']);
    yield* copy(missing(2), costs(20_000, 2));
    expect(shop.shown()).toEqual(['ERP-V2']);
    expect(productSearchText(shop.product())).not.toContain('erp-v1');
    // Staff may still edit and publish it; the variant stays hidden.
    yield* shop.publish(true);
    expect(shop.shown()).toEqual(['ERP-V2']);
    yield* copy(missing(3), ended(3));
    expect(shop.shown()).toBeUndefined();
    yield* copy(costs(10_000, 4), missing(4));
    expect(shop.shown()).toEqual(['ERP-V1']);
    yield* copy(costs(10_000, 5), costs(0, 5));
    yield* copy(silent, silent);
    expect(shop.shown()).toEqual(['ERP-V1']);
    yield* copy(costs(10_000, 6), costs(20_000, 6));
    expect(shop.shown()).toEqual(['ERP-V1', 'ERP-V2']);
    expect(shop.product().priceHold).toBeUndefined();
  }),
);

it.effect('hides an AKROS product that became a group of variants none of which has a price yet', () =>
  Effect.gen(function* becameGroup() {
    const shop = akrosShop();
    const split = (first: Partial<Variant>) => shop.run(source([variant(first, 'V2'), variant(missing(2), 'V3')]));
    yield* shop.run(one({ ...costs(10_000, 1), stockOnHand: 0 }));
    expect(shop.shown()).toEqual([]);
    yield* split(missing(2));
    expect(shop.product().variants).toHaveLength(2);
    expect(shop.shown()).toBeUndefined();
    yield* split(costs(20_000, 3));
    expect(shop.shown()).toEqual(['ERP-V2']);
  }),
);

it.effect('sells no old price of an AKROS variant that is unlinked while it waits for one', () =>
  Effect.gen(function* unlinkedVariant() {
    const shop = akrosShop();
    yield* shop.run(group);
    yield* shop.run(part('A', costs(700, 1)));
    yield* shop.run(part('B', missing(1)));
    expect(shop.shown()).toEqual(['A']);
    yield* shop.run({ _tag: 'SetSymmyLink', action: 'UNLINK', id: shop.product().id });
    expect(shop.shown()).toEqual(['A']);
  }),
);

it.effect('keeps an AKROS product staff hid hidden when its price arrives', () =>
  Effect.gen(function* hiddenByStaff() {
    const shop = akrosShop();
    yield* shop.run(one(costs(10_000, 1)));
    yield* shop.publish(false);
    yield* shop.run(one(costs(11_000, 2)));
    expect(shop.shown()).toBeUndefined();
    yield* shop.run(one(missing(3)));
    yield* shop.run(one(costs(12_000, 4)));
    expect(shop.shown()).toBeUndefined();
  }),
);

it.effect('leaves a product of another shop as it is when Pricing never had its price', () =>
  eachRow(
    Effect.fnUntraced(function* otherShop(shop, kind) {
      yield* shop.run(one(costs(10_000, 1)));
      const before = shop.product();
      expect(yield* shop.run(one(missing(2))), kind).toMatchObject({ outcome: 'UNCHANGED', recorded: 0 });
      expect(shop.product(), kind).toBe(before);
    }),
  ),
);
