import type { AssortmentBindingAudience } from '@app/assortment-contracts/policy-event-fields';
import type { AssortmentCatalogSelector, AssortmentCommercialScope } from './decision-contracts.ts';

/** Lower-case hyphenated UUID, the only spelling an owner identity is compared in. */
export const canonicalAssortmentOwnerIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export const isCanonicalAssortmentOwnerId = (id: string): boolean => canonicalAssortmentOwnerIdPattern.test(id);

export const assortmentChannels = ['B2C', 'B2B'] as const;
export const isCanonicalAssortmentChannelId = (id: string): boolean =>
  assortmentChannels.some((channel) => id === channel);

const catalogModule = 'commerce.catalog';

/** The identity spaces whose ids a Binding and a Rule selector store: only the id is kept, so these must be exact. */
export const ASSORTMENT_CANONICAL_REFERENCES = {
  category: { moduleId: catalogModule, resourceType: 'commerce.catalog.product-category' },
  channel: { moduleId: 'commerce.channel', resourceType: 'commerce.channel.channel' },
  counterparty: { moduleId: 'party.registry', resourceType: 'party.registry.counterparty' },
  market: { moduleId: 'commerce.market-catalog', resourceType: 'commerce.market-catalog.market' },
  packageOption: { moduleId: catalogModule, resourceType: 'commerce.catalog.package-definition' },
  product: { moduleId: catalogModule, resourceType: 'commerce.catalog.product' },
  retailProfile: {
    moduleId: 'commerce.customer-context',
    resourceType: 'commerce.customer-context.retail-customer-profile',
  },
  storefront: {
    moduleId: 'commerce.storefront-registry',
    resourceType: 'commerce.storefront-registry.storefront-application',
  },
  variant: { moduleId: catalogModule, resourceType: 'commerce.catalog.variant' },
} as const;

interface OwnerRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
}

const isRefOf = (
  ref: OwnerRef,
  space: keyof typeof ASSORTMENT_CANONICAL_REFERENCES,
  isId: (id: string) => boolean = isCanonicalAssortmentOwnerId,
): boolean =>
  ref.moduleId === ASSORTMENT_CANONICAL_REFERENCES[space].moduleId &&
  ref.resourceType === ASSORTMENT_CANONICAL_REFERENCES[space].resourceType &&
  isId(ref.resourceId);

/** Whether Channel, Market and Storefront name their owners' identities as every decision compares them. */
export const hasCanonicalAssortmentScopeReferences = ({
  channelRef,
  commerceMarketRef,
  storefrontRef,
}: AssortmentCommercialScope): boolean =>
  isRefOf(channelRef, 'channel', isCanonicalAssortmentChannelId) &&
  (commerceMarketRef === undefined || isRefOf(commerceMarketRef, 'market')) &&
  (storefrontRef === undefined || isRefOf(storefrontRef, 'storefront'));

/**
 * Whether a selector names its Catalog identity as every decision compares it. Catalog publishes no Package Option
 * reference identity, so a PACKAGE_OPTION selector, which no VISIBILITY rule may use, is not constrained here.
 */
export const hasCanonicalAssortmentSelectorReference = (selector: AssortmentCatalogSelector): boolean => {
  if (selector.kind === 'PRODUCT') {
    return isRefOf(selector.productRef, 'product');
  }
  if (selector.kind === 'CATEGORY') {
    return isRefOf(selector.categoryRef, 'category');
  }
  return selector.kind !== 'VARIANT' || isRefOf(selector.variantRef, 'variant');
};

export const canonicalRetailBindingProfileId = (
  audience: AssortmentBindingAudience,
  tenantId: string,
): string | undefined => {
  if (audience.kind !== 'SUBJECT' || audience.subject.kind !== 'RETAIL_CUSTOMER_PROFILE') {
    return undefined;
  }
  const { profileRef } = audience.subject;
  return profileRef.tenantId === tenantId && isRefOf(profileRef, 'retailProfile') ? profileRef.resourceId : undefined;
};

/**
 * The company a Binding is for, when it names one Counterparty of this Tenant in the canonical spelling every company
 * index and decision compares it in; otherwise none.
 */
type BindingCounterpartyRef = Extract<
  Extract<AssortmentBindingAudience, { readonly kind: 'SUBJECT' }>['subject'],
  { readonly kind: 'COUNTERPARTY' }
>['counterpartyRef'];

export const canonicalCounterpartyBindingRef = (
  audience: AssortmentBindingAudience,
  tenantId: string,
): BindingCounterpartyRef | undefined => {
  if (audience.kind !== 'SUBJECT' || audience.subject.kind !== 'COUNTERPARTY') {
    return undefined;
  }
  const { counterpartyRef } = audience.subject;
  return counterpartyRef.tenantId === tenantId && isRefOf(counterpartyRef, 'counterparty')
    ? counterpartyRef
    : undefined;
};

/**
 * The one Channel a Binding of this audience can serve: SHARED either, a Retail profile only B2C, a company only B2B.
 * Any other audience (a Customer Group, a reference in another spelling or Tenant) serves none provably.
 */
export const provableBindingChannel = (
  audience: AssortmentBindingAudience,
  channelId: string,
  tenantId: string,
): 'B2B' | 'B2C' | undefined => {
  if (audience.kind === 'SHARED') {
    return channelId === 'B2C' || channelId === 'B2B' ? channelId : undefined;
  }
  if (canonicalRetailBindingProfileId(audience, tenantId) !== undefined) {
    return channelId === 'B2C' ? 'B2C' : undefined;
  }
  return canonicalCounterpartyBindingRef(audience, tenantId) !== undefined && channelId === 'B2B' ? 'B2B' : undefined;
};
