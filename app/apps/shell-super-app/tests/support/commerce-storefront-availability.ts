/* Inventory facts of the composed Availability proof (#874), written into the case database. */
import { Effect } from 'effect';

import { seedStorefrontStockFromClient } from '../../../../verticals/inventory/tests/support/storefront-stock.fixture.ts';
import type { StockedVariant } from '../../../../verticals/inventory/tests/support/storefront-stock.fixture.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';

export const customerConfigurationId = 'd24-customer-configuration';

/**
 * Inventory's own stock fixture, bound to the exact selection meaning that Catalog publishes for a Variant and that
 * Inventory provisioning therefore writes.
 */
export const seedStock = Effect.fn(function* seedStock(
  accessCase: Pick<AccessAdminCase, 'admin'>,
  input: {
    readonly backendConfigurationId?: string;
    readonly customerConfigurationId?: string;
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly storefrontAppId: string;
    readonly tenantId: string;
    readonly unitId: string;
    readonly variants: readonly Omit<StockedVariant, 'exactSelectionMeaningId'>[];
  },
) {
  return yield* seedStorefrontStockFromClient(accessCase.admin, {
    ...input,
    customerConfigurationId: input.customerConfigurationId ?? customerConfigurationId,
    variants: input.variants.map((variant) => ({
      ...variant,
      exactSelectionMeaningId: `catalog-variant:${variant.variantId}`,
    })),
  });
});

/** A single shared position. A stale witness cannot recount a replacement position or repeat the write. */
export const seedZeroStock = Effect.fn(function* seedZeroStock(
  host: Pick<AccessAdminCase, 'admin'>,
  input: Omit<Parameters<typeof seedStock>[1], 'variants'> & { readonly productId: string; readonly variantId: string },
) {
  const { productId, variantId, ...context } = input;
  const { configurationId, positionIds } = yield* seedStock(host, {
    ...context,
    variants: [{ positions: [{ onHand: '0', shared: true }], productId, variantId }],
  });
  const positionId = positionIds[0]?.[0];
  if (positionId === undefined) {
    return yield* Effect.die('Missing seeded stock position');
  }
  const recount = Effect.fn(function* recount() {
    const rows = yield* host.admin<{ readonly position_id: string; readonly revision: number }>`
      update inventory.stock_positions set on_hand_amount = 5, on_hand_evidence_ref = 'recounted',
        on_hand_observed_at = now(), updated_at = now(), revision = revision + 1
      where tenant_id = ${input.tenantId} and owner_configuration_id = ${configurationId}
        and customer_configuration_id = ${input.customerConfigurationId ?? customerConfigurationId}
        and stock_position_id = ${positionId} and revision = 1 and lifecycle_state = 'CURRENT'
        and on_hand_state = 'CURRENT' and on_hand_amount = 0
      returning stock_position_id as position_id, revision`;
    if (rows.length !== 1 || rows[0]?.position_id !== positionId) {
      return yield* Effect.die('Expected the seeded zero position');
    }
    return { positionId, revision: rows[0].revision };
  });
  return { configurationId, positionId, recount };
});
