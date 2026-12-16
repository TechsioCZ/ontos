import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { CommerceSearchCategoryHitSchema, CommerceSearchContentHitSchema } from '../../src/domain/identity.ts';
import { DiscoveryProductHitSchema } from '../../src/domain/discovery-result.ts';
import { StorefrontSearchLinkSchema } from '../../src/domain/storefront-link.ts';
import { STOREFRONT_SEARCH_PARSE_OPTIONS } from '../../src/domain/storefront-search.ts';

const strict = <Type, Encoded>(schema: Schema.Codec<Type, Encoded>) =>
  Schema.decodeUnknownOption(schema, STOREFRONT_SEARCH_PARSE_OPTIONS);

const catalogRef = <const ResourceType extends string>(resourceType: ResourceType) => ({
  moduleId: 'commerce.catalog',
  resourceId: 'ab222222-2222-4222-8222-222222222222',
  resourceType,
  tenantId: 'ab111111-1111-4111-8111-111111111111',
});

it('states a link as an https address or as a typed absence, and nothing in between', () => {
  const decode = strict(StorefrontSearchLinkSchema);
  expect(Option.isSome(decode({ state: 'available', url: 'https://shop.example.cz/vrtak' }))).toBe(true);
  expect(
    Option.isSome(decode({ navigationHint: 'not_applied', state: 'available', url: 'https://shop.example.cz/vrtak' })),
  ).toBe(true);
  expect(Option.isSome(decode({ reason: 'NO_ROUTE', state: 'unavailable' }))).toBe(true);
  expect(Option.isSome(decode({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' }))).toBe(true);
  // an absence never carries an address, and an address is never relative, plain http or credentialed
  expect(Option.isNone(decode({ reason: 'NO_ROUTE', state: 'unavailable', url: 'https://shop.example.cz/x' }))).toBe(
    true,
  );
  expect(Option.isNone(decode({ state: 'available', url: '/vrtak' }))).toBe(true);
  const plain = Object.assign(new URL('https://shop.example.cz/vrtak'), { protocol: 'http:' }).href;
  expect(Option.isNone(decode({ state: 'available', url: plain }))).toBe(true);
  expect(Option.isNone(decode({ state: 'available', url: 'https://user:pw@shop.example.cz/vrtak' }))).toBe(true);
  expect(Option.isNone(decode({ reason: 'GONE', state: 'unavailable' }))).toBe(true);
  expect(Option.isNone(decode({ navigationHint: 'exact', state: 'available', url: 'https://shop.example.cz/v' }))).toBe(
    true,
  );
});

it('takes the plain http address of a developer machine exactly as the application contract does (any *.localhost)', () => {
  const decode = strict(StorefrontSearchLinkSchema);
  for (const url of ['http://localhost:3000/cs/x', 'http://shop.localhost:3000/cs/x']) {
    expect(Option.isSome(decode({ state: 'available', url }))).toBe(true);
  }
  // a host that merely ends like a loopback name, or a public one, is never plain http
  for (const host of ['notlocalhost', 'shop.localhost.example.test', 'shop.example.test', '127.0.0.1:3000']) {
    const url = Object.assign(new URL(`https://${host}/x`), { protocol: 'http:' }).href;
    expect(Option.isNone(decode({ state: 'available', url }))).toBe(true);
  }
});

it('lets a hit carry an optional link and stays valid without one', () => {
  const link = { state: 'available', url: 'https://shop.example.cz/vrtak' } as const;
  const product = {
    identity: { kind: 'product', productRef: catalogRef('commerce.catalog.product') },
    matchReasons: [{ field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'direct' }],
    title: 'Vrták',
  };
  expect(Option.isSome(strict(DiscoveryProductHitSchema)(product))).toBe(true);
  expect(Option.isSome(strict(DiscoveryProductHitSchema)({ ...product, link }))).toBe(true);
  const category = {
    identity: { categoryRef: catalogRef('commerce.catalog.product-category'), kind: 'category' },
    title: 'Vrtáky',
  };
  expect(Option.isSome(strict(CommerceSearchCategoryHitSchema)({ ...category, link }))).toBe(true);
  const content = {
    identity: {
      contentRef: {
        moduleId: 'commerce.content',
        resourceId: 'ab333333-3333-4333-8333-333333333333',
        resourceType: 'commerce.content.content',
        tenantId: 'ab111111-1111-4111-8111-111111111111',
      },
      kind: 'content',
      language: 'cs-CZ',
      pageUse: 'page.main',
      publicationRevision: 'r1',
      representationId: 'v1',
    },
    title: 'Doprava',
  };
  expect(Option.isSome(strict(CommerceSearchContentHitSchema)({ ...content, link }))).toBe(true);
  expect(Option.isNone(strict(CommerceSearchContentHitSchema)({ ...content, link: { state: 'available' } }))).toBe(
    true,
  );
});
