import { guestProjectionMarketTupleOperation } from '@app/commerce-market-catalog/api/guest-projection-market-tuple';
import type { OntosOperationRequirementSchema, OntosRegisteredWorkloadCallInput } from '@app/core-runtime';
import { currentStorefrontApplicationOperation } from '@app/storefront-registry-contracts/current-storefront-application';

export const guestProjectionBasisEntrypoint = 'commerce.customer-context.api.guest-discovery-slice-basis';
export const guestProjectionJobKey = 'commerce.search.run-search-projection-work';
export const guestProjectionSourceWorkloads = {
  assortment: 'commerce.assortment.discovery-build-facts',
  'commerce-search': 'commerce.search.discovery-projection',
} as const;

const workloadKey = 'commerce.customer-context.discovery-build-facts';

export const guestProjectionRegistryCall = {
  audience: 'storefront-registry',
  declarationKey: 'commerce.storefront-registry.storefront-application.read-current',
  evidence: 'commerce.storefront-registry.evidence.current-storefront-application',
  legalEntityScope: 'optional',
  operationRequirementKey: 'commerce.customer-context.requirement.guest-projection-storefront',
  provider: currentStorefrontApplicationOperation.provider,
} as const;

export const guestProjectionMarketCall = {
  audience: 'commerce-market-catalog',
  declarationKey: 'commerce.market-catalog.guest-projection-market-tuple.read',
  evidence: 'commerce.market-catalog.evidence.guest-projection-market-tuple',
  legalEntityScope: 'required',
  operationRequirementKey: 'commerce.customer-context.requirement.guest-projection-market-tuple',
  provider: guestProjectionMarketTupleOperation.provider,
} as const;

const calls = [guestProjectionRegistryCall, guestProjectionMarketCall];

export const guestProjectionWorkloadCalls = calls.flatMap((call) =>
  Object.values(guestProjectionSourceWorkloads).map((sourceWorkloadKey) => ({
    audience: call.audience,
    declarationKey: call.declarationKey,
    entrypointKey: call.provider.entrypointKey,
    jobKey: guestProjectionJobKey,
    legalEntityScope: call.legalEntityScope,
    schemaVersion: call.provider.schemaVersion,
    sourceWorkloadKey,
    workloadKey,
  })),
) satisfies readonly OntosRegisteredWorkloadCallInput[];

export const guestProjectionOperationRequirements = calls.map((call) => ({
  callers: [
    { declarationKey: call.declarationKey, kind: 'registered', legalEntityScope: 'subject', pinPrincipal: false },
  ],
  condition: 'commerce.customer-context.condition.guest-discovery-slice-basis-required',
  entrypointKey: guestProjectionBasisEntrypoint,
  evidence: [call.evidence],
  key: call.operationRequirementKey,
  provider: call.provider,
})) satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];
