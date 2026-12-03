import { ProductDetailRequestSchema } from '@app/catalog-selection-contracts/product-detail';
import { decodeOntosModuleDeploymentContract, extractVerticalRuntimeSafeDescriptors } from '@app/core-runtime';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { GatewayDelegationSourceError } from '@app/shared-contracts/gateway-context-server';
import { ConfigProvider, Effect, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  gatewayRegisteredOperationContractAllows,
  gatewayRegisteredWorkerOperationContractAllows,
} from '../../../../apps/shell-super-app/api/auth/gateway-delegation-policy.ts';
import type { GatewayConditionalWorkerWitness } from '../../../../apps/shell-super-app/api/auth/gateway-delegation-policy.ts';
import { withRegisteredWorkloadCalls } from '../../../../apps/shell-super-app/api/auth/gateway-registered-workload-calls.ts';
import { catalogRegistration } from '../../../catalog/vertical.registration.ts';
import {
  productTitleCatalogDetailCall,
  productTitleCatalogInventoryCall,
  productTitleCatalogSourceForWorker,
} from '../../src/services/product-title-catalog-source.ts';
import { commerceSearchManifest } from '../../vertical.manifest.ts';
import { commerceSearchRegistration } from '../../vertical.registration.ts';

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

// This object deliberately has no Core attestation or active worker execution lease.
it.effect('both Catalog source calls require the native worker lease before attempting HTTP', () =>
  Effect.gen(function* conditionalCatalogSource() {
    const [subscription] = extractVerticalRuntimeSafeDescriptors(commerceSearchRegistration).outboxSubscriptions;
    if (subscription === undefined) {
      throw new Error('Search worker subscription is missing');
    }
    const tenantId = '82000000-0000-4000-8000-000000000001';
    const catalog = productTitleCatalogSourceForWorker({
      attemptNumber: 1,
      claimId: 'unverified-claim',
      compositionRevision: 'a'.repeat(64),
      consumerModuleKey: subscription.consumerModuleKey,
      deliveryId: '82000000-0000-4000-8000-000000000002',
      domainEventId: '82000000-0000-4000-8000-000000000003',
      legalEntityScope: 'forbidden',
      messageId: '82000000-0000-4000-8000-000000000004',
      producerModuleKey: subscription.producerModuleKey,
      tenantId,
      tenantSequenceNo: 1n,
      topic: subscription.topic,
      workerKey: subscription.workerKey,
    });
    const detail = yield* Schema.decodeUnknownEffect(ProductDetailRequestSchema)({
      locale: 'cs',
      productRef: {
        moduleId: 'commerce.catalog',
        resourceId: '82000000-0000-4000-8000-000000000005',
        resourceType: 'commerce.catalog.product',
        tenantId,
      },
    });
    let requests = 0;
    const outcomes = yield* Effect.all([catalog.inventory({ kind: 'root', limit: 1 }), catalog.product(detail)]).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({
          ONTOS_GATEWAY_MODULE_API_KEY: 'fixture-only',
          ONTOS_SHELL_GATEWAY_BASE_URL: 'https://shell.example.test/shell-super-app-api',
        }),
      ),
      Effect.provideService(FetchHttpClient.Fetch, async () => {
        requests += 1;
        return new Response(null, { status: 500 });
      }),
    );
    expect(requests).toBe(0);
    for (const outcome of outcomes) {
      const cause = 'cause' in outcome ? outcome.cause : undefined;
      expect(Schema.is(GatewayDelegationSourceError)(cause) && cause.reason).toBe(
        'Conditional worker delegation requires its exact active operation lease',
      );
    }
  }),
);
