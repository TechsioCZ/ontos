import { CommerceSearchContentHitSchema } from '@app/commerce-search-contracts/domain/identity';
import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ConsumerLookupResultSchema } from '@app/storefront-url-contracts/consumer';

import {
  checkedLink,
  linkOfLookup,
  linkTargetOfCategory,
  linkTargetOfContent,
  linkTargetOfProduct,
  linkTargetOfVariant,
} from '../../src/integrations/storefront-addresses/link-mapping.ts';

const tenantId = '0198c000-0000-7000-8000-000000000001';
const productId = '0198c000-0000-7000-8000-000000000002';
const variantId = '0198c000-0000-7000-8000-000000000009';
const application = {
  storefrontAppId: 'reference-shop',
  storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
  tenantId,
};
const ref = <const Type extends string>(resourceType: Type, resourceId: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId,
  resourceType,
  tenantId,
});
const productTargetOf = (id: string) =>
  Option.getOrThrow(linkTargetOfProduct(tenantId, ref('commerce.catalog.product', id)));
const variantTargetOf = (id: string, variant: string) =>
  Option.getOrThrow(
    linkTargetOfVariant(tenantId, ref('commerce.catalog.product', id), ref('commerce.catalog.variant', variant)),
  );
const answered = { application, channel: 'B2C', language: 'cs-CZ', purpose: 'SEARCH' } as const;
const decode = Schema.decodeUnknownSync(ConsumerLookupResultSchema);
interface Variation {
  readonly canonical?: string;
  readonly capability?: string;
  readonly kind?: string;
  readonly navigationHint?: string;
  readonly retryAfterSeconds?: number;
  readonly selection?: { readonly kind: string; readonly variantRef: ReturnType<typeof ref> };
  readonly target?: { readonly kind: string; readonly productRef: ReturnType<typeof ref> };
  readonly url?: string;
}
const resolved = (extra: Variation = {}) =>
  decode({
    ...answered,
    canonical: 'https://shop.example.test/cs/produkty/zidle',
    kind: 'CANONICAL',
    outcome: 'RESOLVED',
    revision: 3,
    target: { kind: 'PRODUCT', productRef: ref('commerce.catalog.product', productId) },
    url: 'https://shop.example.test/cs/produkty/zidle',
    ...extra,
  });
const notResolved = (reason: string, extra: Variation = {}) =>
  decode({ ...answered, outcome: 'NOT_RESOLVED', reason, ...extra });

it('answers the confirmed Product address without unsolicited hints', () => {
  const plain = productTargetOf(productId);
  expect(linkOfLookup(plain, resolved())).toStrictEqual({
    state: 'available',
    url: 'https://shop.example.test/cs/produkty/zidle',
  });
  // the owner states an outcome nobody asked for: it is not relayed
  expect(linkOfLookup(plain, resolved({ navigationHint: 'APPLIED' }))).toStrictEqual({
    state: 'available',
    url: 'https://shop.example.test/cs/produkty/zidle',
  });
});

