import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readStorefrontEndpoints } from '../../src/annotations.ts';
import {
  SearchChannelApi,
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchResultsSchema,
  StorefrontProductSearchRetailSchema,
  StorefrontSearchFacetSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
  StorefrontSearchRequestSchema,
  StorefrontSearchSuggestionsRequestSchema,
} from '../../src/search.ts';

const strict = { onExcessProperty: 'error' } as const;
const question = { locale: 'cs-CZ', query: 'Drill' };
const retail = { marketId: 'cz', retailProfileId: '80000000-0000-4000-8000-000000000001' };
const decodeListing = Schema.decodeUnknownOption(StorefrontProductSearchRequestSchema, strict);

describe('Storefront Product listing selection', () => {
  it('accepts a Guest question or a complete Retail selection, never a proof, claim or selection alone', () => {
    expect(Object.keys(StorefrontProductSearchRetailSchema.fields)).toStrictEqual([
      'marketId',
      'pricing',
      'retailProfileId',
    ]);
    for (const body of [
      question,
      { ...question, retail },
      { filters: { brandIds: [retail.retailProfileId] }, locale: 'cs', retail },
    ]) {
      expect(Option.getOrThrow(decodeListing(body))).toStrictEqual(body);
    }
    expect(Option.isNone(decodeListing({ locale: question.locale, retail }))).toBe(true);
    for (const selection of [
      null,
      {},
      { marketId: retail.marketId },
      { retailProfileId: retail.retailProfileId },
      { ...retail, marketId: 'cz ' },
      { ...retail, marketId: 'x'.repeat(301) },
      { ...retail, retailProfileId: 'unknown' },
      { ...retail, discoveryProof: 'caller' },
      { ...retail, subject: { kind: 'RETAIL' } },
      { ...retail, visibility: 'PUBLIC' },
    ]) {
      expect(Option.isNone(decodeListing({ ...question, retail: selection }))).toBe(true);
    }
  });

  it('allows one-unit pricing only on the first Retail page without restricting ordinary paging', () => {
    const priced = { ...question, retail: { ...retail, pricing: 'one_unit' } };
    const continuation = { ...question, cursor: 'next', retail };
    expect(Option.getOrThrow(decodeListing(priced))).toStrictEqual(priced);
    expect(Option.getOrThrow(decodeListing(continuation))).toStrictEqual(continuation);
    expect(Option.isNone(decodeListing({ ...priced, cursor: 'next' }))).toBe(true);
    expect(Option.isNone(decodeListing({ ...question, pricing: 'one_unit' }))).toBe(true);
    expect(Option.isNone(decodeListing({ ...question, retail: { ...retail, pricing: 'bulk' } }))).toBe(true);
  });

  it('lets only a priced signed-in listing ask for a price range or price order', () => {
    const priced = { ...question, retail: { ...retail, pricing: 'one_unit' } };
    for (const ask of [
      { sort: 'PRICE_ASC' },
      { sort: 'PRICE_DESC' },
      { filters: { price: { max: '500', min: '150' } } },
    ]) {
      expect(Option.isSome(decodeListing({ ...priced, ...ask })), JSON.stringify(ask)).toBe(true);
      expect(Option.isNone(decodeListing({ ...question, ...ask }))).toBe(true);
      expect(Option.isNone(decodeListing({ ...question, retail, ...ask }))).toBe(true);
    }
    expect(Option.isSome(decodeListing({ ...priced, filters: { price: { max: '0' } } }))).toBe(true);
    for (const price of [{}, { min: '-1' }, { max: '10', min: '10.5' }, { min: '1,5' }]) {
      expect(Option.isNone(decodeListing({ ...priced, filters: { price } })), JSON.stringify(price)).toBe(true);
    }
    // A price range narrows a query or another filter; alone it is no browse.
    expect(
      Option.isNone(decodeListing({ filters: { price: { min: '1' } }, locale: 'cs-CZ', retail: priced.retail })),
    ).toBe(true);
  });

  it('lets every question select a Retail profile or one company, never both, keeps prices to the listing, and declares the listing identities', () => {
    const b2b = { counterpartyId: '80000000-0000-4000-8000-0000000000b2', marketId: retail.marketId };
    for (const schema of [StorefrontSearchRequestSchema, StorefrontSearchSuggestionsRequestSchema]) {
      expect(Option.isSome(Schema.decodeUnknownOption(schema, strict)({ ...question, retail }))).toBe(true);
      expect(Option.isSome(Schema.decodeUnknownOption(schema, strict)({ ...question, b2b }))).toBe(true);
      expect(Option.isNone(Schema.decodeUnknownOption(schema, strict)({ ...question, b2b, retail }))).toBe(true);
      // Only the listing asks for the customer's prices; the storefront names a profile, never a proof.
      for (const selection of [
        { ...retail, pricing: 'one_unit' },
        { ...retail, discoveryProof: 'ccc:discovery:v1:0123456789abcdef.0123456789abcdef01234567' },
        { marketId: retail.marketId },
      ]) {
        expect(Option.isNone(Schema.decodeUnknownOption(schema, strict)({ ...question, retail: selection }))).toBe(
          true,
        );
      }
      // The storefront names a company, never a proof: only Customer Context issues one, under the buyer's session.
      for (const selection of [
        { ...b2b, discoveryProof: 'ccc:discovery:v1:0123456789abcdef.0123456789abcdef01234567' },
        { ...b2b, counterpartyId: b2b.counterpartyId.toUpperCase() },
        { marketId: b2b.marketId },
      ]) {
        expect(Option.isNone(Schema.decodeUnknownOption(schema, strict)({ ...question, b2b: selection }))).toBe(true);
      }
    }
    expect(Option.isNone(decodeListing({ ...question, b2b, retail }))).toBe(true);
    const { endpoints } = readStorefrontEndpoints(SearchChannelApi);
    expect(
      endpoints.filter(({ annotations }) => annotations.audience.actors.includes('retail')).map(({ name }) => name),
    ).toEqual(['full', 'list', 'preview', 'suggestions']);
    expect(endpoints.find(({ name }) => name === 'list')?.annotations).toMatchObject({
      audience: { actors: ['guest', 'retail', 'b2b'], channels: ['B2C', 'B2B'] },
      errorCodes: expect.arrayContaining([
        'CUSTOMER_SESSION_REQUIRED',
        'CUSTOMER_SESSION_INVALID',
        'PROFILE_ACCESS_DENIED',
        'CUSTOMER_DATA_UNAVAILABLE',
      ]),
      ownerOperations: [
        'commerce.storefront-registry.api.current-storefront-application',
        'commerce.customer-context.api.issue-storefront-discovery-proof',
        'commerce.search.api.storefront-product-search',
        'commerce.customer-context.api.storefront-purchasing-context',
        'commerce.customer-context.api.customer-purchasing-context',
        'commerce.pricing.api.current-pricing-alternatives',
        'commerce.availability.api.current-availability-set',
      ],
    });
  });

  it('keeps Product filters, facets and order to the listing, so Full Search and Suggestions refuse them', () => {
    const brandId = '80000000-0000-4000-8000-0000000000b1';
    const categoryId = '80000000-0000-4000-8000-0000000000c1';
    const productAsks = [
      { filters: { brandIds: [brandId] } },
      { filters: { categoryIds: [categoryId] } },
      { facets: true },
      { sort: 'TITLE_ASC' },
    ];
    expect(Object.keys(StorefrontSearchRequestSchema.fields)).toStrictEqual([
      'b2b',
      'cursor',
      'filters',
      'limit',
      'locale',
      'query',
      'retail',
      'stock',
    ]);
    expect(Object.keys(StorefrontSearchSuggestionsRequestSchema.fields)).toStrictEqual([
      'b2b',
      'locale',
      'query',
      'retail',
    ]);
    for (const ask of productAsks) {
      // The listing takes each of these Product asks with the same question.
      expect(Option.isSome(decodeListing({ ...question, ...ask })), JSON.stringify(ask)).toBe(true);
      for (const schema of [StorefrontSearchRequestSchema, StorefrontSearchSuggestionsRequestSchema]) {
        // A Product filter never narrows Categories or Content: the question is refused, not answered unfiltered.
        expect(
          Option.isNone(Schema.decodeUnknownOption(schema, strict)({ ...question, ...ask })),
          JSON.stringify(ask),
        ).toBe(true);
      }
    }
  });
});

