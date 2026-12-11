import { decideGuestDiscoveryNowOperation } from '@app/assortment-contracts/decide-guest-discovery-now';
import { verifyGuestDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import type { OntosOperationRequirementSchema } from '@app/core-runtime';
import { declaredCall } from '@app/core-runtime/sdk';

type DiscoveryQueryEntrypointKey = `commerce.search.api.${
  | 'storefront-product-search'
  | 'storefront-search'
  | 'storefront-search-suggestions'}`;

export const discoveryQueryCalls = (entrypointKey: DiscoveryQueryEntrypointKey) => ({
  coverage: declaredCall(
    verifyGuestDiscoveryCoverageOperation,
    `${entrypointKey}.requirement.verify-guest-discovery-coverage`,
  ),
  decideNow: declaredCall(decideGuestDiscoveryNowOperation, `${entrypointKey}.requirement.decide-guest-discovery-now`),
  guest: declaredCall(guestStorefrontDiscoveryContextOperation, `${entrypointKey}.requirement.guest-discovery-context`),
});

export type DiscoveryQueryCallSet = ReturnType<typeof discoveryQueryCalls>;

const storefrontCaller = [{ kind: 'person', legalEntityScope: 'subject' }] as const;

export const discoveryQueryRequirements = (entrypointKey: DiscoveryQueryEntrypointKey) => {
  const calls = discoveryQueryCalls(entrypointKey);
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
  ] as const satisfies readonly (typeof OntosOperationRequirementSchema.Type)[];
};
