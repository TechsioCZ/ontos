import { ReadHandlerNotFound } from '@app/core-runtime';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { mapCatalogToStockBindingResolutionDomainError } from '../../api/catalog-to-stock-binding-resolution-read-server.ts';
import {
  CatalogToStockBindingResolutionDomainUnavailableProblemSchema,
  CatalogToStockBindingResolutionRequestSchema,
  CatalogToStockBindingResolutionResponseSchema,
} from '../../shared/apis/catalog-to-stock-binding-resolution.ts';
import { CatalogToStockBindingUnavailable } from '../../shared/domain/catalog-to-stock-binding-unavailable.ts';
import {
  CatalogStockDemandSchema,
  CatalogToStockBindingRejected,
  ResolvedCatalogStockDemandSchema,
} from '../../shared/domain/catalog-to-stock-binding.ts';
import { InventoryBackendConfigurationSchema } from '../../shared/domain/inventory-backend-configuration.ts';
import { StockItemSchema } from '../../shared/domain/stock-item.ts';
import { catalogToStockBindingResolutionRead } from '../../src/api/catalog-to-stock-binding-resolution.read.ts';
import {
  runReadOwnerSteps,
  getReadPermissionTargetResolver,
} from '../../../../packages/core-runtime/src/reads/definition.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const productId = '22222222-2222-4222-8222-222222222222';
const stockItemId = '33333333-3333-4333-8333-333333333333';
const bindingId = '44444444-4444-4444-8444-444444444444';
const unitId = '55555555-5555-4555-8555-555555555555';
const customerConfigurationId = 'customer-configuration-1';
const exactSelectionMeaning = { id: 'catalog-owner:selection-meaning-1', kind: 'PRODUCT_VARIANT' } as const;
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: unitId,
  resourceType: 'commerce.catalog.product-unit',
  tenantId,
} as const;
const selection = Schema.decodeUnknownSync(CatalogSelectionSchema)({
  productRef: {
    moduleId: 'commerce.catalog',
    resourceId: productId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  },
  variantRef: {
    moduleId: 'commerce.catalog',
    resourceId: '66666666-6666-4666-8666-666666666666',
    resourceType: 'commerce.catalog.variant',
    tenantId,
  },
});
const demand = Schema.decodeUnknownSync(CatalogStockDemandSchema)({
  catalogSelection: selection,
  exactSelectionMeaning,
  purchaseDemandOccurrenceId: 'purchase-demand-occurrence-1',
  quantity: '2.50',
  unitRef,
});
const input = Schema.decodeUnknownSync(CatalogToStockBindingResolutionRequestSchema)({
  customerConfigurationId,
  demands: [demand],
});
const stockItem = Schema.decodeUnknownSync(StockItemSchema)({
  createdAt: '2026-09-25T10:00:00.000Z',
  exactSelectionMeaning,
  lifecycle: 'CURRENT',
  retiredAt: null,
  revision: 1,
  stockItemRef: {
    moduleId: 'commerce.inventory',
    resourceId: stockItemId,
    resourceType: 'commerce.inventory.stock-item',
    tenantId,
  },
  unitRef,
});
const resolution = Schema.decodeUnknownSync(ResolvedCatalogStockDemandSchema)({
  bindingRef: {
    moduleId: 'commerce.inventory',
    resourceId: bindingId,
    resourceType: 'commerce.inventory.catalog-to-stock-binding',
    tenantId,
  },
  catalogSelection: selection,
  exactSelectionMeaning,
  purchaseDemandOccurrenceId: demand.purchaseDemandOccurrenceId,
  quantity: demand.quantity,
  stockItem,
  unitRef,
});
const configuration = Schema.decodeUnknownSync(InventoryBackendConfigurationSchema)({
  configurationId: '77777777-7777-4777-8777-777777777777',
  customerConfigurationId,
  revision: 1,
  selectedAt: '2026-09-25T09:00:00.000Z',
  selection: {
    backend: 'ontos_wms',
    backendId: 'inventory-backend-1',
    exactReservationCapability: 'SUPPORTED',
    stockCorrectionCapability: 'SUPPORTED',
  },
  tenantId,
});
const scope = {
  authBindingId: '88888888-8888-4888-8888-888888888888',
  authContextRef: 'better-auth-session:catalog-binding-resolution-test',
  authMethod: 'session' as const,
  correlationId: 'catalog-binding-resolution-test',
  principalId: '99999999-9999-4999-8999-999999999999',
  tenantId,
};