it('never publishes an answer that is not for the target that was asked', () => {
  const other = '0198c000-0000-7000-8000-000000000077';
  expect(linkOfLookup(productTargetOf(other), resolved())).toStrictEqual({
    reason: 'TEMPORARILY_UNAVAILABLE',
    state: 'unavailable',
  });
  // an exact Variant link is another intent: a Product ask never turns into one
  expect(
    linkOfLookup(
      productTargetOf(productId),
      resolved({
        kind: 'DEEP_LINK',
        selection: { kind: 'EXACT_VARIANT', variantRef: ref('commerce.catalog.variant', variantId) },
        url: 'https://shop.example.test/cs/produkty/zidle?variant=x',
      }),
    ),
  ).toStrictEqual({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' });
});

const exactUrl = 'https://shop.example.test/cs/produkty/zidle?varianta=v1';
const exact = (variant: string, extra: Variation = {}) =>
  resolved({
    kind: 'DEEP_LINK',
    selection: { kind: 'EXACT_VARIANT', variantRef: ref('commerce.catalog.variant', variant) },
    url: exactUrl,
    ...extra,
  });

it('answers an exact Variant link that keeps that Variant, with no hint, and refuses every other answer to it', () => {
  const asked = variantTargetOf(productId, variantId);
  expect(asked).toStrictEqual({
    reference: `variant:${productId}:${variantId}`,
    target: { kind: 'VARIANT', productId, variantId },
  });
  expect(linkOfLookup(asked, exact(variantId))).toStrictEqual({ state: 'available', url: exactUrl });
  const foreignVariant = '0198c000-0000-7000-8000-000000000055';
  for (const answer of [
    // another Variant of the Product (V3 for V1), and the bare Product canonical, never stand in for the exact one
    exact(foreignVariant),
    resolved(),
    // a deep link of another Product
    resolved({
      kind: 'DEEP_LINK',
      selection: { kind: 'EXACT_VARIANT', variantRef: ref('commerce.catalog.variant', variantId) },
      target: { kind: 'PRODUCT', productRef: ref('commerce.catalog.product', foreignVariant) },
      url: exactUrl,
    }),
  ]) {
    expect(linkOfLookup(asked, answer)).toStrictEqual({ reason: 'TEMPORARILY_UNAVAILABLE', state: 'unavailable' });
  }
  // the application refused this Variant: typed non-success, never a Product link made up from it
  expect(linkOfLookup(asked, notResolved('INVALID_EXACT_TARGET'))).toStrictEqual({
    reason: 'TEMPORARILY_UNAVAILABLE',
    state: 'unavailable',
  });
  // a Variant or Product of another Tenant is never asked
  const foreignTenant = '0198c000-0000-7000-8000-0000000000ff';
  expect(
    Option.isNone(
      linkTargetOfVariant(
        foreignTenant,
        ref('commerce.catalog.product', productId),
        ref('commerce.catalog.variant', variantId),
      ),
    ),
  ).toBe(true);
});

it('answers a plain http address of a developer machine the application states, and never fails on an address it cannot carry', () => {
  const asked = productTargetOf(productId);
  expect(
    linkOfLookup(
      asked,
      resolved({ canonical: 'http://shop.localhost:3000/cs/x', url: 'http://shop.localhost:3000/cs/x' }),
    ),
  ).toStrictEqual({ state: 'available', url: 'http://shop.localhost:3000/cs/x' });
  // an address Search's own contract cannot carry degrades that one hit and nothing else
  expect(checkedLink({ state: 'available', url: 'ftp://shop.example.test/x' })).toStrictEqual({
    reason: 'TEMPORARILY_UNAVAILABLE',
    state: 'unavailable',
  });
  expect(checkedLink({ state: 'available', url: `https://shop.example.test/${'a'.repeat(5000)}` })).toMatchObject({
    state: 'unavailable',
  });
  expect(checkedLink({ state: 'available', url: 'https://shop.example.test/x' })).toStrictEqual({
    state: 'available',
    url: 'https://shop.example.test/x',
  });
  expect(checkedLink({ reason: 'NO_ROUTE', state: 'unavailable' })).toStrictEqual({
    reason: 'NO_ROUTE',
    state: 'unavailable',
  });
});

it('keeps a target with no route apart from a target whose proof could not be had', () => {
  const asked = productTargetOf(productId);
  for (const reason of ['NOT_FOUND', 'LANGUAGE_MISSING', 'NOT_PUBLISHED', 'RETIRED']) {
    expect(linkOfLookup(asked, notResolved(reason))).toStrictEqual({ reason: 'NO_ROUTE', state: 'unavailable' });
  }
  // the Content reasons are never asked of a Product or Category: one that arrives is not a decision about it
  for (const reason of [
    'INDETERMINATE',
    'OWNER_UNAVAILABLE',
    'CONFLICT',
    'INVALID_EXACT_TARGET',
    'NO_SELECTION',
    'SELECTED_NOT_PUBLISHED',
    'SELECTED_WITHDRAWN',
  ]) {
    expect(linkOfLookup(asked, notResolved(reason))).toStrictEqual({
      reason: 'TEMPORARILY_UNAVAILABLE',
      state: 'unavailable',
    });
  }
  expect(linkOfLookup(asked, notResolved('RATE_LIMITED', { retryAfterSeconds: 4 }))).toMatchObject({
    reason: 'TEMPORARILY_UNAVAILABLE',
  });
  // a capability the owner does not offer yet is never reported as "no route"
  expect(
    linkOfLookup(asked, notResolved('UNSUPPORTED_TARGET', { capability: 'PRODUCT_CATEGORY_PUBLIC_READ' })),
  ).toMatchObject({ reason: 'TEMPORARILY_UNAVAILABLE' });
});

it('builds the targets of a Product and a Category', () => {
  const productRef = ref('commerce.catalog.product', productId);
  expect(Option.getOrUndefined(linkTargetOfProduct(tenantId, productRef))).toStrictEqual({
    reference: `product:${productId}`,
    target: { kind: 'PRODUCT', productId },
  });
  // a Product of another Tenant is never asked of this application
  expect(Option.isNone(linkTargetOfProduct('0198c000-0000-7000-8000-0000000000ff', productRef))).toBe(true);
  expect(
    Option.getOrUndefined(
      linkTargetOfCategory(tenantId, ref('commerce.catalog.product-category', '0198c000-0000-7000-8000-0000000000cc')),
    ),
  ).toStrictEqual({
    reference: 'category:0198c000-0000-7000-8000-0000000000cc',
    target: { categoryId: '0198c000-0000-7000-8000-0000000000cc', kind: 'PRODUCT_CATEGORY' },
  });
});

it('only identifies a verified subjectless page at its exact target for the exact owner and canonical language', () => {
  const decodeHit = Schema.decodeUnknownSync(CommerceSearchContentHitSchema);
  const hit = decodeHit({
    identity: {
      contentRef: {
        moduleId: 'commerce.content',
        resourceId: productId,
        resourceType: 'commerce.content.content',
        tenantId,
      },
      kind: 'content',
      language: 'cs-CZ',
      pageUse: 'about-us',
      publicationRevision: 'r1',
      publicationScope: { kind: 'TENANT' },
      representationId: 'v1',
    },
    title: 'O nás',
  });
  const { identity } = hit;
  expect(Option.getOrThrow(linkTargetOfContent(tenantId, 'cs-CZ', hit))).toStrictEqual({
    reference: `content:${productId}/about-us/tenant`,
    target: { contentId: productId, kind: 'CONTENT', scope: { kind: 'TENANT' }, useKey: 'about-us' },
  });
  // A page of the asking storefront's channel or own Storefront is asked for at exactly that target.
  const scoped = (
    publicationScope: NonNullable<(typeof CommerceSearchContentHitSchema.Encoded)['identity']['publicationScope']>,
  ) => decodeHit({ ...hit, identity: { ...identity, publicationScope } });
  expect(
    Option.getOrThrow(linkTargetOfContent(tenantId, 'cs-CZ', scoped({ channel: 'B2B', kind: 'CHANNEL' }))).reference,
  ).toBe(`content:${productId}/about-us/channel:B2B`);
  expect(
    Option.getOrThrow(
      linkTargetOfContent(
        tenantId,
        'cs-CZ',
        scoped({ channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-east' }),
      ),
    ),
  ).toStrictEqual({
    reference: `content:${productId}/about-us/storefront:B2C:shop-east`,
    target: {
      contentId: productId,
      kind: 'CONTENT',
      scope: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-east' },
      useKey: 'about-us',
    },
  });
  for (const change of [
    { tenantId: variantId },
    { moduleId: 'commerce.catalog' },
    { resourceType: 'commerce.content.other' },
    { resourceId: 'bad' },
  ]) {
    expect(
      Option.isNone(
        linkTargetOfContent(
          tenantId,
          'cs-CZ',
          decodeHit({
            ...hit,
            identity: { ...identity, contentRef: { ...identity.contentRef, ...change } },
          }),
        ),
      ),
    ).toBe(true);
  }
  for (const other of [
    { ...identity, pageUse: 'bad/key' },
    { ...identity, subject: { id: productId, kind: 'PRODUCT' } },
    { ...identity, language: 'en' },
  ]) {
    expect(Option.isNone(linkTargetOfContent(tenantId, 'cs-CZ', { ...hit, identity: other }))).toBe(true);
  }
  expect(
    Option.isNone(linkTargetOfContent(tenantId, 'cs-cz', { ...hit, identity: { ...identity, language: 'cs-cz' } })),
  ).toBe(true);
  expect(
    Schema.is(CommerceSearchContentHitSchema)({ ...hit, identity: { ...identity, publicationScope: 'CHANNEL' } }),
  ).toBe(false);
});
