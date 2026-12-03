/* Inventory facts of the composed Availability proof (#874), written into the case database. */
import { Effect } from 'effect';

import { seedStorefrontStock } from '../../../../verticals/inventory/tests/support/storefront-stock.fixture.ts';
import type { StockedVariant } from '../../../../verticals/inventory/tests/support/storefront-stock.fixture.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { meaningOf } from './commerce-storefront-availability-owners.ts';

export const customerConfigurationId = 'd24-customer-configuration';

/** Inventory's own stock fixture, bound to the selection meanings the controlled Catalog states. */
export const seedStock = Effect.fn(function* seedStock(
  accessCase: AccessAdminCase,
  input: {
    readonly legalEntityId: string;
    readonly marketId: string;
    readonly storefrontAppId: string;
    readonly tenantId: string;
    readonly unitId: string;
    readonly variants: readonly Omit<StockedVariant, 'exactSelectionMeaningId'>[];
  },
) {
  return yield* seedStorefrontStock(accessCase.databases.admin.connectionString, {
    ...input,
    customerConfigurationId,
    variants: input.variants.map((variant) => ({ ...variant, exactSelectionMeaningId: meaningOf(variant.variantId) })),
  });
});
