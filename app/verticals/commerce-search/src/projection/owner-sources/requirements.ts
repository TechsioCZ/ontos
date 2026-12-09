import { sealGuestDiscoveryCoverageOperation } from '@app/assortment-contracts/seal-guest-discovery-coverage';
import { catalogSearchSourceOperation } from '@app/catalog-selection-contracts/catalog-search-source';
import { guestDiscoverySliceBasisOperation } from '@app/commerce-customer-context-contracts/guest-discovery-slice-basis';
import { registerSystemWorkload } from '@app/core-runtime';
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

/**
 * The Tenant's system Principal the projection worker runs as: the Shell admits the worker's discovery build calls
 * only for the system Principal enrolled for this job and bound to its workloads.
 */
export const discoveryProjectionSystemWorkload = registerSystemWorkload({ jobKey: workerKey });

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
