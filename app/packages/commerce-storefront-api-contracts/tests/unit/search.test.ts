import { Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readStorefrontEndpoints } from '../../src/annotations.ts';
import {
  SearchChannelApi,
  StorefrontProductSearchRequestSchema,
  StorefrontProductSearchResultsSchema,
  StorefrontProductSearchRetailSchema,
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
    ).toEqual(['full', 'list', 'suggestions']);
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
      'limit',
      'locale',
      'query',
      'retail',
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
