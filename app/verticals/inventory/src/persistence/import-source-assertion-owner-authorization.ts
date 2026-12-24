import { OwnerAuthorizationOverlay, failClosedOwnerAuthorizationOverlay } from '@app/core-runtime';
import type {
  OwnerAuthorizationOutcome,
  OwnerAuthorizationInput,
  OwnerAuthorizationOverlayService,
  OwnerAccessFacts,
  ScopedTransactionExecutor,
} from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Effect, Layer, Result, Schema } from 'effect';

import { StockPositionRefSchema } from '../../shared/resources/stock-position.ts';
import { inventoryBackendConfigurations } from './inventory-backend-configuration-table.ts';
import { inventoryStockPositions } from './stock-position-table.ts';

/** The one capability this owner rule is about: importing an external source assertion (O31). */
const IMPORT_SOURCE_ASSERTION_CAPABILITY = 'commerce.inventory.source-assertion.import';

/**
 * The Stock Position the payload asserts against. Core resolves these facts from the decoded payload
 * and the trusted scope (O70); they name the owner record the rule reads, they grant nothing.
 */
const positionFactsOf = (facts: OwnerAccessFacts | undefined) =>
  facts === undefined
    ? undefined
    : {
        moduleId: facts['inventoryPositionModuleId'],
        resourceId: facts['inventoryPositionResourceId'],
        resourceType: facts['inventoryPositionResourceType'],
        tenantId: facts['inventoryPositionTenantId'],
      };

/**
 * Owner-state admission only: Core still decides the Action's own capability in the one access gate
 * (O67-Q2), and this seam answers the owner's rule over its own state — the imported assertion may
 * only land on a Position whose on-hand authority is the currently selected Inventory Backend
 * configuration (O20/O31).
 */
export const importSourceAssertionOwnerAuthorizationOverlay: OwnerAuthorizationOverlayService = Object.freeze({
  authorize: Effect.fn('InventoryImportOwnerAuthorization.authorize')(function* authorize(
    transaction: ScopedTransactionExecutor,
    input: OwnerAuthorizationInput,
  ): Effect.fn.Return<OwnerAuthorizationOutcome> {
    if (
      input.operation !== 'action' ||
      input.capabilityKey !== IMPORT_SOURCE_ASSERTION_CAPABILITY ||
      input.owningModuleKey !== 'commerce.inventory'
    ) {
      return yield* failClosedOwnerAuthorizationOverlay.authorize(transaction, input);
    }
    const positional = positionFactsOf(input.ownerFacts);
    if (positional === undefined || input.scope.trustedStorefrontId !== undefined) {
      return 'unavailable';
    }
    if (positional.tenantId !== input.scope.tenantId) {
      return 'denied';
    }
    const decoded = Schema.decodeUnknownResult(StockPositionRefSchema)(positional);
    if (Result.isFailure(decoded)) {
      return 'denied';
    }
    const ref = decoded.success;
    return yield* Effect.gen(function* checkCanonicalImportOwner() {
      // Hold the exact owner row until the enclosing Core Action commits or rolls back.
      const [locked] = yield* transaction
        .select({
          ownerConfigurationId: inventoryStockPositions.ownerConfigurationId,
          selectedConfigurationId: inventoryBackendConfigurations.configurationId,
        })
        .from(inventoryStockPositions)
        .leftJoin(
          inventoryBackendConfigurations,
          and(
            eq(inventoryBackendConfigurations.tenantId, inventoryStockPositions.tenantId),
            eq(inventoryBackendConfigurations.customerConfigurationId, inventoryStockPositions.customerConfigurationId),
          ),
        )
        .where(
          and(
            eq(inventoryStockPositions.tenantId, input.scope.tenantId),
            eq(inventoryStockPositions.stockPositionId, ref.resourceId),
          ),
        )
        .limit(1)
        .for('update', { of: inventoryStockPositions });
      if (locked === undefined || locked.selectedConfigurationId === null) {
        return 'unavailable' as const;
      }
      // Historical source issuers remain valid evidence; do not require a particular backend mode
      // or turn this ownership check into a CURRENT-only stock policy.
      return locked.selectedConfigurationId === locked.ownerConfigurationId
        ? ('allowed' as const)
        : ('denied' as const);
    }).pipe(Effect.catchTag('EffectDrizzleQueryError', () => Effect.succeed('unavailable' as const)));
  }),
});

export const importSourceAssertionOwnerAuthorizationOverlayLive = Layer.succeed(
  OwnerAuthorizationOverlay,
  importSourceAssertionOwnerAuthorizationOverlay,
);
