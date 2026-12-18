import { expect, it } from 'effect-rstest';

import {
  CanonicalAddressSchema,
  HostResolutionSchema,
  isRedirectToApprovedOrigin,
  NormalizedHostSchema,
  NormalizedPathSchema,
  PublicUrlSchema,
  StorefrontPublicOutcomeSchema,
  StorefrontRouteTargetSchema,
} from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const otherTenantId = '0198c000-0000-7000-8000-000000000009';
const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId,
};

const productRef = (tenant: string, resourceId = '0198c000-0000-7000-8000-000000000002') => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId: tenant,
});
const variantRef = (tenant: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: '0198c000-0000-7000-8000-000000000005',
  resourceType: 'commerce.catalog.variant',
  tenantId: tenant,
});
const product = { kind: 'PRODUCT', productRef: productRef(tenantId) };
const foreignProduct = { kind: 'PRODUCT', productRef: productRef(otherTenantId) };
const content = (scope: Schema.Json, subjectTenant = tenantId, contentTenant = tenantId) => ({
  contentRef: {
    moduleId: 'commerce.content',
    resourceId: '0198c000-0000-7000-8000-000000000007',
    resourceType: 'commerce.content.content',
    tenantId: contentTenant,
  },
  kind: 'CONTENT',
  pageUse: { subject: productRef(subjectTenant), useKey: 'about' },
  scope,
});
const storefrontScope = (storefrontAppId: string) => ({ channel: 'B2C', kind: 'STOREFRONT', storefrontAppId });

const base = {
  application,
  createdRevision: 1,
  host: 'shop.example.test',
  language: 'cs',
  path: '/cs/produkt/zidle',
  profileVersion: 1,
  target: product,
};
const canonical = { ...base, createdRevision: 2, path: '/cs/produkt/nova-zidle', state: 'CANONICAL' };
const decodes = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, input: Schema.Json): boolean =>
  Option.isSome(Schema.decodeUnknownOption(schema)(input));

it('admits a bound host only with a current binding', () => {
  const binding = { application, bindingRevision: 1, host: 'shop.example.test', state: 'CURRENT' };
  expect(decodes(HostResolutionSchema, { binding, outcome: 'BOUND' })).toBe(true);
  expect(decodes(HostResolutionSchema, { binding: { ...binding, state: 'RELEASED' }, outcome: 'BOUND' })).toBe(false);
});

it('refuses an address whose target belongs to another Tenant or Storefront', () => {
  for (const target of [
    foreignProduct,
    content({ kind: 'TENANT' }, otherTenantId),
    content({ kind: 'TENANT' }, tenantId, otherTenantId),
    content(storefrontScope('another-shop')),
  ]) {
    expect(decodes(CanonicalAddressSchema, { ...canonical, target })).toBe(false);
  }
  expect(decodes(CanonicalAddressSchema, { ...canonical, target: content(storefrontScope('reference-shop')) })).toBe(
    true,
  );
});

const ok = {
  application,
  canonical: 'https://shop.example.test/cs',
  language: 'cs',
  outcome: 'OK',
  revision: 1,
  selection: { kind: 'EXACT_VARIANT', variantRef: variantRef(tenantId) },
  target: product,
};

it('refuses a successful outcome for a foreign target or Variant', () => {
  expect(decodes(StorefrontPublicOutcomeSchema, ok)).toBe(true);
  expect(decodes(StorefrontPublicOutcomeSchema, { ...ok, target: foreignProduct })).toBe(false);
  expect(
    decodes(StorefrontPublicOutcomeSchema, {
      ...ok,
      selection: { kind: 'EXACT_VARIANT', variantRef: variantRef(otherTenantId) },
    }),
  ).toBe(false);
  expect(decodes(StorefrontPublicOutcomeSchema, { ...ok, target: { kind: 'HOMEPAGE' } })).toBe(false);
});

it('states the permitted Market choices when a selection is required', () => {
  const choice = { marketId: 'cz', sellingLegalEntityId: '0198c000-0000-7000-8000-000000000008' };
  expect(decodes(StorefrontPublicOutcomeSchema, { choices: [choice], outcome: 'SELECTION_REQUIRED' })).toBe(true);
  expect(decodes(StorefrontPublicOutcomeSchema, { outcome: 'SELECTION_REQUIRED' })).toBe(false);
});

it('refuses hosts that a URL parser reads as something else', () => {
  for (const host of ['0x7f000001', '192.168.0.0x1', 'xn--a', 'shop.xn--zz.test', '0x7f.1']) {
    expect(decodes(NormalizedHostSchema, host), host).toBe(false);
  }
  for (const host of ['xn--bcher-kva.example', 'shop.xn--p1ai', '123abc.test']) {
    expect(decodes(NormalizedHostSchema, host), host).toBe(true);
  }
});

it('gives one path one spelling', () => {
  for (const path of ['/a/%2e%2e/b', '/a/%2E/b', '/č', '/%c4%8d', '/%41', '/a%', '/a%2', '/a"b', '/a{b}']) {
    expect(decodes(NormalizedPathSchema, path), path).toBe(false);
  }
  for (const path of ['/%C4%8D', '/a%2Fb', '/a%20b', "/a'b", '/a-b_c~d.e']) {
    expect(decodes(NormalizedPathSchema, path), path).toBe(true);
  }
});

it('refuses an empty fragment or query', () => {
  for (const url of ['https://shop.example.test/cs#', 'https://shop.example.test/cs?']) {
    expect(decodes(PublicUrlSchema, url), url).toBe(false);
  }
});

it('limits a redirect to the origins the application approved', () => {
  const origins = ['https://shop.example.test', 'http://shop.localhost:3000'];
  for (const location of ['https://shop.example.test/cs', 'https://shop.example.test/cs?variant=1']) {
    expect(isRedirectToApprovedOrigin(PublicUrlSchema.make(location), origins), location).toBe(true);
  }
  for (const location of [
    'https://evil.example/',
    'https://shop.example.test:8443/cs',
    'https://shop.example.test.evil.example/cs',
    'http://other.localhost:3000/cs',
  ]) {
    expect(isRedirectToApprovedOrigin(PublicUrlSchema.make(location), origins), location).toBe(false);
  }
  expect(isRedirectToApprovedOrigin(PublicUrlSchema.make('http://shop.localhost:3000/cs'), origins)).toBe(true);
});

// A2 D1: one spelling of a Product identity, so a key, a claim and a resolver never disagree on what it names
it('refuses a Product target whose identity is not the one lower-case spelling', () => {
  const decodesTarget = Schema.decodeUnknownOption(StorefrontRouteTargetSchema);
  expect(Option.isSome(decodesTarget(product))).toBe(true);
  const upper = productRef(tenantId, '0198C000-0000-7000-8000-000000000002');
  expect(Option.isNone(decodesTarget({ kind: 'PRODUCT', productRef: upper }))).toBe(true);
  expect(Option.isNone(decodesTarget({ kind: 'PRODUCT', productRef: productRef(tenantId.toUpperCase()) }))).toBe(true);
});
