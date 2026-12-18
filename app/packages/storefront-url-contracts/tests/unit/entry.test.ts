import { expect, it } from 'effect-rstest';

import {
  NormalizedHostSchema,
  NormalizedPathSchema,
  PublicUrlSchema,
  StorefrontApplicationIdentitySchema,
  StorefrontRouteTargetSchema,
  routeTargetEquivalence,
} from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const productId = '0198c000-0000-7000-8000-000000000002';
const identity = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId,
};

const decodes = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: S['Encoded']): boolean =>
  Option.isSome(Schema.decodeUnknownOption(schema)(input));

it('keeps the application key and the Registry UUID apart', () => {
  expect(decodes(StorefrontApplicationIdentitySchema, identity)).toBe(true);
  expect(
    decodes(StorefrontApplicationIdentitySchema, { ...identity, storefrontApplicationId: identity.storefrontAppId }),
  ).toBe(false);
  const withoutUuid = JSON.stringify({ storefrontAppId: identity.storefrontAppId, tenantId });
  expect(decodes(Schema.fromJsonString(StorefrontApplicationIdentitySchema), withoutUuid)).toBe(false);
});

it('accepts only hosts that are already normalized', () => {
  for (const host of ['shop.example.test', 'localhost', 'cz.localhost', 'xn--bcher-kva.example']) {
    expect(decodes(NormalizedHostSchema, host), host).toBe(true);
  }
  for (const host of [
    '',
    'Shop.example.test',
    'shop.example.test.',
    'shop.example.test:443',
    '*.example.test',
    '127.0.0.1',
    'shop_a.example.test',
    '-shop.example.test',
  ]) {
    expect(decodes(NormalizedHostSchema, host), host).toBe(false);
  }
});

it('accepts only paths that are already normalized', () => {
  for (const path of ['/', '/cs/produkt/zidle', '/cs/%C5%BEidle', '/cs/.well-known', '/a...b']) {
    expect(decodes(NormalizedPathSchema, path), path).toBe(true);
  }
  for (const path of [
    '',
    'cs',
    '/cs/',
    '//cs',
    '/cs//a',
    '/cs/./a',
    '/cs/..',
    '/cs?a=1',
    '/cs#a',
    '/a b',
    String.raw`/a\b`,
  ]) {
    expect(decodes(NormalizedPathSchema, path), path).toBe(false);
  }
});

it('accepts only canonical public URLs', () => {
  for (const url of ['https://shop.example.test/', 'http://cz.localhost:3000/cs?variant=1']) {
    expect(decodes(PublicUrlSchema, url), url).toBe(true);
  }
  for (const url of [
    'https://shop.example.test',
    'http://shop.example.test/',
    'https://user@shop.example.test/',
    'https://shop.example.test/#a',
    '/cs',
  ]) {
    expect(decodes(PublicUrlSchema, url), url).toBe(false);
  }
});

it('identifies a target by its owner reference alone', () => {
  const decodeTarget = Schema.decodeUnknownSync(StorefrontRouteTargetSchema);
  const product = {
    kind: 'PRODUCT',
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: productId,
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
  };
  expect(routeTargetEquivalence(decodeTarget(product), decodeTarget(structuredClone(product)))).toBe(true);
  expect(routeTargetEquivalence(decodeTarget(product), decodeTarget({ kind: 'HOMEPAGE' }))).toBe(false);
});
