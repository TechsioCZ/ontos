import { AvailabilitySetItemSchema } from '@app/availability-contracts/current-availability-values';
import { StorefrontStockRosterSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import {
  StorefrontSearchProductSchema,
  StorefrontSearchStockSchema,
} from '@app/commerce-storefront-api-contracts/search';
import type { StorefrontSearchStock } from '@app/commerce-storefront-api-contracts/search';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { attachListingStock, matchesStockFilter } from '../../api/ingress/listing-stock-answer.ts';

const tenantId = '50000000-0000-4000-8000-000000000001';
const productA = '10000000-0000-4000-8000-000000000001';
const productB = '10000000-0000-4000-8000-000000000004';
const a1 = '10000000-0000-4000-8000-000000000002';
const a2 = '10000000-0000-4000-8000-000000000005';
const b1 = '10000000-0000-4000-8000-000000000006';
const unitId = '10000000-0000-4000-8000-000000000009';

const catalogRef = <Kind extends string>(resourceType: Kind, resourceId: string) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: `commerce.catalog.${resourceType}`,
    tenantId,
  }) as const;
const unitRef = catalogRef('product-unit', unitId);
const productRefA = catalogRef('product', productA);
const productRefB = catalogRef('product', productB);
const variantRefA1 = catalogRef('variant', a1);
const variantRefA2 = catalogRef('variant', a2);
const variantRefB1 = catalogRef('variant', b1);

const decodeProduct = (productId: string, name: string) =>
  Schema.decodeUnknownSync(StorefrontSearchProductSchema)({
    link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
    matches: [],
    name,
    productId,
  });

const decodeRoster = (products: readonly unknown[]) => {
  const roster = Schema.decodeUnknownSync(StorefrontStockRosterSchema)({
    products,
    state: 'named',
  });
  if (roster.state !== 'named') {
    throw new Error('Expected a named roster');
  }
  return roster.products;
};

const rosterProducts = decodeRoster([
  {
    productRef: productRefA,
    variants: [
      { unitRef, variantRef: variantRefA1 },
      { unitRef, variantRef: variantRefA2 },
    ],
  },
  {
    productRef: productRefB,
    variants: [{ unitRef, variantRef: variantRefB1 }],
  },
]);

const answered = [
  Schema.decodeUnknownSync(AvailabilitySetItemSchema)({
    available: { amount: '2', unitRef },
    selection: { productRef: productRefA, variantRef: variantRefA1 },
    state: 'IN_STOCK',
    unitRef,
  }),
  Schema.decodeUnknownSync(AvailabilitySetItemSchema)({
    selection: { productRef: productRefA, variantRef: variantRefA2 },
    state: 'UNKNOWN',
    unitRef,
  }),
  Schema.decodeUnknownSync(AvailabilitySetItemSchema)({
    available: { amount: '0', unitRef },
    selection: { productRef: productRefB, variantRef: variantRefB1 },
    state: 'OUT_OF_STOCK',
    unitRef,
  }),
];

const productItems = [decodeProduct(productA, 'A'), decodeProduct(productB, 'B')];

const stockOf = ({ state, variants }: StorefrontSearchStock): StorefrontSearchStock => ({ state, variants });

const inStockVariant = (amount: string) =>
  stockOf({ state: 'IN_STOCK', variants: [{ available: { amount, unitId }, state: 'IN_STOCK', variantId: a1 }] });

