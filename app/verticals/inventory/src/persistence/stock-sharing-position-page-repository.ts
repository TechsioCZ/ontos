import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, asc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { Effect, Option, Record, Schema } from 'effect';
import { StockSharingPositionSchema } from '../../shared/apis/stock-sharing-position-page.ts';
import type { StockSharingPositionPageRequest } from '../../shared/apis/stock-sharing-position-page.ts';
import { INVENTORY_READ_ITEMS_MAXIMUM } from '../../shared/inventory-launch-scope.ts';
import { inventoryCatalogToStockBindings as bindings } from './catalog-to-stock-binding-table.ts';
import { inventoryBackendConfigurations as configurations } from './inventory-backend-configuration-table.ts';
import { inventoryStockLocations as locations } from './stock-location-table.ts';
import { inventoryStockPositions as positions } from './stock-position-table.ts';
import { inventoryStockSharingEligibilities as relations } from './stock-sharing-eligibility-table.ts';

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Stock Sharing Position page is unavailable',
    }),
    'cause',
    { value: cause },
  );

/** One statement, one row per Position even when several positive relations cover the same subject. */
export const stockSharingPositionPageForScope = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  Effect.succeed({
    page: Effect.fn('StockSharingPositionPage.page')(function* page({
      afterPositionId,
      customerConfigurationId,
      subject,
    }: StockSharingPositionPageRequest) {
      const { legalEntityId, tenantId } = scope;
      if (
        legalEntityId === undefined ||
        legalEntityId !== subject.sellingLegalEntityRef.resourceId ||
        tenantId !== subject.sellingLegalEntityRef.tenantId
      ) {
        return yield* unavailable('Seller scope mismatch');
      }
      const witness = transaction
        .select({ eligibilityId: relations.eligibilityId })
        .from(relations)
        .where(
          and(
            eq(relations.tenantId, tenantId),
            eq(relations.customerConfigurationId, customerConfigurationId),
            eq(relations.ownerConfigurationId, positions.ownerConfigurationId),
            eq(relations.stockPositionId, positions.stockPositionId),
            eq(relations.lifecycleState, 'CURRENT'),
            isNull(relations.effectiveTo),
            eq(relations.sellingLegalEntityId, legalEntityId),
            eq(relations.channel, subject.channel),
            or(
              isNull(relations.commerceMarketId),
              subject.commerceMarketRef === undefined
                ? undefined
                : eq(relations.commerceMarketId, subject.commerceMarketRef.resourceId),
            ),
            or(
              isNull(relations.storefrontAppId),
              subject.storefrontRef === undefined
                ? undefined
                : eq(relations.storefrontAppId, subject.storefrontRef.appId),
            ),
          ),
        )
        .orderBy(asc(relations.eligibilityId))
        .limit(1)
        .as('sharing_witness');
      const rows = yield* (
        transaction
          .select({
            catalogSelection: bindings.catalogSelection,
            displayName: locations.displayName,
            eligibilityId: witness.eligibilityId,
            locationId: locations.stockLocationId,
            locationState: locations.lifecycleState,
            ownerConfigurationId: positions.ownerConfigurationId,
            positionId: positions.stockPositionId,
            unitId: positions.stockUnitResourceId,
          })
          .from(positions)
          .innerJoin(
            configurations,
            and(
              eq(configurations.tenantId, tenantId),
              eq(configurations.customerConfigurationId, customerConfigurationId),
              eq(configurations.configurationId, positions.ownerConfigurationId),
            ),
          )
          .innerJoin(
            locations,
            and(eq(locations.tenantId, tenantId), eq(locations.stockLocationId, positions.stockLocationId)),
          )
          .leftJoin(
            bindings,
            and(
              eq(bindings.tenantId, tenantId),
              eq(bindings.stockItemId, positions.stockItemId),
              eq(bindings.stockUnitResourceId, positions.stockUnitResourceId),
              eq(bindings.exactSelectionKind, 'PRODUCT_VARIANT'),
            ),
          )
          // The lateral lookup already correlates the exact Position, configuration and subject.
          .leftJoinLateral(witness, sql`true`)
          .where(
            and(
              eq(positions.tenantId, tenantId),
              eq(positions.customerConfigurationId, customerConfigurationId),
              eq(positions.lifecycleState, 'CURRENT'),
              afterPositionId === undefined ? undefined : gt(positions.stockPositionId, afterPositionId),
            ),
          )
          .orderBy(asc(positions.stockPositionId))
          .limit(INVENTORY_READ_ITEMS_MAXIMUM + 1)
          .pipe(Effect.mapError(unavailable))
      );
      const ref = (resourceType: string, resourceId: string) => ({
        moduleId: 'commerce.inventory',
        resourceId,
        resourceType: `commerce.inventory.${resourceType}`,
        tenantId,
      });
      return yield* Schema.decodeUnknownEffect(Schema.Array(StockSharingPositionSchema))(
        rows.map((row) => {
          const selection = row.catalogSelection;
          const plain =
            selection !== null &&
            selection.variantRef.tenantId === tenantId &&
            selection.configuration === undefined &&
            selection.packageOption === undefined &&
            selection.setComposition === undefined;
          return {
            ...Record.getSomes({
              currentRelationRef: Option.fromNullishOr(row.eligibilityId).pipe(
                Option.map((id) => ref('stock-sharing-eligibility', id)),
              ),
              variantRef: plain ? Option.some(selection.variantRef) : Option.none(),
            }),
            scope: {
              customerConfigurationId,
              ownerConfigurationRef: ref('inventory-backend-configuration', row.ownerConfigurationId),
              positionRef: ref('stock-position', row.positionId),
            },
            stockLocation: {
              active: row.locationState === 'ACTIVE',
              displayName: row.displayName,
              ref: ref('stock-location', row.locationId),
            },
            unitRef: {
              moduleId: 'commerce.catalog',
              resourceId: row.unitId,
              resourceType: 'commerce.catalog.product-unit',
              tenantId,
            },
          };
        }),
      ).pipe(Effect.mapError(unavailable));
    }),
  });
