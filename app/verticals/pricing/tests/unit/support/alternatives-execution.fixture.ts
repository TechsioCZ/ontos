import {
  buildInstalledModuleCatalog,
  defineTenantModuleEntrypoint,
  projectOntosModuleOperationContracts,
} from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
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

// Install a real Core-scoped executor on a scripted in-memory connection. No Pricing SQL or owner calls.
export const connection = testSqlConnection((sql) => {
  if (sql.includes('current_user')) {
    return Effect.succeed([
      { legal_entity_id: sellingLegalEntityId, role: 'pricing_test_admin', tenant_id: scope.tenantId },
    ]);
  }
  return sql.includes('set_config') || /^(?:begin|commit|rollback)/iu.test(sql)
    ? Effect.succeed([])
    : Effect.die('Every Pricing statement is scripted by its own test');
});
export const withTransaction = <E, R>(run: (tx: ScopedTransactionExecutor) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* transactionForPurchase() {
    const db = yield* makeWithDefaults();
    return yield* db.transaction((transaction) =>
      installOperationalScope(transaction, scope).pipe(Effect.flatMap(run)),
    );
  });
