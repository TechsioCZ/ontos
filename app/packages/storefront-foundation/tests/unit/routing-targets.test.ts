import { expect, it } from 'effect-rstest';

import {
  claimConflict,
  findClaimConflicts,
  internalLinkTarget,
  routeTargetFamily,
  identityKey,
  routeTargetKey,
  STOREFRONT_SUPPORTED_NAVIGATION,
} from '@app/storefront-foundation/routing';
import type { AddressClaim } from '@app/storefront-foundation/routing';
import {
  NormalizedHostSchema,
  NormalizedPathSchema,
  routeTargetEquivalence,
  StorefrontRouteTargetSchema,
} from '@app/storefront-url-contracts';
import { Option, Schema } from 'effect';

import {
  application,
  categoryRef,
  categoryTarget,
  channelScope,
  contentRef,
  contentTarget,
  homepageTarget,
  otherTenantId,
  productRef,
  productTarget,
  secondApplication,
  storefrontScope,
  uuid,
  variantRef,
} from './support/routing-fixtures.ts';

const host = NormalizedHostSchema.make('shop.example.test');
const path = (value: string) => NormalizedPathSchema.make(value);
const claim = (target: AddressClaim['target'], location = '/cs/aku-vrtacka', language = 'cs'): AddressClaim => ({
  application,
  host,
  language,
  path: path(location),
  target,
});

const everyKind = [
  homepageTarget,
  productTarget(10),
  categoryTarget(11),
  contentTarget(12),
  contentTarget(12, { useKey: 'about-us' }, channelScope),
  contentTarget(12, { useKey: 'about-us' }, storefrontScope()),
  contentTarget(12, { subject: productRef(10), useKey: 'about-us' }),
  contentTarget(12, { useKey: 'footer' }),
] as const;

// A2-F01, H1, S01: a target is told apart by its type and owner reference, never by a name
it('tells the Product and the Content page that carry one name apart by type and reference', () => {
  const product = productTarget(10);
  const page = contentTarget(10);
  expect(routeTargetKey(product)).not.toBe(routeTargetKey(page));
  expect(routeTargetFamily(product)).toBe('PRODUCT');
  expect(routeTargetFamily(page)).toBe('CONTENT');
  expect(routeTargetKey(categoryTarget(10))).not.toBe(routeTargetKey(product));
});

// A2-F01, F13: the key is a function of the owner reference alone and agrees with the contract's own equality
it('keys every target the way the contract equates them', () => {
  for (const left of everyKind) {
    for (const right of everyKind) {
      expect(routeTargetKey(left) === routeTargetKey(right)).toBe(routeTargetEquivalence(left, right));
    }
  }
  expect(routeTargetKey(productTarget(10))).toBe(routeTargetKey({ ...productTarget(10) }));
});

// A2-F16, S14: the page use and the exact scope are part of the identity of a Content target
it('keeps the page use and the scope of a Content target in its identity', () => {
  const keys = new Set(everyKind.map((target) => routeTargetKey(target)));
  expect(keys.size).toBe(everyKind.length);
  expect(routeTargetKey(contentTarget(12))).not.toBe(routeTargetKey(contentTarget(12, { useKey: 'footer' })));
  expect(routeTargetKey(contentTarget(12))).not.toBe(
    routeTargetKey(contentTarget(12, { useKey: 'about-us' }, channelScope)),
  );
});

// A2-F09, H9, S13: only the four families may be routed
it('has no target for a collection, a banner, a block or a Variant', () => {
  const decodes = Schema.decodeUnknownOption(StorefrontRouteTargetSchema);
  for (const kind of ['COLLECTION', 'BANNER', 'NAMED_BLOCK', 'VARIANT', 'PACKAGE_OPTION']) {
    expect(Option.isNone(decodes({ kind, productRef: productRef(10) }))).toBe(true);
  }
  expect(everyKind.map((target) => routeTargetFamily(target))).toEqual(
    expect.arrayContaining(['HOMEPAGE', 'PRODUCT', 'PRODUCT_CATEGORY', 'CONTENT']),
  );
});

