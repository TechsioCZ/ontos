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

export interface StockedVariant {
  /** The exact selection meaning Catalog states for the Variant, to which the Stock Item is bound. */
  readonly exactSelectionMeaningId: string;
  /** The content of one whole pack of the Variant, for the pack's own Stock Item instead of the Variant's. */
  readonly packageOption?: NonNullable<
    (typeof inventoryCatalogToStockBindings.$inferInsert)['catalogSelection']
  >['packageOption'];
  /** ON_HAND per Position; `shared` decides whether the Position is shared into the storefront's context. */
  readonly positions: readonly { readonly onHand: string; readonly shared: boolean }[];
  readonly productId: string;
  readonly variantId: string;
}

interface SeededStock {
  readonly configurationId: string;
  readonly positionIds: readonly (readonly string[])[];
}

const uuid = () => globalThis.crypto.randomUUID();

/** One WMS Inventory Backend, and for each Variant its Stock Item, binding, Locations, Positions and sharing. */
interface StockInput {
  /** An Inventory Backend an earlier call selected; this call selects none of its own. */
  readonly backendConfigurationId?: string;
  /** The Channel the shared Positions are shared into; B2C otherwise. */
  readonly channel?: 'B2B' | 'B2C';
  readonly customerConfigurationId: string;
  readonly legalEntityId: string;
  readonly marketId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
  readonly unitId: string;
  readonly variants: readonly StockedVariant[];
}

export const seedStorefrontStockFromClient = Effect.fn(function* seedStorefrontStockFromClient(
  client: PgClient.PgClient,
  input: StockInput,
) {
  const context = yield* Layer.build(layerTestDatabaseFromClient(StockDatabase, client, inventoryRelations));
  const database = Context.get(context, StockDatabase);
  const { customerConfigurationId, legalEntityId, marketId, storefrontAppId, tenantId, unitId } = input;
  const at = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { hours: 1 }));
  const configurationId = input.backendConfigurationId ?? uuid();
  const unit = {
    stockUnitModuleId: 'commerce.catalog',
    stockUnitResourceId: unitId,
    stockUnitResourceType: 'commerce.catalog.product-unit',
    stockUnitTenantId: tenantId,
  };
  if (input.backendConfigurationId === undefined) {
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
  }
  const positionIds: string[][] = [];
  for (const variant of input.variants) {
    const stockItemId = uuid();
    const meaning = {
      exactSelectionKind: variant.packageOption === undefined ? 'PRODUCT_VARIANT' : 'PACKAGE_OPTION',
      exactSelectionMeaningId: variant.exactSelectionMeaningId,
    } as const;
    const catalogRef = (resourceType: string, resourceId: string) => ({
      moduleId: 'commerce.catalog' as const,
      resourceId,
      resourceType,
      tenantId,
    });
    yield* database
      .insert(inventoryStockItems)
      .values({ ...meaning, ...unit, createdAt: at, lifecycleState: 'CURRENT', revision: 1, stockItemId, tenantId });
    const loose = {
      productRef: {
        ...catalogRef('commerce.catalog.product', variant.productId),
        resourceType: 'commerce.catalog.product' as const,
      },
      variantRef: {
        ...catalogRef('commerce.catalog.variant', variant.variantId),
        resourceType: 'commerce.catalog.variant' as const,
      },
    };
    yield* database.insert(inventoryCatalogToStockBindings).values({
      ...meaning,
      ...unit,
      bindingId: uuid(),
      catalogSelection:
        variant.packageOption === undefined ? loose : { ...loose, packageOption: variant.packageOption },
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
          channel: input.channel ?? 'B2C',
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

export const seedStorefrontStock = Effect.fn(function* seedStorefrontStock(
  connectionString: string,
  input: StockInput,
) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(connectionString) }).pipe(Layer.provide(Reactivity.layer)),
  );
  return yield* seedStorefrontStockFromClient(Context.get(client, PgClient.PgClient), input);
});
