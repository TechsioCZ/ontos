import { expect, it } from 'effect-rstest';

import {
  CanonicalPublicUrlSchema,
  HostResolutionSchema,
  NormalizedPathSchema,
  StorefrontPublicOutcomeSchema,
} from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId,
};
const product = {
  kind: 'PRODUCT',
  productRef: {
    moduleId: 'commerce.catalog',
    resourceId: '0198c000-0000-7000-8000-000000000002',
    resourceType: 'commerce.catalog.product',
    tenantId,
  },
};
const decodes = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: Schema.Json): boolean =>
  Option.isSome(Schema.decodeUnknownOption(schema)(input));

const choice = { marketId: 'cz', sellingLegalEntityId: '0198c000-0000-7000-8000-000000000008' };

const selection = (choices: Schema.Json) => ({ choices, outcome: 'SELECTION_REQUIRED' });

it('requires at least one distinct Market choice', () => {
  expect(decodes(StorefrontPublicOutcomeSchema, selection([choice]))).toBe(true);
  expect(decodes(StorefrontPublicOutcomeSchema, selection([]))).toBe(false);
  expect(decodes(StorefrontPublicOutcomeSchema, selection([choice, { ...choice }]))).toBe(false);
  expect(decodes(StorefrontPublicOutcomeSchema, selection([choice, { ...choice, marketId: 'sk' }]))).toBe(true);
});

it('gives a canonical URL one spelling and no query or fragment', () => {
  for (const url of ['https://shop.example.test/cs', 'https://shop.example.test/', 'http://localhost/cs/a%2Fb']) {
    expect(decodes(CanonicalPublicUrlSchema, url), url).toBe(true);
  }
  for (const url of [
    'https://shop.example.test/cs?variant=1',
    'https://shop.example.test/cs?',
    'https://shop.example.test/cs#top',
    'https://shop.example.test/cs/',
    'https://shop.example.test/%c4%8d',
    'https://shop.example.test/a/../b',
  ]) {
    expect(decodes(CanonicalPublicUrlSchema, url), url).toBe(false);
  }
  const ok = {
    application,
    language: 'cs',
    outcome: 'OK',
    revision: 1,
    target: product,
  };
  expect(decodes(StorefrontPublicOutcomeSchema, { ...ok, canonical: 'https://shop.example.test/cs' })).toBe(true);
  expect(decodes(StorefrontPublicOutcomeSchema, { ...ok, canonical: 'https://shop.example.test/cs?x=1' })).toBe(false);
});

it('refuses a path whose escapes are not UTF-8', () => {
  for (const path of ['/%FF', '/%C3%28', '/%C0%AF', '/%ED%A0%80', '/%C4', '/a%E2%82']) {
    expect(decodes(NormalizedPathSchema, path), path).toBe(false);
  }
  for (const path of ['/%C4%8D', '/%E2%82%AC', '/%F0%9F%98%80', '/a%2Fb']) {
    expect(decodes(NormalizedPathSchema, path), path).toBe(true);
  }
});

it('separates a released binding from a suspended application', () => {
  expect(decodes(HostResolutionSchema, { outcome: 'NOT_CURRENT', reason: 'BINDING_RELEASED' })).toBe(true);
  expect(decodes(HostResolutionSchema, { outcome: 'NOT_CURRENT', reason: 'APPLICATION_SUSPENDED' })).toBe(true);
  expect(decodes(HostResolutionSchema, { outcome: 'NOT_CURRENT' })).toBe(false);
  for (const lifecycle of ['DRAFT', 'NOT_EFFECTIVE', 'RETIRED']) {
    expect(decodes(HostResolutionSchema, { lifecycle, outcome: 'NOT_CURRENT', reason: 'APPLICATION_NOT_ACTIVE' })).toBe(
      true,
    );
  }
  // The exact lifecycle is required with that reason; ACTIVE and SUSPENDED are not "not active".
  expect(decodes(HostResolutionSchema, { outcome: 'NOT_CURRENT', reason: 'APPLICATION_NOT_ACTIVE' })).toBe(false);
  for (const lifecycle of ['ACTIVE', 'SUSPENDED']) {
    expect(decodes(HostResolutionSchema, { lifecycle, outcome: 'NOT_CURRENT', reason: 'APPLICATION_NOT_ACTIVE' })).toBe(
      false,
    );
  }
});
