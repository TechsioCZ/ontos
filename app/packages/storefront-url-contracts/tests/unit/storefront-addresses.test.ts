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
const accepts = (ids: Readonly<Record<string, Schema.Json>>) =>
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

const use = { contentId: id, useKey: 'about-us' };
it('accepts only bounded, subjectless content batches without other link kinds', () => {
  for (const count of [0, 1, 100, 101]) {
    expect(accepts({ contentUses: Array.from({ length: count }, () => use) })).toBe(count === 1 || count === 100);
  }
  for (const extra of [{ categoryIds: [id] }, { productIds: [id] }, { subject: null }, { scope: 'TENANT' }]) {
    expect(accepts({ contentUses: [use], ...extra })).toBe(false);
  }
  for (const fields of [
    { contentId: 'invalid' },
    { useKey: '' },
    { scope: 'TENANT' },
    { subject: { productId: id } },
    { extra: true },
  ]) {
    expect(accepts({ contentUses: [{ ...use, ...fields }] })).toBe(false);
  }
});

it('keeps canonical content links separate from product and category identities', () => {
  const decode = Schema.decodeUnknownSync(StorefrontAddressesResponseSchema);
  const url = 'https://shop.example.test/about-us';
  const link = { ...use, url };
  const answer = { _tag: 'CONTENT_LINKS', application, language, links: [link], profileRevision: 2, revision: 1 };
  const decoded = decode(answer);
  expect(Predicate.isTagged(decoded, 'CONTENT_LINKS')).toBe(true);
  expect(decoded).toHaveProperty('links', [link]);
  for (const count of [0, 100, 101]) {
    const batch = { ...answer, links: Array.from({ length: count }, () => link) };
    expect(Option.isSome(Schema.decodeUnknownOption(StorefrontAddressesResponseSchema)(batch))).toBe(count <= 100);
  }
  expect(() => decode({ ...answer, variantParameter: 'variant' })).toThrow();
  for (const fields of [
    { productId: id },
    { categoryId: id },
    { subject: null },
    { scope: 'TENANT' },
    { url: `${url}/` },
    { url: `${url}?variant=other` },
  ]) {
    expect(() => decode({ ...answer, links: [{ ...link, ...fields }] })).toThrow();
  }
  for (const extra of [{ contentId: id }, { useKey: use.useKey }]) {
    expect(() => decode({ ...answer, _tag: 'LINKS', links: [{ productId: id, url, ...extra }] })).toThrow();
    expect(() => decode({ ...answer, _tag: 'CATEGORY_LINKS', links: [{ categoryId: id, url, ...extra }] })).toThrow();
  }
});

it('does not erase conflicting Content scope on either side of the wire', () => {
  const query = { _tag: 'LINKS', contentUses: [use], language };
  const row = { ...use, url: 'https://shop.example.test/about-us' };
  const answer = { _tag: 'CONTENT_LINKS', application, language, links: [row], profileRevision: 2, revision: 1 };
  const scope = { channel: 'B2C', kind: 'CHANNEL' };
  for (const invalid of [
    { application, query, scope },
    { application: { ...application, scope }, query },
    { application, query: { ...query, scope } },
    { application, query: { ...query, contentUses: [{ ...use, scope }] } },
  ]) {
    expect(() => Schema.decodeUnknownSync(StorefrontAddressesRequestSchema)(invalid)).toThrow();
    expect(() => Schema.encodeUnknownSync(StorefrontAddressesRequestSchema)(invalid)).toThrow();
  }
  for (const invalid of [
    { ...answer, scope },
    { ...answer, application: { ...application, scope } },
    { ...answer, links: [{ ...row, scope }] },
  ]) {
    expect(() => Schema.decodeUnknownSync(StorefrontAddressesResponseSchema)(invalid)).toThrow();
    expect(() => Schema.encodeUnknownSync(StorefrontAddressesResponseSchema)(invalid)).toThrow();
  }
});
