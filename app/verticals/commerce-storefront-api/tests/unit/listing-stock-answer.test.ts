import { AvailabilitySetItemSchema } from '@app/availability-contracts/current-availability-values';
import { StorefrontStockRosterSchema } from '@app/commerce-search-contracts/domain/storefront-search';
import {
  StorefrontProductSearchResponseSchema,
  StorefrontProductSearchResultsSchema,
  StorefrontSearchProductSchema,
  StorefrontSearchResponseSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchStockSchema,
} from '@app/commerce-storefront-api-contracts/search';
import type { StorefrontSearchStock, StorefrontSearchStockFilter } from '@app/commerce-storefront-api-contracts/search';
import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  attachListingStock,
  matchesStockFilter,
  stockQuestionTooLarge,
  stockedFullSearch,
  stockedListing,
} from '../../api/ingress/listing-stock-answer.ts';
import type { StockedCounting } from '../../api/ingress/listing-stock-answer.ts';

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

const [itemA, itemB] = productItems;
if (itemA === undefined || itemB === undefined) {
  throw new Error('Expected both products');
}
const stockedBase = Schema.decodeUnknownSync(StorefrontProductSearchResultsSchema)({
  facets: { items: [], state: 'ready' },
  items: [itemA, itemB],
  sort: 'RELEVANCE',
  state: 'results',
  total: 2,
});
const named = Schema.decodeUnknownSync(StorefrontStockRosterSchema)({ products: rosterProducts, state: 'named' });
const outRoster = Schema.decodeUnknownSync(StorefrontStockRosterSchema)({ state: 'too_many' });
const unavailableRoster = Schema.decodeUnknownSync(StorefrontStockRosterSchema)({ state: 'unavailable' });
const stockInput = (filter?: StorefrontSearchStockFilter) => ({
  answered: Option.some(answered),
  filter,
  roster: named,
});
const tooManyInput = (filter?: StorefrontSearchStockFilter) => ({
  answered: Option.some(answered),
  filter,
  roster: outRoster,
});
const outageInput = (filter?: StorefrontSearchStockFilter) => ({
  answered: Option.none(),
  filter,
  roster: named,
});
const unavailableInput = (filter?: StorefrontSearchStockFilter) => ({
  answered: Option.some(answered),
  filter,
  roster: unavailableRoster,
});
const variantId = (i: number) => `10000000-0000-4000-8001-${String(i).padStart(12, '0')}`;
const manyVariants = (productRef: typeof productRefA, offset: number) => ({
  productRef,
  variants: Array.from({ length: 16 }, (_, i) => ({
    unitRef,
    variantRef: catalogRef('variant', variantId(offset + i)),
  })),
});
const stockOfItems = (results: typeof stockedBase) => results.items.map((item) => item.stock);

/** The edge's facet counter, recorded: it is given every Product before the stock filter and how many passed it. */
const recordingCounter = () => {
  const asked: { readonly all: readonly string[]; readonly total: number }[] = [];
  const count: StockedCounting = (all, total) => {
    asked.push({ all: all.map(({ productId }) => productId), total });
    return { items: [], state: 'ready' };
  };
  return { asked, count };
};
const notCounted = recordingCounter();

