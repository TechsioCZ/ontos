import { b2bProjectionMarketTupleOperation } from '@app/commerce-market-catalog/api/b2b-projection-market-tuple';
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

export const b2bProjectionBasisEntrypoint = 'commerce.customer-context.api.b2b-discovery-slice-basis';

/**
 * The B2B basis asks the Storefront Registry under its own requirement: the same registered workload call as the Guest
 * basis, answered for the B2B Channel.
 */
export const b2bProjectionRegistryCall = {
  ...guestProjectionRegistryCall,
  operationRequirementKey: 'commerce.customer-context.requirement.b2b-projection-storefront',
} as const;

/**
 * The B2B basis asks Market Catalog for the exact B2B tuple through Market's B2B read, a declaration of its own: the
 * Guest basis can never obtain B2B Market facts, and the B2B basis never obtains Guest ones.
 */
export const b2bProjectionMarketCall = {
  audience: 'commerce-market-catalog',
  declarationKey: 'commerce.market-catalog.b2b-projection-market-tuple.read',
  evidence: 'commerce.market-catalog.evidence.b2b-projection-market-tuple',
  legalEntityScope: 'required',
  operationRequirementKey: 'commerce.customer-context.requirement.b2b-projection-market-tuple',
  provider: b2bProjectionMarketTupleOperation.provider,
} as const;

const b2bCalls = [b2bProjectionRegistryCall, b2bProjectionMarketCall];

export const b2bProjectionOperationRequirements = b2bCalls.map((call) => ({
  callers: [
    { declarationKey: call.declarationKey, kind: 'registered', legalEntityScope: 'subject', pinPrincipal: false },
  ],
  condition: 'commerce.customer-context.condition.b2b-discovery-slice-basis-required',
  entrypointKey: b2bProjectionBasisEntrypoint,
  evidence: [call.evidence],
  key: call.operationRequirementKey,
  provider: call.provider,
})) satisfies readonly (typeof OntosOperationRequirementSchema.Encoded)[];

/**
 * The B2B basis's Market call, registered for each discovery build source. Its Registry call is the Guest basis's
 * registration, answered for the B2B Channel.
 */
export const b2bProjectionWorkloadCalls = Object.values(guestProjectionSourceWorkloads).map((sourceWorkloadKey) => ({
  audience: b2bProjectionMarketCall.audience,
  declarationKey: b2bProjectionMarketCall.declarationKey,
  entrypointKey: b2bProjectionMarketCall.provider.entrypointKey,
  jobKey: guestProjectionJobKey,
  legalEntityScope: b2bProjectionMarketCall.legalEntityScope,
  schemaVersion: b2bProjectionMarketCall.provider.schemaVersion,
  sourceWorkloadKey,
  workloadKey,
})) satisfies readonly OntosRegisteredWorkloadCallInput[];
