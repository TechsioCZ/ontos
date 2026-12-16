import { sealGuestDiscoveryCoverageOperation } from '@app/assortment-contracts/seal-guest-discovery-coverage';
import { catalogSearchPricingOperation } from '@app/catalog-selection-contracts/catalog-search-pricing';
import { catalogSearchSelectionsOperation } from '@app/catalog-selection-contracts/catalog-search-selections';
import { catalogSearchSourceOperation } from '@app/catalog-selection-contracts/catalog-search-source';
import { guestDiscoverySliceBasisOperation } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import type { OntosOperationRequirementSchema, OntosRegisteredWorkloadCallInput } from '@app/core-runtime';

import { discoveryProjectionWorker } from '../run/registration.ts';

export const discoveryBuildDestinations = {
  catalog: {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.catalog-search-source.read',
    evidence: 'commerce.catalog.evidence.catalog-search-source',
    operationRequirementKey: 'commerce.search.requirement.catalog-search-source',
    provider: catalogSearchSourceOperation.provider,
  },
  catalogPricing: {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.catalog-search-pricing.read',
    evidence: 'commerce.catalog.evidence.catalog-search-pricing',
    operationRequirementKey: 'commerce.search.requirement.catalog-search-pricing',
    provider: catalogSearchPricingOperation.provider,
  },
  catalogSelections: {
    audience: 'catalog',
    declarationKey: 'commerce.catalog.catalog-search-selections.read',
    evidence: 'commerce.catalog.evidence.catalog-search-selections',
    operationRequirementKey: 'commerce.search.requirement.catalog-search-selections',
    provider: catalogSearchSelectionsOperation.provider,
  },
  coverage: {
    audience: 'assortment',
    declarationKey: 'commerce.assortment.seal-guest-discovery-coverage.read',
    evidence: 'commerce.assortment.evidence.seal-guest-discovery-coverage',
    operationRequirementKey: 'commerce.search.requirement.seal-guest-discovery-coverage',
    provider: sealGuestDiscoveryCoverageOperation.provider,
  },
  sliceBasis: {
    audience: 'commerce-customer-context',
    declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
    evidence: 'commerce.customer-context.evidence.guest-discovery-slice-basis',
    operationRequirementKey: 'commerce.search.requirement.guest-discovery-slice-basis',
    provider: guestDiscoverySliceBasisOperation.provider,
  },
} as const;

const destinations = Object.values(discoveryBuildDestinations);
const { workerKey } = discoveryProjectionWorker;

export const discoveryBuildWorkloadCalls = destinations.map(({ audience, declarationKey, provider }) => ({
  audience,
  declarationKey,
  entrypointKey: provider.entrypointKey,
  jobKey: workerKey,
  legalEntityScope: 'required' as const,
  schemaVersion: provider.schemaVersion,
  workerKey,
  workloadKey: 'commerce.search.discovery-projection',
})) satisfies readonly OntosRegisteredWorkloadCallInput[];

export const discoveryBuildOperationRequirements = destinations.map((call) => ({
  callers: [{ declarationKey: call.declarationKey, kind: 'workload' as const, legalEntityScope: 'subject' as const }],
  condition: 'commerce.search.condition.discovery-projection-required',
  entrypointKey: workerKey,
  evidence: [call.evidence],
  key: call.operationRequirementKey,
  provider: call.provider,
})) satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];
