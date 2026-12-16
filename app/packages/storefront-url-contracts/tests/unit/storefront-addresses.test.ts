import { expect, it } from 'effect-rstest';
import {
  StorefrontAddressesRequestSchema,
  StorefrontAddressesResponseSchema,
} from '@app/storefront-url-contracts/storefront-addresses';
import { Option, Predicate, Schema } from 'effect';

const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId: '0198c000-0000-7000-8000-000000000001',
};
const id = '0198c000-0000-7000-8000-000000000002';
const language = 'en';
const accepts = (ids: Readonly<Record<string, readonly string[]>>) =>
  Option.isSome(
    Schema.decodeUnknownOption(StorefrontAddressesRequestSchema)({
      application,
      query: { _tag: 'LINKS', language, ...ids },
    }),
  );

it('requires exactly one bounded LINKS batch, even when unknown keys are stripped', () => {
  expect(accepts({})).toBe(false);
  expect(accepts({ categoryIds: [id], productIds: [id] })).toBe(false);
  for (const key of ['categoryIds', 'productIds']) {
    for (const count of [0, 1, 100, 101]) {
      expect(accepts({ [key]: Array.from({ length: count }, () => id) })).toBe(count === 1 || count === 100);
    }
    expect(accepts({ [key]: ['invalid'] })).toBe(false);
  }
});

it('keeps category and product link answers distinct and variant parameters product-only', () => {
  const decode = Schema.decodeUnknownSync(StorefrontAddressesResponseSchema);
  const shared = { application, language, profileRevision: 2, revision: 1 };
  const url = 'https://shop.example.test/';
  const category = { ...shared, _tag: 'CATEGORY_LINKS', links: [{ categoryId: id, url }] };
  const product = { ...shared, _tag: 'LINKS', links: [{ productId: id, url }], variantParameter: 'variant' };
  const decoded = decode({ ...category, variantParameter: 'variant' });
  expect(Predicate.isTagged(decoded, 'CATEGORY_LINKS')).toBe(true);
  expect(decoded).not.toHaveProperty('variantParameter');
  expect(decode(product)).toHaveProperty('variantParameter', 'variant');
  for (const answer of [product, category]) {
    expect(() => decode({ ...answer, links: [{ categoryId: id, productId: id, url }] })).toThrow();
    for (const path of ['cs//category', 'category/', 'product?variant=other']) {
      expect(() => decode({ ...answer, links: [{ ...answer.links[0], url: `${url}${path}` }] })).toThrow();
    }
  }
  expect(() => decode({ ...category, links: product.links })).toThrow();
  expect(() => decode({ ...product, links: category.links })).toThrow();
});