describe('Stocked listing (#1687, #1767)', () => {
  it('passes the response schema with a stock facet on a complete answer', () => {
    const answer = stockedListing(stockedBase, stockInput(), notCounted.count);
    expect(answer.kind).toBe('answer');
    if (answer.kind !== 'answer') {
      return;
    }
    expect(stockOfItems(answer.results)).toStrictEqual([
      {
        state: 'IN_STOCK',
        variants: [
          { available: { amount: '2', unitId }, state: 'IN_STOCK', variantId: a1 },
          { state: 'UNKNOWN', variantId: a2 },
        ],
      },
      {
        state: 'OUT_OF_STOCK',
        variants: [{ available: { amount: '0', unitId }, state: 'OUT_OF_STOCK', variantId: b1 }],
      },
    ]);
    expect(answer.results.facets).toStrictEqual({
      items: [{ count: 1, key: { kind: 'stock' }, kind: 'in_stock' }],
      state: 'ready',
    });
    expect(Schema.is(StorefrontProductSearchResponseSchema)(answer.results)).toBe(true);
  });

  it('keeps item stock and no stock facet on an incomplete answer', () => {
    const incomplete = Schema.decodeUnknownSync(StorefrontProductSearchResultsSchema)({
      ...stockedBase,
      nextCursor: 'c',
      total: 5,
    });
    const answer = stockedListing(incomplete, stockInput(), notCounted.count);
    expect(answer.kind).toBe('answer');
    if (answer.kind !== 'answer') {
      return;
    }
    expect(stockOfItems(answer.results)).toStrictEqual([
      {
        state: 'IN_STOCK',
        variants: [
          { available: { amount: '2', unitId }, state: 'IN_STOCK', variantId: a1 },
          { state: 'UNKNOWN', variantId: a2 },
        ],
      },
      {
        state: 'OUT_OF_STOCK',
        variants: [{ available: { amount: '0', unitId }, state: 'OUT_OF_STOCK', variantId: b1 }],
      },
    ]);
    expect(answer.results.facets).toStrictEqual({ items: [], state: 'ready' });
  });

  it('filters by inStock, counts matches and counts the facets under the filter from every Product', () => {
    const counter = recordingCounter();
    const answer = stockedListing(stockedBase, stockInput({ inStock: true }), counter.count);
    expect(answer.kind).toBe('answer');
    if (answer.kind !== 'answer') {
      return;
    }
    expect(answer.results.items.map(({ productId }) => productId)).toStrictEqual([productA]);
    expect(answer.results.total).toBe(1);
    // A value's hypothetical answer may hold a Product the filtered page dropped: counting sees every one.
    expect(counter.asked).toStrictEqual([{ all: [productA, productB], total: 1 }]);
    // Every Product that passed is in stock.
    expect(answer.results.facets).toStrictEqual({
      items: [{ count: 1, key: { kind: 'stock' }, kind: 'in_stock' }],
      state: 'ready',
    });
    expect(Schema.is(StorefrontProductSearchResponseSchema)(answer.results)).toBe(true);
  });

  it('answers no matches under a minimum above every IN_STOCK Variant', () => {
    const answer = stockedListing(stockedBase, stockInput({ minimum: '3' }), notCounted.count);
    expect(answer.kind).toBe('answer');
    if (answer.kind !== 'answer') {
      return;
    }
    expect(answer.results.items).toStrictEqual([]);
    expect(answer.results.total).toBe(0);
  });

  it('refuses a too_many roster with and without a filter', () => {
    expect(stockedListing(stockedBase, tooManyInput(), notCounted.count)).toStrictEqual({
      code: 'REQUEST_TOO_LARGE',
      kind: 'refuse',
    });
    expect(stockedListing(stockedBase, tooManyInput({ inStock: true }), notCounted.count)).toStrictEqual({
      code: 'REQUEST_TOO_LARGE',
      kind: 'refuse',
    });
  });

  it('refuses a stock filter over an answer with a next cursor', () => {
    const incomplete = Schema.decodeUnknownSync(StorefrontProductSearchResultsSchema)({
      ...stockedBase,
      nextCursor: 'c',
      total: 5,
    });
    expect(stockedListing(incomplete, stockInput({ inStock: true }), notCounted.count)).toStrictEqual({
      code: 'REQUEST_TOO_LARGE',
      kind: 'refuse',
    });
  });

  it('states stock unavailable without a filter and refuses PRODUCT_DATA_UNAVAILABLE with one when Availability did not answer', () => {
    const answer = stockedListing(stockedBase, outageInput(), notCounted.count);
    expect(answer.kind).toBe('answer');
    if (answer.kind === 'answer') {
      expect(answer.results.stock).toStrictEqual({ state: 'unavailable' });
      expect(answer.results.items.every((item) => item.stock === undefined)).toBe(true);
      expect(Schema.is(StorefrontProductSearchResponseSchema)(answer.results)).toBe(true);
    }
    expect(stockedListing(stockedBase, outageInput({ inStock: true }), notCounted.count)).toStrictEqual({
      code: 'PRODUCT_DATA_UNAVAILABLE',
      kind: 'refuse',
    });
  });

  it('answers an unavailable roster as Availability did not answer', () => {
    const answer = stockedListing(stockedBase, unavailableInput(), notCounted.count);
    expect(answer.kind).toBe('answer');
    if (answer.kind === 'answer') {
      expect(answer.results.stock).toStrictEqual({ state: 'unavailable' });
      expect(answer.results.items.every((item) => item.stock === undefined)).toBe(true);
      expect(Schema.is(StorefrontProductSearchResponseSchema)(answer.results)).toBe(true);
    }
    expect(stockedListing(stockedBase, unavailableInput({ inStock: true }), notCounted.count)).toStrictEqual({
      code: 'PRODUCT_DATA_UNAVAILABLE',
      kind: 'refuse',
    });
  });

  it('allows a named roster on an incomplete page without a filter', () => {
    const incomplete = Schema.decodeUnknownSync(StorefrontProductSearchResultsSchema)({
      ...stockedBase,
      nextCursor: 'c',
      total: 5,
    });
    expect(stockQuestionTooLarge(incomplete, named, stockInput().filter)).toBe(false);
  });

  it('refuses a named roster of more Variants than one Availability set read holds', () => {
    const large = decodeRoster([manyVariants(productRefA, 0), manyVariants(productRefB, 16)]);
    const roster = Schema.decodeUnknownSync(StorefrontStockRosterSchema)({ products: large, state: 'named' });
    expect(stockQuestionTooLarge(stockedBase, roster, stockInput().filter)).toBe(true);
  });
});

