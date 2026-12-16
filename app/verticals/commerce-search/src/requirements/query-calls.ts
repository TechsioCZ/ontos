import { decideGuestDiscoveryNowOperation } from '@app/assortment-contracts/decide-guest-discovery-now';
import { discoveryDisclosureOperation } from '@app/assortment-contracts/discovery-disclosure';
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

export type DiscoveryQueryCallSet = ReturnType<typeof guestQueryCalls>;

export function discoveryQueryCalls(entrypointKey: typeof listingKey): DiscoveryQueryCallSet & typeof retailQueryCalls;
export function discoveryQueryCalls(entrypointKey: DiscoveryQueryEntrypointKey): DiscoveryQueryCallSet;
export function discoveryQueryCalls(entrypointKey: DiscoveryQueryEntrypointKey) {
  const calls = guestQueryCalls(entrypointKey);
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
  ] as const satisfies readonly (typeof OntosOperationRequirementSchema.Type)[];
};
