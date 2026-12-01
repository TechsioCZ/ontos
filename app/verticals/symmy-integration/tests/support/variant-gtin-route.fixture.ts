import { Schema } from 'effect';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { symmyJobRoutes } from '../../src/db/schema.ts';
import { priceOperation } from '../../src/persistence/symmy-price-list-plan.ts';
import {
  createProductOperation,
  createVariantOperation,
  provisionStockItemOperation,
  readinessOperations,
  variantFactsOperation,
  variantSkuOperation,
} from '../../src/persistence/symmy-product-plan.ts';
import { symmyIntegrationRegisteredWorkloadCalls } from '../../src/registered-workload-calls.ts';
import { SYMMY_JOB_KEY, symmyCallInMode } from '../../src/ops/symmy-route-bindings.ts';
import type { SymmyRouteContract } from '../../src/ops/symmy-route-bindings.ts';
import type { SymmyOwnerOperation } from '../../src/ops/symmy-route-enrollment.ts';

const catalogModule = 'commerce.catalog';
const demoModule = 'demo.merchandise';
const inventoryModule = 'commerce.inventory';
const enrolledItem = (entityKind: string, operations: readonly SymmyOwnerOperation[]) => ({
  effects: operations.map((operation, index) => ({ effectKey: `authority-${String(index)}`, operation })),
  itemKey: entityKind.toLowerCase(),
  source: {
    entityKind,
    issuerId: 'fixture-issuer',
    sourceNamespace: 'fixture-namespace',
    sourceRecordId: entityKind.toLowerCase(),
  },
});
const keepItem = (item: (typeof SymmyFixtureExecutionPlanSchema.Type)['items'][number]) => ({
  ...item,
  effects: item.effects.map((effect) => ({ ...effect, retainedMetadata: { order: [3, 1, 2] } })),
  retainedItemMetadata: { keep: true },
});

/** No business data: the current three-item/fourteen-operation shape, including the gateway's two direct demo calls. */
export const variantGtinRouteFixture = (scope: {
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly routeId: string;
  readonly tenantId: string;
}): typeof symmyJobRoutes.$inferSelect => {
  const unitRef = {
    moduleId: catalogModule,
    resourceId: '99999999-9999-4999-8999-999999999999',
    resourceType: 'commerce.catalog.product-unit',
    tenantId: scope.tenantId,
  };
  const inventoryBackendId = '88888888-8888-4888-8888-888888888888';
  const decoded = Schema.decodeUnknownSync(SymmyFixtureExecutionPlanSchema)({
    catalogReadiness: { divisible: false, kind: 'AXIS_FREE_UNTYPED', locale: 'en', unitRef },
    inventoryBackendId,
    inventorySource: {
      customerConfigurationId: 'FIXTURE',
      externalScope: 'FIXTURE_COMPANY',
      issuer: { backendId: inventoryBackendId, backendKind: 'external_business_system' },
      locations: [
        {
          locationKey: 'MAIN',
          stockLocationRef: {
            moduleId: inventoryModule,
            resourceId: inventoryBackendId,
            resourceType: 'commerce.inventory.stock-location',
            tenantId: scope.tenantId,
          },
        },
      ],
      namespace: 'FIXTURE_STOCK',
      policyRef: {
        moduleId: inventoryModule,
        resourceId: inventoryBackendId,
        resourceType: 'commerce.inventory.source-provisioning-policy',
        tenantId: scope.tenantId,
      },
      unitRef,
    },
    items: [
      enrolledItem('PRODUCT', [
        createProductOperation,
        ...readinessOperations,
        provisionStockItemOperation,
        { entrypointKey: 'demo.merchandise.import-source-catalog', moduleId: demoModule, schemaVersion: '1' },
        {
          entrypointKey: 'demo.merchandise.api.demo-catalog-revision',
          moduleId: demoModule,
          schemaVersion: '1',
        },
      ]),
      enrolledItem('VARIANT', [createVariantOperation, variantFactsOperation, variantSkuOperation]),
      enrolledItem('PRICE', [priceOperation]),
    ],
    priceSource: {
      mapping: { mappingContractRef: 'FIXTURE_PRICE_MAPPING', mappingContractVersion: '1' },
      sourceAuthority: { sourceAuthorityRef: 'FIXTURE_PRICE_AUTHORITY', sourceAuthorityVersion: '1' },
    },
    pricingSourceSystem: { ownerModuleId: 'external.symmy', sourceSystemRef: 'FIXTURE_PRICES' },
    sourceMappingVersion: 'logical-map-v1',
    sourceRouteId: '77777777-7777-4777-8777-777777777777',
    sourceRouteRevision: 'v1',
  });
  // Inject extensions after schema validation so the fixture really contains fields a decoder would otherwise strip.
  const extended = { ...decoded, retainedExtension: { names: ['first', 'second'], selected: false } };
  const fixturePlan: typeof decoded = {
    ...extended,
    items: [keepItem(decoded.items[0]), ...decoded.items.slice(1).map(keepItem)],
  };
  return {
    active: true,
    changeToken: 99,
    fixtureIds: ['CUSTOM_APPROVED_FIXTURE', 'INTERNAL_C14'],
    fixturePlan,
    legalEntityId: scope.legalEntityId,
    lifecyclePolicy: { policyId: 'fixture-products', revision: 'v1' },
    mappingVersion: 'map-v1',
    principalId: scope.principalId,
    routeCode: null,
    routeId: scope.routeId,
    routeKey: 'productsBatch',
    routeRevision: 'v5',
    tenantId: scope.tenantId,
  };
};