const listing = <Item>(item: Item) => ({ items: [item], sort: 'RELEVANCE', state: 'results', total: 1 });
const answer = <Item>(item: Item, ...groups: readonly unknown[]) => ({
  ...listing(item),
  facets: { items: groups, state: 'ready' },
});

describe('Product listing display prices', () => {
  // ADR-0041: every hit states its verified link or why there is none.
  const product = {
    link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
    matches: [],
    name: 'Drill',
    productId: '80000000-0000-4000-8000-000000000002',
  };
  const price = {
    amount: '200',
    authority: 'DISPLAY_ONLY',
    currencyCode: 'CZK',
    evaluatedAt: '2026-12-01T08:00:00.000Z',
    outcome: 'PRICED',
    quantity: '1',
    taxBasis: 'PRE_TAX',
    unitId: '80000000-0000-4000-8000-000000000003',
    variantId: '80000000-0000-4000-8000-000000000004',
  };
  const decode = Schema.decodeUnknownOption(StorefrontProductSearchResultsSchema, strict);

  it('accepts omitted, empty or up to 30 prices, with or without a package', () => {
    const prices = Array.from({ length: 30 }, (_, index) => ({
      ...price,
      packageId: `80000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    }));
    for (const item of [product, { ...product, prices: [] }, { ...product, prices: [price] }, { ...product, prices }]) {
      expect(Option.getOrThrow(decode(listing(item)))).toStrictEqual(listing(item));
    }
    expect(Option.isNone(decode(listing({ ...product, prices: [...prices, price] })))).toBe(true);
  });

  it('requires a complete page with prices on every item even when a price list is empty', () => {
    const other = { ...product, productId: '80000000-0000-4000-8000-000000000005' };
    const empty = { ...product, prices: [] };
    const priced = { ...other, prices: [price] };
    const page = { ...listing(empty), items: [empty, priced], total: 2 };
    const ordinary = { items: [product], nextCursor: 'next', sort: 'RELEVANCE', state: 'results' };
    for (const valid of [ordinary, page]) {
      expect(Option.getOrThrow(decode(valid))).toStrictEqual(valid);
    }
    for (const invalid of [
      { items: [empty], sort: page.sort, state: page.state },
      { ...page, total: 3 },
      { ...page, nextCursor: 'next' },
      { ...page, items: [product, priced] },
      { ...page, items: [empty, other] },
      { ...page, items: [empty, { ...priced, productId: empty.productId }] },
      listing({ ...product, prices: [price, { ...price, amount: '201' }] }),
    ]) {
      expect(Option.isNone(decode(invalid))).toBe(true);
    }
  });

  it('states prices unavailable only on Products without any price, never beside one', () => {
    const unavailable = { pricing: { state: 'unavailable' } };
    const unpriced = { ...listing(product), ...unavailable };
    expect(Option.getOrThrow(decode(unpriced))).toStrictEqual(unpriced);
    for (const invalid of [
      { ...listing({ ...product, prices: [] }), ...unavailable },
      { ...listing({ ...product, prices: [price] }), ...unavailable },
      { ...listing(product), pricing: { state: 'ready' } },
      { ...listing(product), pricing: {} },
      // Only the complete, nonempty page a priced question answers can state it: never a page of another question.
      { ...listing(product), ...unavailable, nextCursor: 'more' },
      { ...listing(product), ...unavailable, total: 2 },
      { items: [], sort: 'RELEVANCE', state: 'results', total: 0, ...unavailable },
    ]) {
      expect(Option.isNone(decode(invalid))).toBe(true);
    }
  });

  it('counts the 30-price limit across products', () => {
    const prices = Array.from({ length: 31 }, (_, index) => ({
      ...price,
      variantId: `80000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
    }));
    const first = { ...product, prices: prices.slice(0, 15) };
    const page = (end: number) => ({
      ...listing(first),
      items: [first, { ...product, prices: prices.slice(15, end), productId: '80000000-0000-4000-8000-000000000005' }],
      total: 2,
    });
    expect(Option.getOrThrow(decode(page(30)))).toStrictEqual(page(30));
    expect(Option.isNone(decode(page(31)))).toBe(true);
  });

  it('requires exactly the matching price, or none Pricing proved, for a priced exact variant or package', () => {
    const variant = { kind: 'variant', variantId: price.variantId };
    const packaged = { ...price, packageId: '80000000-0000-4000-8000-000000000006' };
    const target = { ...variant, kind: 'package', packageId: packaged.packageId };
    const otherId = '80000000-0000-4000-8000-000000000007';
    for (const item of [
      { ...product, exactTarget: variant },
      { ...product, exactTarget: variant, prices: [price] },
      { ...product, exactTarget: target, prices: [packaged] },
      // Pricing proved the exact choice has no applicable price for this customer: no price, never zero.
      { ...product, exactTarget: variant, prices: [] },
      { ...product, exactTarget: target, prices: [] },
    ]) {
      expect(Option.getOrThrow(decode(listing(item)))).toStrictEqual(listing(item));
    }
    for (const selection of [
      { exactTarget: variant, prices: [packaged] },
      { exactTarget: variant, prices: [{ ...price, variantId: otherId }] },
      { exactTarget: target, prices: [price] },
      { exactTarget: target, prices: [{ ...packaged, variantId: otherId }] },
      { exactTarget: target, prices: [{ ...packaged, packageId: otherId }] },
      { exactTarget: target, prices: [packaged, packaged] },
    ]) {
      expect(Option.isNone(decode(listing({ ...product, ...selection })))).toBe(true);
    }
  });

  it('rejects invalid price claims and selectors on listing items', () => {
    for (const change of [
      { authority: 'BINDING' },
      { outcome: 'UNPRICED' },
      { taxBasis: 'POST_TAX' },
      { quantity: '2' },
      { quantity: 1 },
      { unitId: 'unknown' },
      { variantId: 'unknown' },
      { packageId: 'unknown' },
    ]) {
      expect(Option.isNone(decode(listing({ ...product, prices: [{ ...price, ...change }] })))).toBe(true);
    }
  });

  it('states one Price facet range only on a complete priced answer, never inverted or signed', () => {
    const range = {
      currencyCode: 'CZK',
      key: { kind: 'price' },
      kind: 'range',
      max: '900',
      min: '100',
      unitId: price.unitId,
    };
    const priced = { ...product, prices: [price] };
    for (const accepted of [answer(priced, range), answer(priced, { ...range, max: '100.0' })]) {
      expect(Option.isSome(decode(accepted))).toBe(true);
    }
    for (const refused of [
      answer(product, range),
      answer(priced, range, range),
      answer(priced, { ...range, max: '99.9' }),
      answer(priced, { ...range, min: '-1' }),
      answer(priced, { ...range, currencyCode: 'czk' }),
      answer(priced, { ...range, key: { kind: 'brand' } }),
    ]) {
      expect(Option.isNone(decode(refused))).toBe(true);
    }
  });

  it('keeps Full Search and Suggestions products unpriced', () => {
    const full = Schema.decodeUnknownOption(StorefrontSearchResultsSchema, strict);
    const suggest = Schema.decodeUnknownOption(StorefrontSearchSuggestionsSchema, strict);
    for (const item of [product, { ...product, prices: [price] }]) {
      const items = [item];
      const disabled = { state: 'disabled' };
      expect(
        Option.isSome(
          full({
            categories: disabled,
            content: disabled,
            groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
            products: { items },
            state: 'results',
          }),
        ),
      ).toBe(!('prices' in item));
      expect(Option.isSome(suggest({ groups: [{ group: 'PRODUCTS', items }], state: 'suggestions' }))).toBe(
        !('prices' in item),
      );
    }
  });
});

