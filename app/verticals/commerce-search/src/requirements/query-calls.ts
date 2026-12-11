import { decideGuestDiscoveryNowOperation } from '@app/assortment-contracts/decide-guest-discovery-now';
import { verifyGuestDiscoveryCoverageOperation } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import { publicCategorySearchOperation } from '@app/catalog-selection-contracts/public-category-search';
import { guestStorefrontDiscoveryContextOperation } from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { publishedContentSearchOperation } from '@app/content-contracts/published-content-search';
import type { OntosOperationRequirementSchema } from '@app/core-runtime';
import { declaredCall } from '@app/core-runtime/sdk';

type GroupQueryEntrypointKey = `commerce.search.api.${'storefront-search' | 'storefront-search-suggestions'}`;
type DiscoveryQueryEntrypointKey = 'commerce.search.api.storefront-product-search' | GroupQueryEntrypointKey;

export const discoveryQueryCalls = (entrypointKey: DiscoveryQueryEntrypointKey) => ({
  coverage: declaredCall(
    verifyGuestDiscoveryCoverageOperation,
    `${entrypointKey}.requirement.verify-guest-discovery-coverage`,
  ),
  decideNow: declaredCall(decideGuestDiscoveryNowOperation, `${entrypointKey}.requirement.decide-guest-discovery-now`),
  guest: declaredCall(guestStorefrontDiscoveryContextOperation, `${entrypointKey}.requirement.guest-discovery-context`),
});

export type DiscoveryQueryCallSet = ReturnType<typeof discoveryQueryCalls>;

/** Full Search and suggestions also ask the Category and Content owners for their public matches. */
export const discoveryGroupCalls = (entrypointKey: GroupQueryEntrypointKey) => ({
  ...discoveryQueryCalls(entrypointKey),
  categories: declaredCall(publicCategorySearchOperation, `${entrypointKey}.requirement.public-category-search`),
  content: declaredCall(publishedContentSearchOperation, `${entrypointKey}.requirement.published-content-search`),
});

export type DiscoveryGroupCallSet = ReturnType<typeof discoveryGroupCalls>;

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

export const discoveryGroupRequirements = (entrypointKey: GroupQueryEntrypointKey) => {
  const calls = discoveryGroupCalls(entrypointKey);
  return [
    ...discoveryQueryRequirements(entrypointKey),
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.public-category-search-required',
      entrypointKey,
      evidence: ['commerce.catalog.evidence.public-category-search-current'],
      key: calls.categories.requirementKey,
      provider: calls.categories.operation.provider,
    },
    {
      callers: storefrontCaller,
      condition: 'commerce.search.condition.published-content-search-required',
      entrypointKey,
      evidence: ['commerce.content.evidence.published-content-search-current'],
      key: calls.content.requirementKey,
      provider: calls.content.operation.provider,
    },
  ] as const satisfies readonly (typeof OntosOperationRequirementSchema.Type)[];
};
