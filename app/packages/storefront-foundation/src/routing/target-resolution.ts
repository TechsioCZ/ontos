import type { StorefrontProductsDetailResponse } from '@app/commerce-storefront-api-contracts/products';
import type { StorefrontContent } from '@app/commerce-storefront-api-contracts/product-content';
import type {
  DeepLinkSelection,
  NavigationHint,
  NavigationHintResult,
  StorefrontRequestContext,
  StorefrontRouteTarget,
} from '@app/storefront-url-contracts';
import type { Redacted } from 'effect';

import type { OwnerCapabilityMissingError } from '../resolution/owner-capability-missing-error.ts';
import type { PublicProductCategory } from '../resolution/category-facts.ts';
import type { ResolutionDiagnostic } from '../resolution/resolution-diagnostic.ts';

export type ProductTarget = Extract<StorefrontRouteTarget, { kind: 'PRODUCT' }>;
export type ContentTarget = Extract<StorefrontRouteTarget, { kind: 'CONTENT' }>;
export type CategoryTarget = Extract<StorefrontRouteTarget, { kind: 'PRODUCT_CATEGORY' }>;
export type HomepageTarget = Extract<StorefrontRouteTarget, { kind: 'HOMEPAGE' }>;

/**
 * What a visitor asked a Product page for beyond the Product. An exact Variant link either holds or fails: no other
 * Variant and no bare Product stands in. A hint is a preselection only; it may be left unapplied, and says so.
 */
export type ProductNavigation =
  | { readonly kind: 'DEEP_LINK'; readonly selection: DeepLinkSelection }
  | { readonly hint: NavigationHint; readonly kind: 'HINT' };

interface BaseRequest {
  readonly context: StorefrontRequestContext;
  /** Present only for a signed-in visitor; it is passed to the owners as given and never made up. */
  readonly customerSession?: Redacted.Redacted;
}

/** One target to resolve, for the context of one request. Only a Product has navigation. */
export type RouteTargetRequest =
  | (BaseRequest & { readonly navigation?: ProductNavigation; readonly target: ProductTarget })
  | (BaseRequest & {
      readonly navigation?: never;
      readonly target: CategoryTarget | ContentTarget | HomepageTarget;
    });

/** A Product with a name in the language of the request: without one there is no page in that language. */
export type TruthfulProduct = StorefrontProductsDetailResponse & { readonly name: string };

/** A Product page: its facts and, for an exact Variant link, the Variant the Product lists. */
export interface SafeProduct {
  readonly family: 'PRODUCT';
  readonly name: string;
  readonly navigationHint?: NavigationHintResult;
  readonly outcome: 'SAFE';
  readonly product: TruthfulProduct;
  /** Present only for an exact Variant link the Product lists. It proves no price, availability or purchase. */
  readonly selection?: DeepLinkSelection;
  readonly target: ProductTarget;
}

/**
 * The facts of one evaluation, told by `family` as well as by the target's own kind. Target, facts and any confirmed
 * selection come from the same owner answers, so a caller that commits a canonical address and a revision from them
 * never mixes two reads.
 */
export type SafeTargetResolution =
  | SafeProduct
  | {
      readonly content: StorefrontContent;
      readonly family: 'CONTENT';
      readonly outcome: 'SAFE';
      readonly target: ContentTarget;
    }
  | {
      readonly category: PublicProductCategory;
      readonly family: 'PRODUCT_CATEGORY';
      readonly outcome: 'SAFE';
      readonly target: CategoryTarget;
    }
  | { readonly family: 'HOMEPAGE'; readonly outcome: 'SAFE'; readonly target: HomepageTarget };

interface Because {
  /** For the server only. No response, header or timing may tell the public what it says. */
  readonly diagnostic: ResolutionDiagnostic;
}

/**
 * Every way a target is not a page, each kept apart. `MASKED` is a hidden target and an absent one alike, because the
 * owners do not tell them apart and neither may a response. An outage is never one of the answers that mean absence.
 */
export type RefusedTargetResolution =
  | (Because & {
      readonly capability: OwnerCapabilityMissingError['capability'];
      readonly outcome: 'CAPABILITY_BLOCKED';
    })
  | (Because & {
      readonly outcome:
        | 'CONFIGURATION_CONFLICT'
        | 'CONTENT_UNUSABLE'
        | 'FORBIDDEN'
        | 'LANGUAGE_MISSING'
        | 'MASKED'
        | 'SELECTION_REQUIRED'
        | 'UNAVAILABLE';
    })
  /** The Product is disclosed and does not list the exact Variant asked for; nothing else stands in for it. */
  | (Because & { readonly outcome: 'INVALID_SELECTION'; readonly target: ProductTarget })
  | (Because & { readonly outcome: 'RATE_LIMITED'; readonly retryAfterSeconds?: number });

export type TargetResolution = RefusedTargetResolution | SafeTargetResolution;
