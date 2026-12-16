import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import type { ContentScope } from '@app/content-contracts/scope';
import type {
  StorefrontApplicationIdentity,
  StorefrontRouteFamily,
  StorefrontRouteTarget,
} from '@app/storefront-url-contracts';
import { Match } from 'effect';

import { canonicalIdentity } from './same-identity.ts';

/**
 * One text for the parts of an identity. Every part carries its own length, so no two sequences of parts make one text,
 * whatever characters the parts hold.
 */
export const identityKey = (parts: readonly string[]): string => parts.map((part) => `${part.length}:${part}`).join('');

/** The family of a target: the type of page it is, which is also the kind of its owner reference. */
export const routeTargetFamily = (target: StorefrontRouteTarget): StorefrontRouteFamily => target.kind;

const scopeParts = (scope: ContentScope): readonly string[] =>
  Match.value(scope).pipe(
    Match.discriminatorsExhaustive('kind')({
      CHANNEL: ({ channel }) => ['CHANNEL', channel],
      STOREFRONT: ({ channel, storefrontAppId }) => ['STOREFRONT', channel, storefrontAppId],
      TENANT: () => ['TENANT'],
    }),
  );

/** One text for a Content Scope, equal exactly where two scopes are the same in kind, Channel and Storefront. */
export const scopeKey = (scope: ContentScope): string => identityKey(scopeParts(scope));

/** The one spelling of a Variant a link names: its Tenant exactly, its identifier folded like every other identifier. */
export const canonicalVariantRef = (variantRef: VariantRef): VariantRef => ({
  ...variantRef,
  resourceId: canonicalIdentity(variantRef.resourceId),
});

/**
 * The one spelling of a target. An identifier is a UUID and has one lower-case spelling, so the key, the claims, the
 * resolver and the links all see the same identity; a Tenant is never changed, because it is the application's own
 * exactly or not at all.
 */
export const canonicalRouteTarget = (target: StorefrontRouteTarget): StorefrontRouteTarget =>
  Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: (content) => ({
        ...content,
        contentRef: { ...content.contentRef, resourceId: canonicalIdentity(content.contentRef.resourceId) },
        pageUse:
          content.pageUse.subject === undefined
            ? content.pageUse
            : {
                ...content.pageUse,
                subject: {
                  ...content.pageUse.subject,
                  resourceId: canonicalIdentity(content.pageUse.subject.resourceId),
                },
              },
      }),
      HOMEPAGE: (homepage) => homepage,
      PRODUCT: (product) => ({
        ...product,
        productRef: { ...product.productRef, resourceId: canonicalIdentity(product.productRef.resourceId) },
      }),
      PRODUCT_CATEGORY: (category) => ({
        ...category,
        categoryRef: { ...category.categoryRef, resourceId: canonicalIdentity(category.categoryRef.resourceId) },
      }),
    }),
  );

/**
 * One stable text for what a target is, equal exactly where the contract's own equality is. It is made of owner
 * references, the page use and the Content Scope alone: no slug, title, Variant, revision or address is part of it, so
 * a rename, a Category move or a new revision never changes it. It is not qualified: the homepage is `8:HOMEPAGE` for
 * every application, so what is stored or compared across applications or languages is `qualifiedRouteTargetKey`.
 */
export const routeTargetKey = (target: StorefrontRouteTarget): string =>
  identityKey(
    Match.value(canonicalRouteTarget(target)).pipe(
      Match.discriminatorsExhaustive('kind')({
        CONTENT: ({ contentRef, pageUse, scope }) => [
          'CONTENT',
          contentRef.tenantId,
          contentRef.resourceId,
          pageUse.useKey,
          ...(pageUse.subject === undefined
            ? ['NO_SUBJECT']
            : ['SUBJECT', pageUse.subject.resourceType, pageUse.subject.tenantId, pageUse.subject.resourceId]),
          ...scopeParts(scope),
        ],
        HOMEPAGE: () => ['HOMEPAGE'],
        PRODUCT: ({ productRef }) => ['PRODUCT', productRef.tenantId, productRef.resourceId],
        PRODUCT_CATEGORY: ({ categoryRef }) => ['PRODUCT_CATEGORY', categoryRef.tenantId, categoryRef.resourceId],
      }),
    ),
  );

/** The three parts of an application's identity as one text: its address space is its own and no other's. */
export const applicationKey = ({
  storefrontAppId,
  storefrontApplicationId,
  tenantId,
}: StorefrontApplicationIdentity): string => identityKey([tenantId, storefrontAppId, storefrontApplicationId]);

/** The key of a target within one application and one language: the identity address state and changes are kept under. */
export const qualifiedRouteTargetKey = (
  application: StorefrontApplicationIdentity,
  language: string,
  target: StorefrontRouteTarget,
): string => identityKey([applicationKey(application), language, routeTargetKey(target)]);