describe('Listing stock answer (#1687, #1767)', () => {
  it('attaches per Product and Variant stock from the named roster and answer', () => {
    const attached = attachListingStock(productItems, rosterProducts, answered);
    expect(attached).toBeDefined();
    expect(attached?.[0]?.stock).toStrictEqual({
      state: 'IN_STOCK',
      variants: [
        { available: { amount: '2', unitId }, state: 'IN_STOCK', variantId: a1 },
        { state: 'UNKNOWN', variantId: a2 },
      ],
    });
    expect(attached?.[1]?.stock).toStrictEqual({
      state: 'OUT_OF_STOCK',
      variants: [{ available: { amount: '0', unitId }, state: 'OUT_OF_STOCK', variantId: b1 }],
    });
  });

  it('attaches a stock that passes the stock schema', () => {
    const attached = attachListingStock(productItems, rosterProducts, answered);
    expect(attached).toBeDefined();
    expect(attached?.every(({ stock }) => Schema.is(StorefrontSearchStockSchema)(stock))).toBe(true);
  });

  it('gives a roster entry with no Variants an UNKNOWN stock', () => {
    const emptyRoster = decodeRoster([{ productRef: productRefA, variants: [] }]);
    const attached = attachListingStock([decodeProduct(productA, 'A')], emptyRoster, []);
    expect(attached?.[0]?.stock).toStrictEqual({ state: 'UNKNOWN', variants: [] });
  });

  it('refuses a roster out of order or an answer missing a Variant', () => {
    const reversed = decodeRoster([
      {
        productRef: productRefB,
        variants: [{ unitRef, variantRef: variantRefB1 }],
      },
      {
        productRef: productRefA,
        variants: [
          { unitRef, variantRef: variantRefA1 },
          { unitRef, variantRef: variantRefA2 },
        ],
      },
    ]);
    expect(attachListingStock(productItems, reversed, answered)).toBeUndefined();
    expect(attachListingStock(productItems, rosterProducts, answered.slice(0, 2))).toBeUndefined();
  });

  it('keeps only IN_STOCK under inStock', () => {
    const stocks: readonly StorefrontSearchStock[] = [
      stockOf({
        state: 'IN_STOCK',
        variants: [{ available: { amount: '1', unitId }, state: 'IN_STOCK', variantId: a1 }],
      }),
      stockOf({
        state: 'OUT_OF_STOCK',
        variants: [{ available: { amount: '0', unitId }, state: 'OUT_OF_STOCK', variantId: a1 }],
      }),
      stockOf({ state: 'UNKNOWN', variants: [{ state: 'UNKNOWN', variantId: a1 }] }),
    ];
    expect(stocks.filter((stock) => matchesStockFilter(stock, { inStock: true }))).toStrictEqual([stocks[0]]);
  });

  it('passes minimum only for an IN_STOCK Variant with enough own amount', () => {
    const pass = stockOf({
      state: 'IN_STOCK',
      variants: [{ available: { amount: '5', unitId }, state: 'IN_STOCK', variantId: a1 }],
    });
    const low = stockOf({
      state: 'IN_STOCK',
      variants: [{ available: { amount: '3', unitId }, state: 'IN_STOCK', variantId: a1 }],
    });
    const out = stockOf({
      state: 'OUT_OF_STOCK',
      variants: [{ available: { amount: '9', unitId }, state: 'OUT_OF_STOCK', variantId: a1 }],
    });
    const unknown = stockOf({ state: 'UNKNOWN', variants: [{ state: 'UNKNOWN', variantId: a1 }] });
    expect(matchesStockFilter(pass, { minimum: '4' })).toBe(true);
    expect(matchesStockFilter(low, { minimum: '4' })).toBe(false);
    expect(matchesStockFilter(out, { minimum: '4' })).toBe(false);
    expect(matchesStockFilter(unknown, { minimum: '4' })).toBe(false);
  });

  it('compares minimum as a decimal, not as a string', () => {
    expect(matchesStockFilter(inStockVariant('10'), { minimum: '9' })).toBe(true);
    expect(matchesStockFilter(inStockVariant('2'), { minimum: '1.5' })).toBe(true);
    expect(matchesStockFilter(inStockVariant('1.25'), { minimum: '1.5' })).toBe(false);
  });

  it('requires both inStock and minimum together', () => {
    const both = { inStock: true, minimum: '1' } as const;
    const unknown = stockOf({ state: 'UNKNOWN', variants: [{ state: 'UNKNOWN', variantId: a1 }] });
    const out = stockOf({
      state: 'OUT_OF_STOCK',
      variants: [{ available: { amount: '5', unitId }, state: 'OUT_OF_STOCK', variantId: a1 }],
    });
    expect(matchesStockFilter(inStockVariant('2'), both)).toBe(true);
    expect(matchesStockFilter(out, both)).toBe(false);
    expect(matchesStockFilter(unknown, both)).toBe(false);
  });
});
