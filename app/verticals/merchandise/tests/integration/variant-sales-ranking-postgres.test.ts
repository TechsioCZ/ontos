import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import type { OrderSchema } from '../../shared/apis/records.ts';
import {
  VariantSalesRankingRequestSchema,
  VariantSalesUnavailableSchema,
} from '../../shared/apis/variant-sales-ranking.ts';
import { variantSalesRanking } from '../../src/services/variant-sales-ranking.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';
import { decodeState, withMerchandise } from './support/merchandise-database.ts';

const SHOP = 'akros-storefront';
const now = DateTime.makeUnsafe('2026-12-31T12:00:00.000Z');
const daysAgo = (days: number) => now.pipe(DateTime.subtract({ days }), DateTime.formatIso);
const line = (variant: string, quantity = 1) => ({
  productId: 'screw',
  productName: 'Šroub',
  quantity,
  sku: `CODE-${variant}`,
  taxClassificationCode: 'cz.vat.standard',
  unitPriceMinor: 100,
  variantId: variant,
  vatRate: 21,
});
const order = (id: string, age: number, lines: readonly object[], extra: Partial<typeof OrderSchema.Encoded> = {}) => ({
  channel: 'STOREFRONT',
  createdAt: daysAgo(age),
  id,
  lines,
  number: `OBJ-${id}`,
  partyId: 'storefront-guest',
  pricesIncludeVat: false,
  status: 'NEW',
  storefrontAppId: SHOP,
  totalMinor: 121,
  totalVatMinor: 21,
  updatedAt: daysAgo(age),
  ...extra,
});
const withoutShop = ({ storefrontAppId: _shop, ...rest }: ReturnType<typeof order>) => rest;
const withOrders = <A, E>(orders: readonly object[], run: (fixture: MerchandiseFixture) => Effect.Effect<A, E>) =>
  withMerchandise(decodeState({ movements: [], orders, products: [] }), run);
const lastDays = (days: number) => ({ _tag: 'LastDays', days }) as const;
const wholeHistory = { _tag: 'WholeHistory' } as const;
const rank = (
  { db, scope }: MerchandiseFixture,
  request: Partial<typeof VariantSalesRankingRequestSchema.Encoded> = {},
) =>
  variantSalesRanking(
    db,
    scope,
    Schema.decodeUnknownSync(VariantSalesRankingRequestSchema)({
      period: lastDays(30),
      storefrontAppId: SHOP,
      ...request,
    }),
    now,
  );
const ranked = (...rows: readonly (readonly [variant: string, orders: number])[]) => ({
  _tag: 'Ranked',
  variants: rows.map(([variant, distinctOrders]) => ({
    distinctOrders,
    variantCode: `CODE-${variant}`,
    variantId: variant,
  })),
});
const erpDocuments = (...documents: readonly (readonly [kind: 'CREDIT_NOTE' | 'INVOICE', totalMinor: number])[]) => ({
  erpState: {
    documents: documents.map(([kind, totalMinor], index) => ({ kind, number: `D${String(index)}`, totalMinor })),
    erpDocumentId: 'ERP1',
    observedAt: daysAgo(0),
  },
});

it.live('S01: orders count, not pieces, and two lines of one order count once', () =>
  withOrders(
    [
      order('O1', 1, [line('A', 25_000), line('A', 25_000), line('B'), line('C')]),
      order('O2', 1, [line('B'), line('C')]),
      order('O3', 1, [line('C')]),
    ],
    (fixture) =>
      Effect.gen(function* s01() {
        expect(yield* rank(fixture)).toEqual(ranked(['C', 3], ['B', 2], ['A', 1]));
        expect(yield* rank(fixture, { candidateVariantIds: ['A', 'B'], limit: 1 })).toEqual(ranked(['B', 2]));
      }),
  ),
);

it.live('S02: each period ranks its own orders', () =>
  withOrders(
    [
      ...['O1', 'O2', 'O3'].map((id) => order(id, 61, [line('A')])),
      ...['O4', 'O5'].map((id) => order(id, 6, [line('B')])),
    ],
    (fixture) =>
      Effect.gen(function* s02() {
        expect(yield* rank(fixture, { limit: 1 })).toEqual(ranked(['B', 2]));
        expect(yield* rank(fixture, { limit: 1, period: wholeHistory })).toEqual(ranked(['A', 3]));
      }),
  ),
);

it.live('leaves out other e-shops, staff and cancelled orders and fully credited ones', () =>
  withOrders(
    [
      order('kept', 1, [line('A')], erpDocuments(['INVOICE', 121], ['CREDIT_NOTE', 60])),
      order('returned', 1, [line('B')], erpDocuments(['INVOICE', 121], ['CREDIT_NOTE', 121])),
      order('cancelled', 1, [line('C')], { status: 'CANCELLED' }),
      order('other-shop', 1, [line('D')], { storefrontAppId: 'sroubshop-storefront' }),
      withoutShop(order('staff', 1, [line('E')], { channel: 'STAFF' })),
    ],
    (fixture) =>
      Effect.gen(function* excluded() {
        expect(yield* rank(fixture)).toEqual(ranked(['A', 1]));
        expect(yield* rank(fixture, { storefrontAppId: 'sroubshop-storefront' })).toEqual(ranked(['D', 1]));
      }),
  ),
);

it.live('orders ties by code, then id, and ranks a product without variants under its own id', () => {
  const { variantId: _variant, ...standalone } = line('Z');
  return withOrders(
    [order('O1', 1, [line('b'), { ...line('a2'), sku: 'CODE-a' }, { ...line('a1'), sku: 'CODE-a' }, standalone])],
    (fixture) =>
      Effect.gen(function* ties() {
        const answer = yield* rank(fixture);
        expect(answer).toMatchObject({
          variants: [{ variantId: 'screw' }, { variantId: 'a1' }, { variantId: 'a2' }, { variantId: 'b' }],
        });
      }),
  );
});

it.live('tells a period without sales from sales whose e-shop is unknown', () =>
  withOrders([withoutShop(order('unknown', 20, [line('A')])), order('known', 10, [line('B')])], (fixture) =>
    Effect.gen(function* availability() {
      expect(yield* rank(fixture, { period: lastDays(5) })).toEqual(ranked());
      expect(yield* rank(fixture, { candidateVariantIds: ['A'] })).toEqual(ranked());
      const unknownShop = yield* rank(fixture, { storefrontAppId: 'sroubshop-storefront' });
      expect(Schema.is(VariantSalesUnavailableSchema)(unknownShop)).toBe(true);
    }),
  ),
);
