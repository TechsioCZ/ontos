import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema, SourceUpsertResultSchema } from '../../shared/actions/apply-command.ts';
import type { ApplyUpsertSourceProductCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

// Which stated stock an answer proves the shop to hold: the copy settles that stock and asks again for the rest.
type Upsert = typeof ApplyUpsertSourceProductCommandSchema.Encoded;
type Variant = Upsert['variants'][number];

const start = DateTime.makeUnsafe('2026-12-31T05:00:00.000Z');
const minute = (count: number) => DateTime.add(start, { minutes: count });
const seen = (count: number) => ({ stockObservations: { main: DateTime.formatIso(minute(count)) } });
const variant = (code: string, stated: Partial<Variant>): Variant => ({
  catalogVariantId: `catalog-${code}`,
  sku: `ERP-${code}`,
  ...stated,
});
const source = (...variants: Upsert['variants']): Upsert => ({
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-product-1',
  erpCode: 'ERP-1',
  lifecycle: 'ACTIVE',
  name: 'ERP product',
  sourceRecordId: 'product:erpId:ERP-1',
  sourceUpdatedAt: '2026-11-20T10:00:00Z',
  variants,
});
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
  let state: MerchandiseState = { movements: [], orders: [], products: [] };
  let step = 0;
  const run = Effect.fn('SourceStockTaken.run')(function* run(command: typeof MerchandiseCommandSchema.Encoded) {
    step += 1;
    const change = yield* evolveMerchandiseState(state, yield* Schema.decodeEffect(MerchandiseCommandSchema)(command), {
      actor: {
        principalId: '20000000-0000-4000-8000-000000000002',
        tenantId: '20000000-0000-4000-8000-000000000001',
      },
      now: minute(step * 10),
      resourceId: `step-${String(step)}`,
      tax: TEST_TAX,
    });
    ({ state } = change);
    return change.sourceUpsert;
  });
  return { deltas: () => state.movements.map(({ delta }) => delta), products: () => state.products, run };
};
const V1 = (stated: Partial<Variant>) => source(variant('V1', { priceNetMinor: 10_000, stockOnHand: 7, ...stated }));

it.effect('proves no stock of a product it did not create, and proves the same stock once a price creates it', () =>
  Effect.gen(function* skippedCreation() {
    const shop = makeShop();
    const unpriced = source(variant('V1', { stockOnHand: 7, ...seen(1) }));
    for (const skipped of [unpriced, V1({ priceNetMinor: 0, ...seen(1) })]) {
      const answer = yield* shop.run(skipped);
      expect(answer).toMatchObject({ outcome: 'UNCHANGED' });
      expect(answer).not.toHaveProperty('stockTaken');
    }
    expect(shop.products()).toEqual([]);
    expect(yield* shop.run(V1(seen(1)))).toMatchObject({ outcome: 'CREATED', stockTaken: ['catalog-V1'] });
    expect(shop.deltas()).toEqual([7]);
    // A row that lost its price still takes its stock.
    expect(yield* shop.run(V1({ priceNetMinor: 0, stockOnHand: 8, ...seen(2) }))).toMatchObject({
      outcome: 'UPDATED',
      stockTaken: ['catalog-V1'],
    });
  }),
);

it.effect('proves a repeated and a merely later figure, and no older or undated one, also when it is the same', () =>
  Effect.gen(function* observed() {
    for (const linked of [false, true]) {
      const shop = makeShop();
      if (linked) {
        yield* shop.run(native);
      }
      const taken = { stockTaken: ['catalog-V1'] };
      expect(yield* shop.run(V1(seen(5)))).toMatchObject({ ...taken, outcome: linked ? 'UPDATED' : 'CREATED' });
      expect(yield* shop.run(V1(seen(5)))).toMatchObject({ ...taken, outcome: 'UNCHANGED' });
      expect(yield* shop.run(V1(seen(6)))).toMatchObject(taken);
      const [held] = shop.products();
      for (const left of [{ ...seen(4), stockOnHand: 9 }, seen(4), { stockOnHand: 9 }, {}]) {
        const answer = yield* shop.run(V1(left));
        expect(answer).toMatchObject({ outcome: 'UNCHANGED' });
        expect(answer).not.toHaveProperty('stockTaken');
      }
      expect(shop.products()).toEqual([held]);
      expect(shop.deltas()).toEqual([7]);
    }
  }),
);

it.effect('proves a figure that a later shop order kept from moving the stock', () =>
  Effect.gen(function* laterOrder() {
    const shop = makeShop();
    yield* shop.run(native);
    yield* shop.run(V1(seen(1)));
    yield* shop.run({
      _tag: 'PlaceStorefrontOrder',
      clientRequestId: 'later-order',
      contact: { email: 'orders@example.test', name: 'Example contact' },
      deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
      lines: [{ expectedUnitPriceMinor: 10_000, productId: shop.products()[0]?.id ?? '', quantity: 2 }],
      shippingMethod: 'PPL',
    });
    expect(shop.deltas()).toEqual([7, -2]);
    expect(yield* shop.run(V1({ ...seen(2), stockOnHand: 9 }))).toMatchObject({ stockTaken: ['catalog-V1'] });
    expect(shop.deltas()).toEqual([7, -2]);
    expect(shop.products()[0]?.symmyStock).toMatchObject([{ catalogVariantId: 'catalog-V1', onHand: 9 }]);
  }),
);

it.effect('names the variants one by one: not the one its shop product lacks, the older one or one without stock', () =>
  Effect.gen(function* eachVariant() {
    const shop = makeShop();
    yield* shop.run({
      ...native,
      sku: 'GROUP',
      variants: ['A', 'B'].map((code) => ({
        attributes: '',
        id: `v-${code}`,
        name: code,
        priceMinor: 500,
        sku: `ERP-${code}`,
      })),
    });
    const priced = { priceNetMinor: 700, stockOnHand: 3 };
    const lacking = source(variant('A', { ...priced, ...seen(5) }), variant('C', { ...priced, ...seen(5) }));
    expect(yield* shop.run(lacking)).toMatchObject({ outcome: 'UPDATED', stockTaken: ['catalog-A'] });

    const own = makeShop();
    yield* own.run(source(variant('A', { ...priced, ...seen(5) }), variant('B', { ...priced, ...seen(5) })));
    const mixed = source(
      variant('A', { ...priced, ...seen(4), stockOnHand: 4 }),
      variant('B', { ...priced, ...seen(6), stockOnHand: 4 }),
      variant('D', { priceNetMinor: 700 }),
    );
    expect(yield* own.run(mixed)).toMatchObject({ outcome: 'UPDATED', stockTaken: ['catalog-B'] });
  }),
);

it.effect('proves nothing by a refusal, nor by an answer saved before the field existed', () =>
  Effect.gen(function* provesNothing() {
    const shop = makeShop();
    yield* shop.run({ ...native, active: false });
    const refused = yield* shop.run(V1(seen(1)));
    expect(refused).toMatchObject({ outcome: 'REFUSED' });
    expect(refused).not.toHaveProperty('stockTaken');
    const former = yield* Schema.decodeUnknownEffect(SourceUpsertResultSchema)({
      outcome: 'UPDATED',
      productId: 'symmy-catalog-product-1',
    });
    expect(former).not.toHaveProperty('stockTaken');
  }),
);
