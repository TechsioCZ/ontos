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
const fullSearchKey = 'commerce.search.api.storefront-search';

/** Only a listing prices: the signed-in Retail shopper's own one-unit prices, never on another storefront read. */
export const retailPricingCall = {
  catalogPricing: declaredCall(
    catalogRetailSearchPricingOperation,
    `${listingKey}.requirement.catalog-retail-search-pricing`,
  ),
};

/** A storefront read that answers stock names each listed Product's Variants and Units from Catalog's roster. */
const stockRosterCall = (entrypointKey: typeof listingKey | typeof fullSearchKey) => ({
  stockRoster: declaredCall(catalogRetailSearchPricingOperation, `${entrypointKey}.requirement.catalog-stock-roster`),
});

const guestQueryCalls = (entrypointKey: DiscoveryQueryEntrypointKey) => ({
  coverage: declaredCall(
    verifyGuestDiscoveryCoverageOperation,
    `${entrypointKey}.requirement.verify-guest-discovery-coverage`,
  ),
  decideNow: declaredCall(decideGuestDiscoveryNowOperation, `${entrypointKey}.requirement.decide-guest-discovery-now`),
  guest: declaredCall(guestStorefrontDiscoveryContextOperation, `${entrypointKey}.requirement.guest-discovery-context`),
});

/**
 * A signed-in shopper's calls on every storefront read: Customer Context admits the person on every request, for a
 * Retail profile or for one company. Assortment then discloses each Product of the lane for the Retail shopper, or
 * verifies each page against the company's own seal.
 */
const signedInQueryCalls = (entrypointKey: DiscoveryQueryEntrypointKey) => ({
  companyCoverage: declaredCall(
    verifyCounterpartyDiscoveryCoverageOperation,
    `${entrypointKey}.requirement.verify-counterparty-discovery-coverage`,
  ),
  disclosure: declaredCall(discoveryDisclosureOperation, `${entrypointKey}.requirement.signed-in-discovery-disclosure`),
  signedIn: declaredCall(
    signedInStorefrontDiscoveryContextOperation,
    `${entrypointKey}.requirement.signed-in-discovery-context`,
  ),
});

export type DiscoveryQueryCallSet = ReturnType<typeof guestQueryCalls> & ReturnType<typeof signedInQueryCalls>;

/** Every preview and storefront discovery read declares both the Guest and the signed-in owner calls. */
export function discoveryQueryCalls(
  entrypointKey: typeof fullSearchKey,
): DiscoveryQueryCallSet & ReturnType<typeof stockRosterCall>;
export function discoveryQueryCalls(
  entrypointKey: typeof listingKey,
): DiscoveryQueryCallSet & typeof retailPricingCall & ReturnType<typeof stockRosterCall>;
export function discoveryQueryCalls(entrypointKey: DiscoveryQueryEntrypointKey): DiscoveryQueryCallSet;
export function discoveryQueryCalls(entrypointKey: DiscoveryQueryEntrypointKey) {
  const calls = { ...guestQueryCalls(entrypointKey), ...signedInQueryCalls(entrypointKey) };
  if (entrypointKey === listingKey) {
    return { ...calls, ...retailPricingCall, ...stockRosterCall(entrypointKey) };
  }
  return entrypointKey === fullSearchKey ? { ...calls, ...stockRosterCall(entrypointKey) } : calls;
}

const storefrontCaller = [{ kind: 'person', legalEntityScope: 'subject' }] as const;

/** Preview and every storefront read serve signed-in Retail shoppers and business buyers through the same owners. */
const signedInRequirements = (entrypointKey: DiscoveryQueryEntrypointKey) => {
  const calls = signedInQueryCalls(entrypointKey);
  const requirements = [
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.verify-counterparty-discovery-coverage-required',
      entrypointKey,
      evidence: ['commerce.assortment.evidence.counterparty-discovery-coverage-current'],
      key: calls.companyCoverage.requirementKey,
      provider: calls.companyCoverage.operation.provider,
    },
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.signed-in-discovery-disclosure',
      entrypointKey,
      evidence: ['commerce.assortment.evidence.signed-in-discovery-disclosure-current'],
      key: calls.disclosure.requirementKey,
      provider: calls.disclosure.operation.provider,
    },
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.signed-in-discovery',
      entrypointKey,
      evidence: ['commerce.customer-context.evidence.discovery.signed-in-selection-current'],
      key: calls.signedIn.requirementKey,
      provider: calls.signedIn.operation.provider,
    },
  ] as const;
  return entrypointKey === listingKey
    ? [
        ...requirements,
        {
          callers: storefrontCaller,
          condition: 'commerce.search.condition.signed-in-listing-pricing',
          entrypointKey,
          evidence: ['commerce.catalog.evidence.retail-search-pricing-current'],
          key: retailPricingCall.catalogPricing.requirementKey,
          provider: retailPricingCall.catalogPricing.operation.provider,
        } as const,
      ]
    : requirements;
};

/** Guests and signed-in Retail shoppers alike; stock is never asked on B2B, and the staff preview never asks it. */
const stockRosterRequirements = (entrypointKey: DiscoveryQueryEntrypointKey) => {
  if (entrypointKey !== listingKey && entrypointKey !== fullSearchKey) {
    return [];
  }
  const { stockRoster } = stockRosterCall(entrypointKey);
  return [
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.storefront-stock-roster',
      entrypointKey,
      evidence: ['commerce.catalog.evidence.retail-search-pricing-current'],
      key: stockRoster.requirementKey,
      provider: stockRoster.operation.provider,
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
    ...signedInRequirements(entrypointKey),
    ...stockRosterRequirements(entrypointKey),
  ] as const satisfies readonly (typeof OntosOperationRequirementSchema.Type)[];
};
