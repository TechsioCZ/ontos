import { ContentRefSchema } from '@app/content-contracts/resources/content';
import { ContentScopeSchema } from '@app/content-contracts/scope';
import { CatalogProductRefSchema, ProductCategoryRefSchema } from '@app/content-contracts/subject';
import { ContentUseSchema } from '@app/content-contracts/use';
import { Match, Schema } from 'effect';

import type { StorefrontApplicationIdentity } from './identity.ts';

/** The fixed family a path namespace and a resolver belong to. */
export const StorefrontRouteFamilySchema = Schema.Literals(['HOMEPAGE', 'PRODUCT', 'PRODUCT_CATEGORY', 'CONTENT']);
export type StorefrontRouteFamily = typeof StorefrontRouteFamilySchema.Type;

/**
 * What an address points at, as owner references only: no slug, Variant, revision or title is part of identity. Every
 * schema that pairs a target with an application refuses a pair `isTargetOf` rejects. Every reference is the one
 * lower-case spelling of its identifiers, as a Category and a Content reference already are, so a Product has one key.
 */
export const StorefrontRouteTargetSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('HOMEPAGE') }),
  Schema.Struct({ kind: Schema.Literal('PRODUCT'), productRef: CatalogProductRefSchema }),
  Schema.Struct({ categoryRef: ProductCategoryRefSchema, kind: Schema.Literal('PRODUCT_CATEGORY') }),
  Schema.Struct({
    contentRef: ContentRefSchema,
    kind: Schema.Literal('CONTENT'),
    pageUse: ContentUseSchema,
    scope: ContentScopeSchema,
  }),
]);
export type StorefrontRouteTarget = typeof StorefrontRouteTargetSchema.Type;

export const routeTargetEquivalence = Schema.toEquivalence(StorefrontRouteTargetSchema);

/** Whether every reference of a target is the application's own: its Tenant, and its Storefront where one is named. */
export const isTargetOf = (application: StorefrontApplicationIdentity, target: StorefrontRouteTarget): boolean => {
  const owns = (tenantId: string): boolean => tenantId === application.tenantId;
  return Match.value(target).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: ({ contentRef, pageUse, scope }) =>
        owns(contentRef.tenantId) &&
        (pageUse.subject === undefined || owns(pageUse.subject.tenantId)) &&
        (scope.kind !== 'STOREFRONT' || scope.storefrontAppId === application.storefrontAppId),
      HOMEPAGE: () => true,
      PRODUCT: ({ productRef }) => owns(productRef.tenantId),
      PRODUCT_CATEGORY: ({ categoryRef }) => owns(categoryRef.tenantId),
    }),
  );
};

export const ownedTargetCheck = Schema.makeFilter(
  ({
    application,
    target,
  }: {
    readonly application: StorefrontApplicationIdentity;
    readonly target: StorefrontRouteTarget;
  }) => (isTargetOf(application, target) ? undefined : 'The target belongs to another Tenant or Storefront'),
);
