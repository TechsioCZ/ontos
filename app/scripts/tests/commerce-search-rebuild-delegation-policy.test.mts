import { decodeOntosModuleDeploymentContract, extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { expect, it } from 'effect-rstest';

import {
  gatewayRegisteredOperationContractAllows,
  gatewayRegisteredWorkerOperationContractAllows,
} from '../../apps/shell-super-app/api/auth/gateway-delegation-policy.ts';
import type { GatewayConditionalWorkerWitness } from '../../apps/shell-super-app/api/auth/gateway-delegation-policy.ts';
import { withRegisteredWorkloadCalls } from '../../apps/shell-super-app/api/auth/gateway-registered-workload-calls.ts';
import { catalogRegistration } from '../../verticals/catalog/vertical.registration.ts';
import {
  productTitleCatalogDetailCall,
  productTitleCatalogInventoryCall,
} from '../../verticals/commerce-search/src/services/product-title-catalog-source.ts';
import { commerceSearchManifest } from '../../verticals/commerce-search/vertical.manifest.ts';
import { commerceSearchRegistration } from '../../verticals/commerce-search/vertical.registration.ts';

const operationSurface = (
  operationContracts: ReturnType<typeof extractVerticalRuntimeSafeDescriptors>['operationContracts'],
) => ({
  api: [...Map.groupBy(operationContracts, ({ apiKey }) => apiKey)].map(([key, operations]) => ({
    key,
    operationKeys: operations.map(({ operationKey }) => operationKey),
  })),
  operationContracts,
});

it('bounds worker delegation to the two exact published Catalog reads, without an intrinsic dependency', () => {
  const search = extractVerticalRuntimeSafeDescriptors(commerceSearchRegistration);
  const catalog = extractVerticalRuntimeSafeDescriptors(catalogRegistration);
  const searchBase = makeModuleContractFixture({
    appId: 'commerce-search',
    moduleId: search.moduleId,
    originatorActions: commerceSearchManifest.originatorActions,
    outboxSubscriptions: search.outboxSubscriptions,
  });
  const catalogBase = makeModuleContractFixture({ appId: 'catalog', moduleId: catalog.moduleId });
  const source = decodeOntosModuleDeploymentContract({
    ...searchBase,
    manifest: {
      ...searchBase.manifest,
      publicSurface: {
        ...searchBase.manifest.publicSurface,
        ...operationSurface(search.operationContracts),
        actions: search.actions,
      },
      registeredWorkloadCalls: commerceSearchManifest.registeredWorkloadCalls,
      requirements: search.requirements,
    },
  });
  const destination = decodeOntosModuleDeploymentContract({
    ...catalogBase,
    manifest: {
      ...catalogBase.manifest,
      publicSurface: { ...catalogBase.manifest.publicSurface, ...operationSurface(catalog.operationContracts) },
    },
  });
  const revision = 'search-rebuild-contract-test';
  const { registeredWorkloads } = withRegisteredWorkloadCalls(
    {
      compositionRevision: revision,
      sourceAppId: source.deployment.appId,
      sourceBuildMarker: source.deployment.buildMarker,
    },
    { composition: { revision }, contracts: [source, destination] },
  );
  expect(registeredWorkloads).toHaveLength(2);
  const [deliveryContract] = source.runtime.outboxSubscriptions;
  if (deliveryContract === undefined || registeredWorkloads === undefined) {
    throw new Error('Search must publish its projection worker and finite workload calls');
  }
  const calls = [productTitleCatalogInventoryCall, productTitleCatalogDetailCall];
  for (const call of calls) {
    const rule = registeredWorkloads.find(({ declarationKey }) => declarationKey === call.declarationKey);
    if (rule === undefined) {
      throw new Error('Catalog did not publish the exact Search workload receiver');
    }
    const witness = { ...deliveryContract, requirementKey: call.operationRequirementKey };
    const scope: Pick<TrustedPrincipalContext, 'legalEntityId'> = {};
    const admitted = (candidate: GatewayConditionalWorkerWitness, receiverRule = rule) =>
      gatewayRegisteredWorkerOperationContractAllows(source, destination, receiverRule, scope.legalEntityId, candidate);
    expect(gatewayRegisteredOperationContractAllows(source, destination, rule, scope.legalEntityId)).toBe(false);
    expect(admitted(witness)).toBe(true);
    expect(admitted({ ...witness, requirementKey: 'commerce.search.requirement.missing' })).toBe(false);
    expect(admitted({ ...witness, workerKey: 'commerce.search.other-worker' })).toBe(false);
    const siblingRule = registeredWorkloads.find(({ declarationKey }) => declarationKey !== call.declarationKey);
    if (siblingRule === undefined) {
      throw new Error('Missing second Catalog receiver');
    }
    expect(admitted(witness, siblingRule)).toBe(false);
  }
});