/** Published synthetic receivers for the real registered call declarations; no runtime or private composition import. */
export const variantGtinContractsFixture = (): readonly SymmyRouteContract[] => {
  const modules = new Map([
    ['catalog', catalogModule],
    ['inventory', inventoryModule],
    ['pricing', 'commerce.pricing'],
    ['price-group-catalog', 'pricing.price-group-catalog'],
  ]);
  const calls = symmyIntegrationRegisteredWorkloadCalls
    .filter(symmyCallInMode('job'))
    .filter((call) => modules.has(call.audience));
  const receivers: SymmyRouteContract[] = [...modules].map(([appId, moduleId]) => {
    const received = calls.filter((call) => call.audience === appId);
    const actions = received
      .filter((call) => !call.entrypointKey.includes('.api.'))
      .map((call) => ({
        accessDeclaration: { key: call.declarationKey },
        accessWorkload: { workloads: [call.workloadKey] },
        entrypoint: { access: 'write' as const, entrypointKey: call.entrypointKey },
        legalEntityScope: call.legalEntityScope,
        schemaVersion: call.schemaVersion,
      }));
    const operationContracts = received
      .filter((call) => call.entrypointKey.includes('.api.'))
      .map((call) => ({
        entrypoint: { access: 'read' as const, entrypointKey: call.entrypointKey },
        schemaVersion: call.schemaVersion,
        workloadCarrier: { declarationKey: call.declarationKey, workloads: [call.workloadKey] },
      }));
    return {
      deployment: { appId },
      manifest: {
        module: { id: moduleId },
        publicSurface: { actions, operationContracts },
        registeredWorkloadCalls: [],
        requirements: { intrinsic: [], operations: [] },
      },
    };
  });
  const symmy: SymmyRouteContract = {
    deployment: { appId: 'symmy-integration' },
    manifest: {
      module: { id: 'integration.symmy' },
      publicSurface: {
        actions: [
          {
            accessWorkload: { workloads: ['integration.symmy-admit'] },
            entrypoint: { entrypointKey: 'integration.symmy.admit-symmy-job' },
            schemaVersion: '1',
          },
        ],
        operationContracts: ['integration.symmy.api.symmy-route-context', 'integration.symmy.api.symmy-job-status'].map(
          (entrypointKey) => ({
            entrypoint: { entrypointKey },
            schemaVersion: '1',
            workloadCarrier: {
              declarationKey: `${entrypointKey}.read`,
              workloads: ['integration.symmy-admit', 'integration.symmy-poll'],
            },
          }),
        ),
      },
      registeredWorkloadCalls: calls,
      requirements: {
        intrinsic: [],
        operations: calls.map((call) => ({
          entrypointKey: SYMMY_JOB_KEY,
          key: `fixture.${call.declarationKey}`,
          provider: {
            entrypointKey: call.entrypointKey,
            moduleId: modules.get(call.audience) ?? call.audience,
            schemaVersion: call.schemaVersion,
          },
        })),
      },
    },
  };
  const demoWorkloads = ['demo.merchandise.symmy-catalog-import'];
  const demoActions = [
    {
      accessWorkload: { workloads: demoWorkloads },
      entrypoint: { access: 'write', entrypointKey: 'demo.merchandise.import-source-catalog' },
      legalEntityScope: 'required' as const,
      schemaVersion: '1',
    },
  ];
  const demoReads = [
    {
      entrypoint: { access: 'read', entrypointKey: 'demo.merchandise.api.demo-catalog-revision' },
      schemaVersion: '1',
      workloadCarrier: { declarationKey: 'demo.merchandise.demo-catalog-revision.read', workloads: demoWorkloads },
    },
  ];
  return [
    symmy,
    ...receivers,
    {
      deployment: { appId: 'merchandise' },
      manifest: {
        module: { id: demoModule },
        publicSurface: { actions: demoActions, operationContracts: demoReads },
      },
    },
  ];
};
