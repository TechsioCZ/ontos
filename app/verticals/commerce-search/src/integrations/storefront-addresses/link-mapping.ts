import type { DiscoveryProductHit } from '@app/commerce-search-contracts/domain/discovery-result';
import type {
  CommerceSearchCategoryHit,
  CommerceSearchContentHit,
} from '@app/commerce-search-contracts/domain/identity';
import type { StorefrontSearchLink } from '@app/commerce-search-contracts/domain/storefront-link';
import { StorefrontSearchLinkSchema } from '@app/commerce-search-contracts/domain/storefront-link';
import { ContentLanguageSchema } from '@app/content-contracts/language';
import { ConsumerTargetSchema, encodeTargetReference } from '@app/storefront-url-contracts/consumer';
import type { ConsumerLookupResult, ConsumerTarget } from '@app/storefront-url-contracts/consumer';
import { Match, Option, Schema } from 'effect';

const decodeTarget = Schema.decodeUnknownOption(ConsumerTargetSchema);
const isStorefrontSearchLink = Schema.is(StorefrontSearchLinkSchema);

export interface LinkTarget {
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

export const linkTargetOfProduct = (
  tenantId: string,
  productRef: DiscoveryProductHit['identity']['productRef'],
): Option.Option<LinkTarget> => {
  if (productRef.tenantId !== tenantId) {
    return Option.none();
  }
  return decodeTarget({ kind: 'PRODUCT', productId: productRef.resourceId }).pipe(
    Option.map((target) => ({ reference: encodeTargetReference(target), target })),
  );
};

export const linkTargetOfVariant = (
  tenantId: string,
  productRef: DiscoveryProductHit['identity']['productRef'],
  variantRef: Extract<NonNullable<DiscoveryProductHit['exactTarget']>, { readonly kind: 'variant' }>['variantRef'],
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

const isCanonicalLanguage = Schema.is(ContentLanguageSchema);

export const linkTargetOfContent = (
  tenantId: string,
  language: string | undefined,
  { identity }: CommerceSearchContentHit,
): Option.Option<LinkTarget> => {
  const { contentRef, pageUse, publicationScope } = identity;
  if (
    publicationScope !== 'TENANT' ||
    'subject' in identity ||
    contentRef.moduleId !== 'commerce.content' ||
    contentRef.resourceType !== 'commerce.content.content' ||
    contentRef.tenantId !== tenantId ||
    identity.language !== language ||
    !isCanonicalLanguage(language)
  ) {
    return Option.none();
  }
  return decodeTarget({
    contentId: contentRef.resourceId,
    kind: 'CONTENT',
    scope: { kind: publicationScope },
    useKey: pageUse,
  }).pipe(Option.map((target) => ({ reference: encodeTargetReference(target), target })));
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
 * the owners do not offer yet, a rate limit, an address Search cannot carry) is temporarily unavailable.
 */
export const linkOfLookup = (asked: LinkTarget, answer: ConsumerLookupResult): StorefrontSearchLink => {
  if (answer.outcome === 'RESOLVED') {
    if (!isForTarget(asked.target, answer)) {
      return TEMPORARILY_UNAVAILABLE;
    }
    return checkedLink({ state: 'available', url: answer.url });
  }
  return NO_ROUTE_REASONS.has(answer.reason) ? NO_ROUTE : TEMPORARILY_UNAVAILABLE;
};