it.effect('decides the read through its own declaration and refuses a foreign-Tenant Selection in the handler', () =>
  Effect.gen(function* refuseForeignTenantSelection() {
    // The one gate decides the read's own scope-wide capability (O62); the legacy positional
    // permission target is gone, so the trusted Tenant is proven by the handler itself.
    expect(catalogToStockBindingResolutionRead.descriptor).toMatchObject({
      accessDeclaration: {
        key: 'commerce.inventory.catalog-to-stock-binding.resolve',
        kind: 'read',
        selectors: [],
      },
      legalEntityScope: 'forbidden',
    });
    expect(Object.keys(catalogToStockBindingResolutionRead.descriptor)).not.toContain('permissionTarget');
    expect(getReadPermissionTargetResolver(catalogToStockBindingResolutionRead)).toBeUndefined();

    // Negative control: a Selection from another Tenant is never resolved, and hides nothing of the Tenant's own.
    const foreignTenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const handled = yield* runReadOwnerSteps(
      catalogToStockBindingResolutionRead,
      yield* Schema.decodeUnknownEffect(CatalogToStockBindingResolutionRequestSchema)({
        customerConfigurationId,
        demands: [
          {
            ...demand,
            catalogSelection: {
              ...selection,
              productRef: { ...selection.productRef, tenantId: foreignTenantId },
              variantRef: { ...selection.variantRef, tenantId: foreignTenantId },
            },
            unitRef: { ...unitRef, tenantId: foreignTenantId },
          },
          demand,
        ],
      }),
      {
        readKey: catalogToStockBindingResolutionRead.descriptor.readKey,
        scope,
        services: {
          findCurrentConfiguration: () => Effect.succeed(Option.some(configuration)),
          resolve: (asked) =>
            asked.catalogSelection.productRef.tenantId === tenantId
              ? Effect.succeed(resolution)
              : Effect.die('a foreign-Tenant Selection must never be resolved'),
        },
      },
    );

    expect(handled.result.answers).toEqual([{ outcome: 'NOT_FOUND' }, { outcome: 'RESOLVED', resolution }]);
  }),
);

it.effect('resolves through the trusted configuration and returns metadata evidence with the exact demand', () =>
  Effect.gen(function* resolveGovernedBinding() {
    const handled = yield* runReadOwnerSteps(catalogToStockBindingResolutionRead, input, {
      readKey: catalogToStockBindingResolutionRead.descriptor.readKey,
      scope,
      services: {
        findCurrentConfiguration: () => Effect.succeed(Option.some(configuration)),
        resolve: () => Effect.succeed(resolution),
      },
    });

    expect(handled.evidence).toEqual({ resultCount: 1 });
    expect(Schema.is(CatalogToStockBindingResolutionResponseSchema)(handled.result)).toBe(true);
    expect(handled.result).toMatchObject({
      answers: [
        {
          outcome: 'RESOLVED',
          resolution: {
            bindingRef: resolution.bindingRef,
            purchaseDemandOccurrenceId: demand.purchaseDemandOccurrenceId,
            quantity: demand.quantity,
            unitRef,
          },
        },
      ],
      customerConfigurationId,
    });
  }),
);

it.effect('states for each demand why it is not resolved, without inventing a Stock Item', () =>
  Effect.gen(function* rejectPerDemand() {
    const reasons = ['MISSING_BINDING', 'MULTIPLE_CURRENT_BINDINGS', 'STOCK_UNIT_MISMATCH'] as const;
    let asked = 0;
    const handled = yield* runReadOwnerSteps(
      catalogToStockBindingResolutionRead,
      { ...input, demands: [demand, demand, demand, demand] },
      {
        readKey: catalogToStockBindingResolutionRead.descriptor.readKey,
        scope,
        services: {
          findCurrentConfiguration: () => Effect.succeed(Option.some(configuration)),
          resolve: () => {
            const reason = reasons[asked];
            asked += 1;
            return reason === undefined
              ? Effect.succeed(resolution)
              : Effect.fail(new CatalogToStockBindingRejected({ code: 'catalog_to_stock_binding_rejected', reason }));
          },
        },
      },
    );

    expect(handled).toEqual({
      evidence: { resultCount: 1 },
      result: {
        answers: [
          { outcome: 'NOT_FOUND' },
          { outcome: 'AMBIGUOUS', reasonCode: 'MULTIPLE_CURRENT_BINDINGS' },
          { outcome: 'UNSUPPORTED', reasonCode: 'STOCK_UNIT_MISMATCH' },
          { outcome: 'RESOLVED', resolution },
        ],
        customerConfigurationId,
      },
    });
  }),
);

it.effect('answers no demand without a Current backend, nor when resolution is unavailable', () =>
  Effect.gen(function* wholeReadFailure() {
    const context = { readKey: catalogToStockBindingResolutionRead.descriptor.readKey, scope };
    const unconfigured = yield* runReadOwnerSteps(catalogToStockBindingResolutionRead, input, {
      ...context,
      services: { findCurrentConfiguration: () => Effect.succeedNone, resolve: () => Effect.succeed(resolution) },
    }).pipe(Effect.flip);
    expect(Schema.is(ReadHandlerNotFound)(unconfigured)).toBe(true);
    const outage = yield* runReadOwnerSteps(catalogToStockBindingResolutionRead, input, {
      ...context,
      services: {
        findCurrentConfiguration: () => Effect.succeed(Option.some(configuration)),
        resolve: () =>
          Effect.fail(
            new CatalogToStockBindingUnavailable({
              code: 'catalog_to_stock_binding_unavailable',
              reason: 'controlled',
            }),
          ),
      },
    }).pipe(Effect.flip);
    expect(Schema.is(CatalogToStockBindingUnavailable)(outage)).toBe(true);
  }),
);

it('maps persistence uncertainty to a sanitized typed retryable 503 outcome', () => {
  const privateReason = 'private database diagnostic';
  const problem = mapCatalogToStockBindingResolutionDomainError(
    new CatalogToStockBindingUnavailable({
      code: 'catalog_to_stock_binding_unavailable',
      reason: privateReason,
    }),
  );

  expect(Schema.is(CatalogToStockBindingResolutionDomainUnavailableProblemSchema)(problem)).toBe(true);
  expect(problem).toMatchObject({
    outcome: 'UNAVAILABLE',
    reasonCode: 'catalog_to_stock_binding_unavailable',
    retryable: true,
    status: 503,
  });
  expect(JSON.stringify(problem)).not.toContain(privateReason);
});
