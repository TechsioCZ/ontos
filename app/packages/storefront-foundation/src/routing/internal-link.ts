import type { CatalogResourceRef } from '@app/catalog-selection-contracts/catalog-resource-reference';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import type { ContentRef } from '@app/content-contracts/resources/content';
import type { ProductCategoryRef } from '@app/content-contracts/subject';
import { isTargetOf } from '@app/storefront-url-contracts';
import type {
  DeepLinkSelection,
  StorefrontApplicationIdentity,
  StorefrontRouteTarget,
} from '@app/storefront-url-contracts';
import { Match } from 'effect';

import { sameIdentity } from './same-identity.ts';
import { canonicalRouteTarget, canonicalVariantRef, routeTargetKey } from './target-key.ts';

type ContentTarget = Extract<StorefrontRouteTarget, { kind: 'CONTENT' }>;

/**
 * What an editor links to: owner references, never an address. A Variant is linked together with its Product, because a
 * Variant has no page of its own and a Package Option none that is supported.
 */
export type InternalLink =
  | { readonly contentRef: ContentRef; readonly kind: 'CONTENT' }
  | {
      readonly kind: 'PACKAGE_OPTION';
      readonly packageOptionRef: CatalogResourceRef;
      readonly productRef: ProductRef;
      readonly variantRef: VariantRef;
    }
  | { readonly categoryRef: ProductCategoryRef; readonly kind: 'PRODUCT_CATEGORY' }
  | { readonly kind: 'PRODUCT'; readonly productRef: ProductRef }
  | { readonly kind: 'VARIANT'; readonly productRef: ProductRef; readonly variantRef: VariantRef };

export type InternalLinkTarget =
  /** An exact Variant link also states the Variant: the Product's page is its only canonical, so it is a selection. */
  | { readonly outcome: 'TARGET'; readonly selection?: DeepLinkSelection; readonly target: StorefrontRouteTarget }
  /** More than one approved route names the Content, and none of them is taken for the link. */
  | { readonly outcome: 'AMBIGUOUS'; readonly reason: 'SEVERAL_CONTENT_ROUTES' }
  | {
      readonly outcome: 'NO_REPRESENTATION';
      readonly reason: 'CONTENT_HAS_NO_ROUTE' | 'NOT_OWNED' | 'PACKAGE_OPTION_UNSUPPORTED';
    };

export interface InternalLinkOptions {
  /** The Content routes the application approved. A link invents none: absent here means no page. */
  readonly contentRoutes?: readonly ContentTarget[];
}

const notOwned = { outcome: 'NO_REPRESENTATION', reason: 'NOT_OWNED' } as const;

const routesOf = (contentRef: ContentRef, contentRoutes: readonly ContentTarget[]): readonly ContentTarget[] => {
  const routes = new Map<string, ContentTarget>();
  for (const route of contentRoutes) {
    if (
      route.contentRef.tenantId === contentRef.tenantId &&
      sameIdentity(route.contentRef.resourceId, contentRef.resourceId)
    ) {
      routes.set(routeTargetKey(route), route);
    }
  }
  return [...routes.values()];
};

/**
 * The target an internal link stands for in an application, or why it stands for none. Nothing is written to the owner
 * of the linked Resource, so no address is stored in it, and a missing page is never made up.
 */
export const internalLinkTarget = (
  application: StorefrontApplicationIdentity,
  link: InternalLink,
  { contentRoutes = [] }: InternalLinkOptions = {},
): InternalLinkTarget => {
  const own = (target: StorefrontRouteTarget): InternalLinkTarget =>
    isTargetOf(application, target) ? { outcome: 'TARGET', target: canonicalRouteTarget(target) } : notOwned;
  return Match.value(link).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: ({ contentRef }): InternalLinkTarget => {
        const [only, ...others] = routesOf(contentRef, contentRoutes);
        if (only === undefined) {
          return { outcome: 'NO_REPRESENTATION', reason: 'CONTENT_HAS_NO_ROUTE' };
        }
        return others.length > 0 ? { outcome: 'AMBIGUOUS', reason: 'SEVERAL_CONTENT_ROUTES' } : own(only);
      },
      PACKAGE_OPTION: (): InternalLinkTarget => ({
        outcome: 'NO_REPRESENTATION',
        reason: 'PACKAGE_OPTION_UNSUPPORTED',
      }),
      PRODUCT: ({ productRef }) => own({ kind: 'PRODUCT', productRef }),
      PRODUCT_CATEGORY: ({ categoryRef }) => own({ categoryRef, kind: 'PRODUCT_CATEGORY' }),
      VARIANT: ({ productRef, variantRef }): InternalLinkTarget => {
        const product = own({ kind: 'PRODUCT', productRef });
        return product.outcome === 'TARGET' && variantRef.tenantId === application.tenantId
          ? { ...product, selection: { kind: 'EXACT_VARIANT', variantRef: canonicalVariantRef(variantRef) } }
          : notOwned;
      },
    }),
  );
};
