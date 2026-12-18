import { decideGuestDiscoveryNowOperation } from '@app/assortment-contracts/decide-guest-discovery-now';
import { discoveryDisclosureOperation } from '@app/assortment-contracts/discovery-disclosure';
import { verifyCounterpartyDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-counterparty-discovery-coverage';
import { verifyGuestDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import { catalogRetailSearchPricingOperation } from '@app/catalog-selection-contracts/catalog-retail-search-pricing';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { signedInStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/signed-in-storefront-discovery-context';
import type { OntosOperationRequirementSchema } from '@app/core-runtime';
import { declaredCall } from '@app/core-runtime/sdk';

type DiscoveryQueryEntrypointKey = `commerce.search.api.${
  | 'guest-preview'
  | 'storefront-product-search'
  | 'storefront-search'
  | 'storefront-search-suggestions'}`;

const listingKey = 'commerce.search.api.storefront-product-search';
export const retailQueryCalls = {
  catalogPricing: declaredCall(
    catalogRetailSearchPricingOperation,
    `${listingKey}.requirement.catalog-retail-search-pricing`,
  ),
  disclosure: declaredCall(discoveryDisclosureOperation, `${listingKey}.requirement.signed-in-discovery-disclosure`),
  signedIn: declaredCall(
    signedInStorefrontDiscoveryContextOperation,
    `${listingKey}.requirement.signed-in-discovery-context`,
  ),
};

const guestQueryCalls = (entrypointKey: DiscoveryQueryEntrypointKey) => ({
  coverage: declaredCall(
    verifyGuestDiscoveryCoverageOperation,
    `${entrypointKey}.requirement.verify-guest-discovery-coverage`,
  ),
  decideNow: declaredCall(decideGuestDiscoveryNowOperation, `${entrypointKey}.requirement.decide-guest-discovery-now`),
  guest: declaredCall(guestStorefrontDiscoveryContextOperation, `${entrypointKey}.requirement.guest-discovery-context`),
});

/**
 * A business buyer's calls: Customer Context admits the person for one company on every request, and Assortment
 * verifies each page against that company's own seal. The listing's admission is the one its Retail path declares.
 */
const companyQueryCalls = (entrypointKey: DiscoveryQueryEntrypointKey) => ({
  companyCoverage: declaredCall(
    verifyCounterpartyDiscoveryCoverageOperation,
    `${entrypointKey}.requirement.verify-counterparty-discovery-coverage`,
  ),
  signedIn: declaredCall(
    signedInStorefrontDiscoveryContextOperation,
    `${entrypointKey}.requirement.signed-in-discovery-context`,
  ),
});

export type DiscoveryQueryCallSet = ReturnType<typeof guestQueryCalls> & ReturnType<typeof companyQueryCalls>;

/** The staff Guest preview serves no business buyer: it declares the Guest calls only. */
export function discoveryQueryCalls(
  entrypointKey: 'commerce.search.api.guest-preview',
): ReturnType<typeof guestQueryCalls>;
export function discoveryQueryCalls(entrypointKey: typeof listingKey): DiscoveryQueryCallSet & typeof retailQueryCalls;
export function discoveryQueryCalls(entrypointKey: DiscoveryQueryEntrypointKey): DiscoveryQueryCallSet;
export function discoveryQueryCalls(entrypointKey: DiscoveryQueryEntrypointKey) {
  if (entrypointKey === 'commerce.search.api.guest-preview') {
    return guestQueryCalls(entrypointKey);
  }
  const calls = { ...guestQueryCalls(entrypointKey), ...companyQueryCalls(entrypointKey) };
  return entrypointKey === listingKey ? { ...calls, ...retailQueryCalls } : calls;
}

const storefrontCaller = [{ kind: 'person', legalEntityScope: 'subject' }] as const;

const retailRequirements = [
  {
    callers: storefrontCaller,
    condition: 'commerce.search.condition.signed-in-listing',
    entrypointKey: listingKey,
    evidence: ['commerce.customer-context.evidence.discovery.signed-in-selection-current'],
    key: retailQueryCalls.signedIn.requirementKey,
    provider: retailQueryCalls.signedIn.operation.provider,
  },
  {
    callers: storefrontCaller,
    condition: 'commerce.search.condition.signed-in-listing-disclosure',
    entrypointKey: listingKey,
    evidence: ['commerce.assortment.evidence.signed-in-discovery-disclosure-current'],
    key: retailQueryCalls.disclosure.requirementKey,
    provider: retailQueryCalls.disclosure.operation.provider,
  },
  {
    callers: storefrontCaller,
    condition: 'commerce.search.condition.signed-in-listing-pricing',
    entrypointKey: listingKey,
    evidence: ['commerce.catalog.evidence.retail-search-pricing-current'],
    key: retailQueryCalls.catalogPricing.requirementKey,
    provider: retailQueryCalls.catalogPricing.operation.provider,
  },
] as const satisfies readonly (typeof OntosOperationRequirementSchema.Type)[];

/**
 * A storefront read serves business buyers; the staff Guest preview never does. The listing already requires the
 * signed-in admission for its Retail path, the other storefront reads add it for companies.
 */
const companyRequirements = (entrypointKey: DiscoveryQueryEntrypointKey) => {
  const calls = companyQueryCalls(entrypointKey);
  const coverage = {
    callers: storefrontCaller,
    condition: 'commerce.search.condition.verify-counterparty-discovery-coverage-required',
    entrypointKey,
    evidence: ['commerce.assortment.evidence.counterparty-discovery-coverage-current'],
    key: calls.companyCoverage.requirementKey,
    provider: calls.companyCoverage.operation.provider,
  } as const;
  if (entrypointKey === 'commerce.search.api.guest-preview') {
    return [];
  }
  return entrypointKey === listingKey
    ? [coverage]
    : [
        coverage,
        {
          callers: storefrontCaller,
          condition: 'commerce.search.condition.signed-in-company-discovery',
          entrypointKey,
          evidence: ['commerce.customer-context.evidence.discovery.signed-in-selection-current'],
          key: calls.signedIn.requirementKey,
          provider: calls.signedIn.operation.provider,
        } as const,
      ];
};

export const discoveryQueryRequirements = (entrypointKey: DiscoveryQueryEntrypointKey) => {
  const calls = guestQueryCalls(entrypointKey);
  return [
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.verify-guest-discovery-coverage-required',
      entrypointKey,
      evidence: ['commerce.assortment.evidence.guest-discovery-coverage-current'],
      key: calls.coverage.requirementKey,
      provider: calls.coverage.operation.provider,
    },
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.decide-guest-discovery-now-required',
      entrypointKey,
      evidence: ['commerce.assortment.evidence.guest-discovery-decision-current'],
      key: calls.decideNow.requirementKey,
      provider: calls.decideNow.operation.provider,
    },
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.guest-discovery-context-required',
      entrypointKey,
      evidence: ['commerce.customer-context.evidence.guest-storefront-discovery-context-current'],
      key: calls.guest.requirementKey,
      provider: calls.guest.operation.provider,
    },
    ...(entrypointKey === listingKey ? retailRequirements : []),
    ...companyRequirements(entrypointKey),
  ] as const satisfies readonly (typeof OntosOperationRequirementSchema.Type)[];
};