// A2-F02, S03, H5: two targets on one address are a conflict, not a winner
it('reports a Product and a Content page on one address as a conflict', () => {
  const product = claim(productTarget(10));
  const page = claim(contentTarget(12));
  expect(claimConflict(product, page)).toBe('CROSS_FAMILY');
  expect(claimConflict(page, product)).toBe('CROSS_FAMILY');
  expect(claimConflict(claim(productTarget(10)), claim(productTarget(13)))).toBe('SAME_FAMILY');
  expect(claimConflict(claim(categoryTarget(11)), claim(productTarget(10)))).toBe('CROSS_FAMILY');
  expect(claimConflict(claim(homepageTarget, '/'), claim(contentTarget(12), '/'))).toBe('CROSS_FAMILY');
});

it('names no first, latest or alphabetical winner among conflicting claims', () => {
  const claims = [claim(productTarget(10)), claim(contentTarget(12)), claim(categoryTarget(11))];
  const forward = findClaimConflicts(claims);
  const reversed = findClaimConflicts(claims.toReversed());
  expect(forward).toHaveLength(1);
  expect(forward).toEqual(reversed);
  expect(forward[0]?.kind).toBe('CROSS_FAMILY');
  expect(forward[0]?.claims).toHaveLength(3);
  expect(Object.keys(forward[0] ?? {})).not.toContain('winner');
});

it('lets one target keep its own address and tells two languages on one address apart', () => {
  expect(claimConflict(claim(productTarget(10)), claim(productTarget(10)))).toBeUndefined();
  expect(claimConflict(claim(productTarget(10), '/x', 'cs'), claim(productTarget(10), '/x', 'en'))).toBe('LANGUAGE');
  expect(findClaimConflicts([claim(productTarget(10)), claim(productTarget(10))])).toEqual([]);
  expect(findClaimConflicts([claim(productTarget(10), '/cs/a'), claim(contentTarget(12), '/cs/b')])).toEqual([]);
});

// P-S02: another application, even of the same Tenant, may use the same path
it('keeps the address space of each application apart', () => {
  const other: AddressClaim = { ...claim(contentTarget(12)), application: secondApplication };
  expect(claimConflict(claim(productTarget(10)), other)).toBeUndefined();
  expect(findClaimConflicts([claim(productTarget(10)), other])).toEqual([]);
});

it('treats a reserved path as taken by every target', () => {
  const conflicts = findClaimConflicts([claim(productTarget(10), '/api/x')], {
    isReserved: (candidate) => candidate.startsWith('/api'),
  });
  expect(conflicts.map(({ kind }) => kind)).toEqual(['RESERVED_PATH']);
  expect(findClaimConflicts([claim(productTarget(10), '/cs/x')], { isReserved: () => false })).toEqual([]);
});

// A2-F10, H8, F04: an internal link names owner references and holds no address
it('turns a typed internal link into a target without any stored address', () => {
  expect(internalLinkTarget(application, { kind: 'PRODUCT', productRef: productRef(10) })).toEqual({
    outcome: 'TARGET',
    target: productTarget(10),
  });
  expect(internalLinkTarget(application, { categoryRef: categoryRef(11), kind: 'PRODUCT_CATEGORY' })).toEqual({
    outcome: 'TARGET',
    target: categoryTarget(11),
  });
});

it('points a Variant link at its Product with the exact Variant and gives it no page of its own', () => {
  const link = internalLinkTarget(application, {
    kind: 'VARIANT',
    productRef: productRef(10),
    variantRef: variantRef(20),
  });
  expect(link).toEqual({
    outcome: 'TARGET',
    selection: { kind: 'EXACT_VARIANT', variantRef: variantRef(20) },
    target: productTarget(10),
  });
});