describe('stock in Product search (#1687, #1767)', () => {
  const header = { locale: 'cs-CZ', query: 'drill' };
  const marketId = 'market-cz';
  const variantId = '80000000-0000-4000-8000-000000000004';
  const unitId = '80000000-0000-4000-8000-000000000003';
  const b2b = { counterpartyId: '80000000-0000-4000-8000-0000000000b2', marketId };
  const selectedRetail = { marketId, retailProfileId: retail.retailProfileId };
  const priced = { ...selectedRetail, pricing: 'one_unit' };
  const product = {
    link: { reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' },
    matches: [],
    name: 'Drill',
    productId: '80000000-0000-4000-8000-000000000002',
  };
  const decodeStockListing = Schema.decodeUnknownOption(StorefrontProductSearchRequestSchema, strict);
  const decodeFullQuestion = Schema.decodeUnknownOption(StorefrontSearchRequestSchema, strict);
  const decodeResults = Schema.decodeUnknownOption(StorefrontProductSearchResultsSchema, strict);
  const decodeFullResults = Schema.decodeUnknownOption(StorefrontSearchResultsSchema, strict);
  const decodeFacet = Schema.decodeUnknownOption(StorefrontSearchFacetSchema, strict);

  it('declares Customer Context and the Availability set read with their refusals on both stocked routes', () => {
    const { endpoints } = readStorefrontEndpoints(SearchChannelApi);
    for (const name of ['full', 'list']) {
      const annotations = endpoints.find((endpoint) => endpoint.name === name)?.annotations;
      expect(annotations?.ownerOperations).toEqual(
        expect.arrayContaining([
          'commerce.customer-context.api.storefront-purchasing-context',
          'commerce.availability.api.current-availability-set',
        ]),
      );
      expect(annotations?.errorCodes).toEqual(
        expect.arrayContaining([
          'PRODUCT_DATA_UNAVAILABLE',
          'REQUEST_TOO_LARGE',
          'STOREFRONT_CONFIGURATION_UNAVAILABLE',
        ]),
      );
    }
    expect(endpoints.find((endpoint) => endpoint.name === 'suggestions')?.annotations.ownerOperations).not.toContain(
      'commerce.availability.api.current-availability-set',
    );
  });

  it('asks a B2C listing or Full Search for stock in one Market, alone or in the selected Retail Market', () => {
    for (const body of [
      { ...header, stock: { marketId } },
      { ...header, retail: selectedRetail, stock: { marketId } },
    ]) {
      expect(Option.isSome(decodeStockListing(body)), JSON.stringify(body)).toBe(true);
    }
    for (const body of [
      { ...header, stock: { marketId } },
      { ...header, retail: selectedRetail, stock: { marketId } },
    ]) {
      expect(Option.isSome(decodeFullQuestion(body)), JSON.stringify(body)).toBe(true);
    }
  });

  it('answers stock beside Retail pricing, filtered by stock and price together (#1767 §G)', () => {
    const asked = { ...header, filters: { price: { max: '200' }, stock: { inStock: true } }, retail: priced };
    expect(Option.isSome(decodeStockListing({ ...asked, stock: { marketId } }))).toBe(true);
  });

  it('refuses stock on every combination it does not serve', () => {
    for (const invalid of [
      { ...header, filters: { stock: { inStock: true } } },
      { ...header, cursor: 'next', filters: { stock: { inStock: true } }, stock: { marketId } },
      { ...header, b2b, stock: { marketId } },
      { ...header, retail: { ...retail, marketId: 'market-de' }, stock: { marketId } },
    ]) {
      expect(Option.isNone(decodeStockListing(invalid)), JSON.stringify(invalid)).toBe(true);
    }
    for (const invalid of [
      { ...header, b2b, stock: { marketId } },
      { ...header, retail: { ...retail, marketId: 'market-de' }, stock: { marketId } },
      { ...header, retail: priced, stock: { marketId } },
      { ...header, filters: { stock: { inStock: true } } },
      { ...header, cursor: 'next', filters: { stock: { inStock: true } }, stock: { marketId } },
    ]) {
      expect(Option.isNone(decodeFullQuestion(invalid)), JSON.stringify(invalid)).toBe(true);
    }
  });

  it('accepts only a stated stock filter with a canonical positive minimum', () => {
    for (const stock of [{ inStock: true }, { minimum: '0.5' }, { inStock: true, minimum: '10' }]) {
      expect(
        Option.isSome(decodeStockListing({ ...header, filters: { stock }, stock: { marketId } })),
        JSON.stringify(stock),
      ).toBe(true);
    }
    for (const stock of [
      {},
      { minimum: '0' },
      { minimum: '0.0' },
      { minimum: '-1' },
      { minimum: '1.50' },
      { inStock: false },
    ]) {
      expect(
        Option.isNone(decodeStockListing({ ...header, filters: { stock }, stock: { marketId } })),
        JSON.stringify(stock),
      ).toBe(true);
    }
  });

  it('states an item stock only from its Variants and an amount only when proven', () => {
    const zero = { amount: '0', unitId };
    const variants = [
      { available: zero, state: 'OUT_OF_STOCK', variantId },
      { available: { amount: '4.5', unitId }, state: 'IN_STOCK', variantId: '80000000-0000-4000-8000-000000000005' },
    ];
    for (const stock of [
      { state: 'IN_STOCK', variants },
      { state: 'OUT_OF_STOCK', variants: [{ available: zero, state: 'OUT_OF_STOCK', variantId }] },
      { state: 'UNKNOWN', variants: [] },
      { state: 'UNKNOWN', variants: [{ state: 'UNKNOWN', variantId }] },
    ]) {
      expect(Option.isSome(decodeResults(listing({ ...product, stock }))), JSON.stringify(stock)).toBe(true);
    }
    for (const stock of [
      { state: 'IN_STOCK', variants: [{ available: zero, state: 'OUT_OF_STOCK', variantId }] },
      { state: 'UNKNOWN', variants: [{ available: { amount: '1', unitId }, state: 'UNKNOWN', variantId }] },
      { state: 'OUT_OF_STOCK', variants: [{ available: { amount: '1', unitId }, state: 'IN_STOCK', variantId }] },
      { state: 'IN_STOCK', variants: [{ state: 'OUT_OF_STOCK', variantId }] },
      { state: 'OUT_OF_STOCK', variants: [{ state: 'UNKNOWN', variantId }] },
      {
        state: 'IN_STOCK',
        variants: Array.from({ length: 31 }, () => ({
          available: { amount: '1', unitId },
          state: 'IN_STOCK',
          variantId,
        })),
      },
    ]) {
      expect(Option.isNone(decodeResults(listing({ ...product, stock }))), JSON.stringify(stock)).toBe(true);
    }
  });

  it('accepts the in_stock count facet and states stock unavailable only without item stock', () => {
    const facet = { count: 1, key: { kind: 'stock' }, kind: 'in_stock' };
    expect(Option.getOrThrow(decodeFacet(facet))).toStrictEqual(facet);
    expect(Option.isNone(decodeFacet({ ...facet, state: 'unavailable' }))).toBe(true);
    const unavailable = { state: 'unavailable' };
    const empty = { ...listing(product), stock: unavailable };
    expect(Option.getOrThrow(decodeResults(empty))).toStrictEqual(empty);
    expect(Option.getOrThrow(decodeResults(listing(product)))).toStrictEqual(listing(product));
    for (const invalid of [
      { ...listing({ ...product, stock: { state: 'UNKNOWN', variants: [] } }), stock: unavailable },
      { ...listing(product), stock: { state: 'ready' } },
      { ...listing(product), stock: {} },
    ]) {
      expect(Option.isNone(decodeResults(invalid))).toBe(true);
    }
    const disabled = { state: 'disabled' };
    const bareFull = {
      categories: disabled,
      content: disabled,
      groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
      products: { items: [product] },
      state: 'results',
    };
    const fullEmpty = { ...bareFull, stock: unavailable };
    expect(Option.getOrThrow(decodeFullResults(fullEmpty))).toStrictEqual(fullEmpty);
    const stocked = {
      ...bareFull,
      products: {
        items: [
          {
            ...product,
            stock: {
              state: 'IN_STOCK',
              variants: [{ available: { amount: '1', unitId }, state: 'IN_STOCK', variantId }],
            },
          },
        ],
      },
    };
    expect(Option.isSome(decodeFullResults(stocked))).toBe(true);
    expect(Option.isNone(decodeFullResults({ ...stocked, stock: unavailable }))).toBe(true);
  });
});
