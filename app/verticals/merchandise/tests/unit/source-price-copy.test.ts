import { DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema, MerchandiseLifecycleConflict } from '../../shared/actions/apply-command.ts';
import type { ApplyUpsertSourceProductCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import type { TakenSourcePrice } from '../../src/services/source-price-order.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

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

const makeShop = () => {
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
    run,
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
