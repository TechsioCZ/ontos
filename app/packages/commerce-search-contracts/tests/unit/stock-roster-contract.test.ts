import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { storefrontProductSearchOperation } from '../../src/apis/storefront-product-search.ts';
import { storefrontSearchOperation } from '../../src/apis/storefront-search.ts';
import {
  STOREFRONT_SEARCH_PARSE_OPTIONS,
  StorefrontFullSearchResponseSchema,
  StorefrontSearchProductPageSchema,
} from '../../src/domain/storefront-search.ts';

const languageTag = 'cs-CZ';
const query = 'vrták SDS-plus 8×160';
const request = { languageTag, query };
const retail = {
  discoveryProof: `ccc:discovery:v1:${'a'.repeat(16)}.${'b'.repeat(32)}`,
  marketId: 'ab333333-3333-4333-8333-333333333333',
};
const b2b = { ...retail, counterpartyId: 'ab444444-4444-4444-8444-444444444444' };
const tenantId = 'ab111111-1111-4111-8111-111111111111';
const ref = <const ResourceType extends string>(type: ResourceType, n: number) => ({
  moduleId: 'commerce.catalog',
  resourceId: `ab${n.toString(16).padStart(6, '0')}-0000-4000-8000-000000000000`,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const hit = (n: number) => ({
  identity: { kind: 'product', productRef: ref('product', n) },
  matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
  title: `Vrták ${n}`,
});
const variant = (n: number) => ref('variant', n);
const unit = (n: number) => ref('product-unit', n);

const strict = <Type, Encoded>(schema: Schema.Codec<Type, Encoded>) =>
  Schema.decodeUnknownOption(schema, STOREFRONT_SEARCH_PARSE_OPTIONS);

it('asks for current stock on the internal listing hop only for a Guest or unpriced Retail shopper', () => {
  const schema = storefrontProductSearchOperation.request;
  const stocked = { ...request, stock: 'current' };
  for (const input of [
    stocked,
    { ...stocked, retail },
    { filters: { categories: [ref('product-category', 9)] }, languageTag, stock: 'current' },
  ]) {
    expect(Schema.decodeUnknownOption(schema)(input)).toEqual(Option.some(input));
    expect(Schema.encodeUnknownOption(schema)(input)).toEqual(Option.some(input));
    expect(Schema.decodeUnknownOption(Schema.toType(schema))(input)).toEqual(Option.some(input));
  }
  expect(Schema.decodeUnknownOption(schema)({ ...stocked, retail: { ...retail, pricing: 'one_unit' } })).toEqual(
    Option.none(),
  );
  expect(Schema.decodeUnknownOption(schema)({ ...stocked, b2b })).toEqual(Option.none());
  expect(Schema.decodeUnknownOption(schema)({ ...request, stock: 'live' })).toEqual(Option.none());
});

it('asks for current stock in a Full Search for a Guest or unpriced Retail shopper, never a business buyer', () => {
  const schema = storefrontSearchOperation.request;
  const stocked = { ...request, stock: 'current' };
  for (const input of [stocked, { ...stocked, retail }]) {
    expect(Schema.decodeUnknownOption(schema)(input)).toEqual(Option.some(input));
  }
  expect(Schema.decodeUnknownOption(schema)({ ...stocked, b2b })).toEqual(Option.none());
});

it('names each listed Product once in hit order, with its own Variants and Units within one set read', () => {
  const page = strict(StorefrontSearchProductPageSchema);
  const hits = [hit(1), hit(2)];
  const named = {
    hits,
    stock: {
      products: [
        { productRef: ref('product', 1), variants: [{ unitRef: unit(1), variantRef: variant(1) }] },
        { productRef: ref('product', 2), variants: [{ unitRef: unit(2), variantRef: variant(2) }] },
      ],
      state: 'named',
    },
  };
  expect(Option.isSome(page(named))).toBe(true);
  // Another order than the hits, a missing entry or a foreign Tenant all fail.
  expect(
    Option.isNone(
      page({
        hits,
        stock: {
          products: [
            { productRef: ref('product', 2), variants: [{ unitRef: unit(2), variantRef: variant(2) }] },
            { productRef: ref('product', 1), variants: [{ unitRef: unit(1), variantRef: variant(1) }] },
          ],
          state: 'named',
        },
      }),
    ),
  ).toBe(true);
  expect(
    Option.isNone(
      page({
        hits,
        stock: {
          products: [{ productRef: ref('product', 1), variants: [] }],
          state: 'named',
        },
      }),
    ),
  ).toBe(true);
  // A Product names each Variant once, and every Variant and Unit belongs to that Product's Tenant.
  expect(
    Option.isNone(
      page({
        hits: [hits[0]],
        stock: {
          products: [
            {
              productRef: ref('product', 1),
              variants: [
                { unitRef: unit(1), variantRef: variant(1) },
                { unitRef: unit(2), variantRef: variant(1) },
              ],
            },
          ],
          state: 'named',
        },
      }),
    ),
  ).toBe(true);
  expect(
    Option.isNone(
      page({
        hits: [hits[0]],
        stock: {
          products: [
            {
              productRef: ref('product', 1),
              variants: [
                { unitRef: unit(1), variantRef: { ...variant(1), tenantId: 'ab999999-9999-4999-8999-999999999999' } },
              ],
            },
          ],
          state: 'named',
        },
      }),
    ),
  ).toBe(true);
});

it('refuses a named stock roster holding more Variants than one Availability set read accepts', () => {
  const page = strict(StorefrontSearchProductPageSchema);
  const variants = Array.from({ length: 30 }, (_, index) => ({
    unitRef: unit(index + 1),
    variantRef: variant(index + 1),
  }));
  const products = [{ productRef: ref('product', 1), variants }];
  expect(Option.isSome(page({ hits: [hit(1)], stock: { products, state: 'named' } }))).toBe(true);
  expect(
    Option.isNone(
      page({
        hits: [hit(1)],
        stock: {
          products: [{ ...products[0], variants: [...variants, { unitRef: unit(31), variantRef: variant(31) }] }],
          state: 'named',
        },
      }),
    ),
  ).toBe(true);
});

it('decodes roster control states and leaves a page without a stock answer unchanged', () => {
  const page = strict(StorefrontSearchProductPageSchema);
  for (const state of ['too_many', 'unavailable'] as const) {
    expect(Option.getOrUndefined(page({ hits: [hit(1)], stock: { state } }))).toEqual({
      hits: [hit(1)],
      stock: { state },
    });
  }
  const plain = { hits: [hit(1)] };
  expect(Option.getOrUndefined(page(plain))).toEqual(plain);
  expect(Option.isNone(page({ hits: [hit(1)], stock: { products: [], state: 'named' } }))).toBe(true);
});

it('applies the roster checks to the Full Search products too', () => {
  const full = strict(StorefrontFullSearchResponseSchema);
  const hits = [hit(1), hit(2)];
  const base = {
    categories: { state: 'disabled' },
    content: { hits: [], state: 'ready' },
    groupOrder: ['PRODUCTS', 'CATEGORIES', 'CONTENT'],
    state: 'results',
  };
  expect(Option.isSome(full({ ...base, products: { hits, state: 'ready' } }))).toBe(true);
  expect(
    Option.isNone(
      full({
        ...base,
        products: {
          hits,
          state: 'ready',
          stock: {
            products: [
              { productRef: ref('product', 2), variants: [] },
              { productRef: ref('product', 1), variants: [] },
            ],
            state: 'named',
          },
        },
      }),
    ),
  ).toBe(true);
});