const fullBase = Schema.decodeUnknownSync(StorefrontSearchResultsSchema)({
  categories: { state: 'disabled' },
  content: { state: 'disabled' },
  groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
  products: { items: [itemA, itemB], total: 2 },
  state: 'results',
});
const expectedStockA = {
  state: 'IN_STOCK',
  variants: [
    { available: { amount: '2', unitId }, state: 'IN_STOCK', variantId: a1 },
    { state: 'UNKNOWN', variantId: a2 },
  ],
};
const expectedStockB = {
  state: 'OUT_OF_STOCK',
  variants: [{ available: { amount: '0', unitId }, state: 'OUT_OF_STOCK', variantId: b1 }],
};

describe('Stocked Full Search (#1687, #1696)', () => {
  it('stocks only the Products group and leaves Categories and Content as Search answered them', () => {
    const answer = stockedFullSearch(fullBase, stockInput());
    expect(answer.kind).toBe('answer');
    if (answer.kind !== 'answer') {
      return;
    }
    expect(answer.results.products.items).toStrictEqual([
      { ...itemA, stock: expectedStockA },
      { ...itemB, stock: expectedStockB },
    ]);
    expect(answer.results.categories).toStrictEqual({ state: 'disabled' });
    expect(answer.results.content).toStrictEqual({ state: 'disabled' });
    expect(Schema.is(StorefrontSearchResponseSchema)(answer.results)).toBe(true);
  });

  it('filters the Products group by inStock and counts the matches', () => {
    const answer = stockedFullSearch(fullBase, stockInput({ inStock: true }));
    expect(answer.kind).toBe('answer');
    if (answer.kind !== 'answer') {
      return;
    }
    expect(answer.results.products).toStrictEqual({ items: [{ ...itemA, stock: expectedStockA }], total: 1 });
    expect(Schema.is(StorefrontSearchResponseSchema)(answer.results)).toBe(true);
  });

  it('refuses a stock filter over Products with a next cursor', () => {
    const incomplete = Schema.decodeUnknownSync(StorefrontSearchResultsSchema)({
      ...fullBase,
      products: { items: [itemA, itemB], nextCursor: 'c', total: 5 },
    });
    expect(stockedFullSearch(incomplete, stockInput({ inStock: true }))).toStrictEqual({
      code: 'REQUEST_TOO_LARGE',
      kind: 'refuse',
    });
  });

  it('states stock unavailable without a filter and refuses PRODUCT_DATA_UNAVAILABLE with one when Availability did not answer', () => {
    const answer = stockedFullSearch(fullBase, outageInput());
    expect(answer.kind).toBe('answer');
    if (answer.kind === 'answer') {
      expect(answer.results.stock).toStrictEqual({ state: 'unavailable' });
      expect(answer.results.products.items.every((item) => item.stock === undefined)).toBe(true);
      expect(Schema.is(StorefrontSearchResponseSchema)(answer.results)).toBe(true);
    }
    expect(stockedFullSearch(fullBase, outageInput({ inStock: true }))).toStrictEqual({
      code: 'PRODUCT_DATA_UNAVAILABLE',
      kind: 'refuse',
    });
  });
});
