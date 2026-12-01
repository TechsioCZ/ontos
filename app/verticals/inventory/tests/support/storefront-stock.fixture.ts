/*
 * Inventory's own fixture for the composed Availability proof (#874): one selected backend and, per Variant, the Stock
 * Item, binding, Locations, Positions and sharing. Inventory publishes no operation that creates all of them, so they
 * are written with the administrative login.
 */
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer, Redacted } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import {
  inventoryBackendConfigurations,
  inventoryCatalogToStockBindings,
  inventoryRelations,
  inventoryStockItems,
  inventoryStockLocations,
  inventoryStockPositions,
  inventoryStockSharingEligibilities,
} from '../../src/database/schema.ts';

class StockDatabase extends Context.Service<StockDatabase, TestDatabaseFromClient<typeof inventoryRelations>>()(
  '@app/inventory/tests/support/storefront-stock/StockDatabase',
) {}

const stockDatabase = Effect.fn(function* stockDatabase(connectionString: string) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connectionString) }).pipe(Layer.provide(Reactivity.layer)),
  );
  const database = yield* Layer.build(
    layerTestDatabaseFromClient(StockDatabase, Context.get(client, PgClient.PgClient), inventoryRelations),
  );
  return Context.get(database, StockDatabase);
});

export interface StockedVariant {
  /** The exact selection meaning Catalog states for the Variant, to which the Stock Item is bound. */
  readonly exactSelectionMeaningId: string;
  /** ON_HAND per Position; `shared` decides whether the Position is shared into the storefront's context. */
  readonly positions: readonly { readonly onHand: string; readonly shared: boolean }[];
  readonly productId: string;
  readonly variantId: string;
}

export interface SeededStock {
  readonly configurationId: string;
  readonly positionIds: readonly (readonly string[])[];
}

const uuid = () => globalThis.crypto.randomUUID();

/** One WMS Inventory Backend, and for each Variant its Stock Item, binding, Locations, Positions and sharing. */
export const seedStorefrontStock = Effect.fn(function* seedStorefrontStock(
  connectionString: string,
  input: {
    readonly customerConfigurationId: string;
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly storefrontAppId: string;
    readonly tenantId: string;
    readonly unitId: string;
    readonly variants: readonly StockedVariant[];
  },
) {
  const database = yield* stockDatabase(connectionString);
  const { customerConfigurationId, legalEntityId, marketId, storefrontAppId, tenantId, unitId } = input;
  const at = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { hours: 1 }));
  const configurationId = uuid();
  const unit = {
    stockUnitModuleId: 'commerce.catalog',
    stockUnitResourceId: unitId,
    stockUnitResourceType: 'commerce.catalog.product-unit',
    stockUnitTenantId: tenantId,
  };
  yield* database.insert(inventoryBackendConfigurations).values({
    backendId: 'wms',
    backendKind: 'ontos_wms',
    configurationId,
    customerConfigurationId,
    exactReservationCapability: 'SUPPORTED',
    revision: 1,
    selectedAt: at,
    stockCorrectionCapability: 'SUPPORTED',
    tenantId,
  });
  const positionIds: string[][] = [];
  for (const variant of input.variants) {
    const stockItemId = uuid();
    const meaning = { exactSelectionKind: 'PRODUCT_VARIANT', exactSelectionMeaningId: variant.exactSelectionMeaningId };
    const catalogRef = (resourceType: string, resourceId: string) => ({
      moduleId: 'commerce.catalog' as const,
      resourceId,
      resourceType,
      tenantId,
    });
    yield* database
      .insert(inventoryStockItems)
      .values({ ...meaning, ...unit, createdAt: at, lifecycleState: 'CURRENT', revision: 1, stockItemId, tenantId });
    yield* database.insert(inventoryCatalogToStockBindings).values({
      ...meaning,
      ...unit,
      bindingId: uuid(),
      catalogSelection: {
        productRef: {
          ...catalogRef('commerce.catalog.product', variant.productId),
          resourceType: 'commerce.catalog.product',
        },
        variantRef: {
          ...catalogRef('commerce.catalog.variant', variant.variantId),
          resourceType: 'commerce.catalog.variant',
        },
      },
      currentRevision: 1,
      effectiveFrom: at,
      stockItemId,
      tenantId,
    });
    const created: string[] = [];
    for (const position of variant.positions) {
      const stockLocationId = uuid();
      const stockPositionId = uuid();
      yield* database.insert(inventoryStockLocations).values({
        currentRevision: 1,
        displayName: 'Warehouse',
        lifecycleState: 'ACTIVE',
        physicalSiteKeys: [stockLocationId],
        scopeKind: 'PHYSICAL_SITE',
        stockLocationId,
        tenantId,
      });
      yield* database.insert(inventoryStockPositions).values({
        ...unit,
        createdAt: at,
        customerConfigurationId,
        lifecycleState: 'CURRENT',
        onHandAmount: position.onHand,
        onHandEvidenceRef: `counted:${stockPositionId}`,
        onHandObservedAt: at,
        onHandState: 'CURRENT',
        ownerConfigurationId: configurationId,
        revision: 1,
        stockItemId,
        stockLocationId,
        stockPositionId,
        tenantId,
        updatedAt: at,
      });
      if (position.shared) {
        yield* database.insert(inventoryStockSharingEligibilities).values({
          channel: 'B2C',
          commerceMarketId: marketId,
          commerceValidationEvidenceRef: 'commerce-owner-proof',
          commerceValidationObservedAt: at,
          currentRevision: 1,
          customerConfigurationId,
          effectiveFrom: at,
          eligibilityId: uuid(),
          lifecycleState: 'CURRENT',
          ownerConfigurationId: configurationId,
          sellingLegalEntityId: legalEntityId,
          stockPositionId,
          storefrontAppId,
          tenantId,
        });
      }
      created.push(stockPositionId);
    }
    positionIds.push(created);
  }
  return { configurationId, positionIds } satisfies SeededStock;
});