it('links a Content reference only to a route the application approved, and never picks one of several', () => {
  const page = contentTarget(12);
  const channel = contentTarget(12, { useKey: 'about-us' }, channelScope);
  const link = { contentRef: contentRef(12), kind: 'CONTENT' } as const;
  expect(internalLinkTarget(application, link, { contentRoutes: [page] })).toEqual({ outcome: 'TARGET', target: page });
  expect(internalLinkTarget(application, link, { contentRoutes: [] })).toEqual({
    outcome: 'NO_REPRESENTATION',
    reason: 'CONTENT_HAS_NO_ROUTE',
  });
  expect(internalLinkTarget(application, link)).toEqual({
    outcome: 'NO_REPRESENTATION',
    reason: 'CONTENT_HAS_NO_ROUTE',
  });
  expect(internalLinkTarget(application, link, { contentRoutes: [page, channel] })).toEqual({
    outcome: 'AMBIGUOUS',
    reason: 'SEVERAL_CONTENT_ROUTES',
  });
  expect(internalLinkTarget(application, link, { contentRoutes: [contentTarget(13)] })).toEqual({
    outcome: 'NO_REPRESENTATION',
    reason: 'CONTENT_HAS_NO_ROUTE',
  });
});

// PO-3, AC3: no Package Option or Quantity is promised
it('declares what a link may carry and refuses a Package Option link', () => {
  expect(STOREFRONT_SUPPORTED_NAVIGATION).toEqual({
    exactDeepLinks: ['VARIANT'],
    navigationHints: ['VARIANT'],
    unsupported: ['PACKAGE_OPTION', 'QUANTITY', 'OFFER'],
  });
  expect(
    internalLinkTarget(application, {
      kind: 'PACKAGE_OPTION',
      packageOptionRef: { ...variantRef(30), resourceType: 'commerce.catalog.package-option' },
      productRef: productRef(10),
      variantRef: variantRef(20),
    }),
  ).toEqual({ outcome: 'NO_REPRESENTATION', reason: 'PACKAGE_OPTION_UNSUPPORTED' });
});

it('refuses a link to another Tenant, whatever it names', () => {
  expect(internalLinkTarget(application, { kind: 'PRODUCT', productRef: productRef(10, otherTenantId) })).toEqual({
    outcome: 'NO_REPRESENTATION',
    reason: 'NOT_OWNED',
  });
  expect(
    internalLinkTarget(application, {
      kind: 'VARIANT',
      productRef: productRef(10),
      variantRef: variantRef(20, otherTenantId),
    }),
  ).toEqual({ outcome: 'NO_REPRESENTATION', reason: 'NOT_OWNED' });
});

// A2-F07, S08, H4: the identity of a Product is its reference; a Category, a slug or an order never enters it
it('derives the key of a Product from its reference alone and a Category link from the Category', () => {
  const decorated = { ...productTarget(10), categories: [categoryRef(11), categoryRef(12)], slug: 'aku-vrtacka' };
  expect(routeTargetKey(decorated)).toBe(routeTargetKey(productTarget(10)));
  expect(routeTargetKey(productTarget(10))).toContain(uuid(10));
  expect(routeTargetKey(productTarget(10))).not.toContain('aku');
  const inA = internalLinkTarget(application, { categoryRef: categoryRef(11), kind: 'PRODUCT_CATEGORY' });
  const inB = internalLinkTarget(application, { categoryRef: categoryRef(12), kind: 'PRODUCT_CATEGORY' });
  expect(inA).not.toEqual(inB);
});

it('tells identities apart whatever the parts hold', () => {
  const left = contentTarget(12, { useKey: 'a' });
  const right = contentTarget(12, { useKey: 'a-b' });
  expect(routeTargetKey(left)).not.toBe(routeTargetKey(right));
  expect(identityKey(['ab', 'c'])).not.toBe(identityKey(['a', 'bc']));
  expect(identityKey(['1:a'])).not.toBe(identityKey(['1', 'a']));
});
