import {
  buildInstalledModuleCatalog,
  defineTenantModuleEntrypoint,
  projectOntosModuleOperationContracts,
} from '@app/core-runtime';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { Effect } from 'effect';

import { currentPricingAlternativesRead } from '../../../src/api/current-pricing-alternatives.read.ts';
import { pricingManifest } from '../../../vertical.manifest.ts';
import { pricingRegistration } from '../../../vertical.registration.ts';
import { testCompositionRevision, verifiedTestScope } from '../../support/owner-gateway-connection.fixture.ts';
import { unitPriceFixtureTenantId } from './unit-price-calculation.fixture.ts';

export const sellingLegalEntityId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const scope = verifiedTestScope({
  correlationId: 'alternatives:1696',
  legalEntityId: sellingLegalEntityId,
  principalId: '11111111-2222-4333-8444-555555555555',
  tenantId: unitPriceFixtureTenantId,
});
// Use the registered Pricing Read and its own declared contract, not a stand-in requirement checker.
const pricing = makeModuleContractFixture({ appId: 'pricing', moduleId: pricingManifest.module.id });
const operations = projectOntosModuleOperationContracts(pricingManifest);
const customer = makeModuleContractFixture({
  appId: 'commerce-customer-context',
  moduleId: 'commerce.customer-context',
});
const verificationApi = 'commerce.customer-context.api.pricing-purchase-context-verification';
const verificationOperation = 'pricingPurchaseContextVerification.execute';
const catalog = buildInstalledModuleCatalog([
  {
    contract: {
      ...pricing,
      manifest: {
        ...pricing.manifest,
        publicSurface: {
          ...pricing.manifest.publicSurface,
          api: operations.map(({ apiKey, operationKey }) => ({ key: apiKey, operationKeys: [operationKey] })),
          operationContracts: operations,
        },
        requirements: pricingManifest.requirements,
      },
    },
    expectedAppId: pricing.deployment.appId,
  },
  {
    contract: {
      ...customer,
      manifest: {
        ...customer.manifest,
        publicSurface: {
          ...customer.manifest.publicSurface,
          api: [{ key: verificationApi, operationKeys: [verificationOperation] }],
          operationContracts: [
            {
              apiKey: verificationApi,
              entrypoint: defineTenantModuleEntrypoint({
                access: 'read',
                authorization: { kind: 'protected' },
                entrypointKey: verificationApi,
                moduleKey: customer.manifest.module.id,
                role: 'api',
              }),
              operationKey: verificationOperation,
              schemaVersion: '1',
            },
          ],
        },
      },
    },
    expectedAppId: customer.deployment.appId,
  },
]);
export const execution = {
  loadCatalog: Effect.succeed(catalog),
  ownerRegistration: pricingRegistration,
  phase: 'execution' as const,
  registration: currentPricingAlternativesRead,
  revision: testCompositionRevision,
  scope,
};
