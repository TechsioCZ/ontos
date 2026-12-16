import type { DiscoveryProductHit } from '@app/commerce-search-contracts/domain/discovery-result';
import type { CommerceSearchCategoryHit } from '@app/commerce-search-contracts/domain/identity';
import type { StorefrontSearchLink } from '@app/commerce-search-contracts/domain/storefront-link';
import { StorefrontSearchLinkSchema } from '@app/commerce-search-contracts/domain/storefront-link';
import { ConsumerTargetSchema, encodeTargetReference } from '@app/storefront-url-contracts/consumer';
import type { ConsumerLookupResult, ConsumerTarget } from '@app/storefront-url-contracts/consumer';
import { Match, Option, Schema } from 'effect';

const decodeTarget = Schema.decodeUnknownOption(ConsumerTargetSchema);
const isStorefrontSearchLink = Schema.is(StorefrontSearchLinkSchema);

/**
 * One ask of a page as the application's address contract takes it: its reference text and, for a Product, a hint. A
 * Product that a match tied to one Variant is asked twice: as the Product with the hint, and as the exact Variant.
 */
export interface LinkTarget {
  /** The Navigation Hint text, only for a Product whose match named one Variant or package; never an exact link. */
  readonly hint?: string;
  readonly reference: string;
  readonly target: ConsumerTarget;
}

const unavailable = (reason: 'NO_ROUTE' | 'TEMPORARILY_UNAVAILABLE'): StorefrontSearchLink => ({
  reason,
  state: 'unavailable',
});

/** A reader that cannot tell is never told "there is no route". */
export const TEMPORARILY_UNAVAILABLE: StorefrontSearchLink = unavailable('TEMPORARILY_UNAVAILABLE');
export const NO_ROUTE: StorefrontSearchLink = unavailable('NO_ROUTE');

/**
 * A link Search's own contract can carry, or "temporarily unavailable". The application's address rule and Search's agree
 * today; this keeps it true if either is ever tightened, so one address that cannot be carried never fails the page.
 */
export const checkedLink = (link: StorefrontSearchLink): StorefrontSearchLink =>
  isStorefrontSearchLink(link) ? link : TEMPORARILY_UNAVAILABLE;

const hintText = (hint: NonNullable<DiscoveryProductHit['targetHint']>): string =>
  hint.kind === 'variant'
    ? `variant:${hint.variantRef.resourceId}`
    : `package-option:${hint.packageDefinitionRef.resourceType}:${hint.packageDefinitionRef.resourceId}:${hint.variantRef.resourceId}`;

/**
 * The Product as an address target of the application of one Tenant, or none when it belongs to another Tenant: an
 * application is never asked about a Product it does not own. A match's hint is carried as a hint and nothing more.
 */
export const linkTargetOfProduct = (
  tenantId: string,
  productRef: DiscoveryProductHit['identity']['productRef'],
  targetHint?: DiscoveryProductHit['targetHint'],
): Option.Option<LinkTarget> => {
  if (productRef.tenantId !== tenantId) {
    return Option.none();
  }
  return decodeTarget({ kind: 'PRODUCT', productId: productRef.resourceId }).pipe(
    Option.map((target) => {
      const reference = encodeTargetReference(target);
      return targetHint === undefined ? { reference, target } : { hint: hintText(targetHint), reference, target };
    }),
  );
};

/**
 * The exact Variant of a Product as an address target of the application of one Tenant, or none when either belongs to
 * another Tenant. It is the exact deep link of that Variant, which is a different ask from the Product with a hint: the
 * application keeps the Variant or says why it cannot.
 */
export const linkTargetOfVariant = (
  tenantId: string,
  productRef: DiscoveryProductHit['identity']['productRef'],
  variantRef: Extract<NonNullable<DiscoveryProductHit['targetHint']>, { readonly kind: 'variant' }>['variantRef'],
): Option.Option<LinkTarget> => {
  if (productRef.tenantId !== tenantId || variantRef.tenantId !== tenantId) {
    return Option.none();
  }
  return decodeTarget({ kind: 'VARIANT', productId: productRef.resourceId, variantId: variantRef.resourceId }).pipe(
    Option.map((target) => ({ reference: encodeTargetReference(target), target })),
  );
};

export const linkTargetOfCategory = (
  tenantId: string,
  categoryRef: CommerceSearchCategoryHit['identity']['categoryRef'],
): Option.Option<LinkTarget> => {
  if (categoryRef.tenantId !== tenantId) {
    return Option.none();
  }
  return decodeTarget({ categoryId: categoryRef.resourceId, kind: 'PRODUCT_CATEGORY' }).pipe(
    Option.map((target) => ({ reference: encodeTargetReference(target), target })),
  );
};

const isForTarget = (
  asked: ConsumerTarget,
  answered: ConsumerLookupResult & { readonly outcome: 'RESOLVED' },
): boolean =>
  Match.value(asked).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTENT: () => false,
      HOMEPAGE: () => false,
      PRODUCT: ({ productId }) =>
        answered.kind === 'CANONICAL' &&
        answered.target.kind === 'PRODUCT' &&
        answered.target.productRef.resourceId === productId,
      PRODUCT_CATEGORY: ({ categoryId }) =>
        answered.kind === 'CANONICAL' &&
        answered.target.kind === 'PRODUCT_CATEGORY' &&
        answered.target.categoryRef.resourceId === categoryId,
      VARIANT: ({ productId, variantId }) =>
        answered.kind === 'DEEP_LINK' &&
        answered.target.kind === 'PRODUCT' &&
        answered.target.productRef.resourceId === productId &&
        answered.selection?.variantRef.resourceId === variantId,
    }),
  );

/** What the application can decide about a Product or Category. The Content reasons are never asked, so never settled here. */
const NO_ROUTE_REASONS: ReadonlySet<string> = new Set(['LANGUAGE_MISSING', 'NOT_FOUND', 'NOT_PUBLISHED', 'RETIRED']);

/**
 * What a visitor is told of one answer of the application. A link only for an answer that is for the very target asked
 * (a Product ask is answered by the page's canonical, an exact Variant ask by the deep link that keeps that Variant: one
 * never stands in for the other); a target the application has no address for is `NO_ROUTE`, one reason for every
 * cause; everything that is not a decision (an owner that could not answer, an undecided owner, a conflict, a capability
 * the owners do not offer yet, a rate limit, an address Search cannot carry) is temporarily unavailable. The hint outcome
 * is relayed only for a hint that was asked.
 */
export const linkOfLookup = (asked: LinkTarget, answer: ConsumerLookupResult): StorefrontSearchLink => {
  if (answer.outcome === 'RESOLVED') {
    if (!isForTarget(asked.target, answer)) {
      return TEMPORARILY_UNAVAILABLE;
    }
    const { navigationHint, url } = answer;
    if (asked.hint === undefined || navigationHint === undefined) {
      return checkedLink({ state: 'available', url });
    }
    return checkedLink({
      navigationHint: navigationHint === 'APPLIED' ? 'applied' : 'not_applied',
      state: 'available',
      url,
    });
  }
  return NO_ROUTE_REASONS.has(answer.reason) ? NO_ROUTE : TEMPORARILY_UNAVAILABLE;
};
