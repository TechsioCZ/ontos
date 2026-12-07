import { verifyGuestDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import { catalogSearchCurrentnessOperation } from '@app/catalog-selection-contracts/catalog-search-currentness';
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
  currentness: declaredCall(
    catalogSearchCurrentnessOperation,
    `${entrypointKey}.requirement.catalog-search-currentness`,
  ),
  guest: declaredCall(guestStorefrontDiscoveryContextOperation, `${entrypointKey}.requirement.guest-discovery-context`),
});

export type DiscoveryQueryCallSet = ReturnType<typeof discoveryQueryCalls>;

export const discoveryQueryRequirements = (entrypointKey: DiscoveryQueryEntrypointKey) => {
  const calls = discoveryQueryCalls(entrypointKey);
  return [
    {
      callers: [{ kind: 'person', legalEntityScope: 'subject' }],
      condition: 'commerce.search.condition.verify-guest-discovery-coverage-required',
      entrypointKey,
      evidence: ['commerce.assortment.evidence.guest-discovery-coverage-current'],
      key: calls.coverage.requirementKey,
      provider: calls.coverage.operation.provider,
    },
    {
      callers: [{ kind: 'person', legalEntityScope: 'tenant' }],
      condition: 'commerce.search.condition.catalog-search-currentness-required',
      entrypointKey,
      evidence: ['commerce.catalog.evidence.catalog-search-currentness'],
      key: calls.currentness.requirementKey,
      provider: calls.currentness.operation.provider,
    },
    {
      callers: [{ kind: 'person', legalEntityScope: 'subject' }],
      condition: 'commerce.search.condition.guest-discovery-context-required',
      entrypointKey,
      evidence: ['commerce.customer-context.evidence.guest-storefront-discovery-context-current'],
      key: calls.guest.requirementKey,
      provider: calls.guest.operation.provider,
    },
  ] as const satisfies readonly (typeof OntosOperationRequirementSchema.Type)[];
};
