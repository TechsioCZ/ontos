import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { TrustedCurrentCommercePurchasingContextSchema } from '../../shared/domain/stock-sharing-eligibility.ts';

/*
 * Customer Context states the Inventory-qualified slice of a purchase intent (#1935) in the field names of Inventory's
 * own qualified context, so Inventory's receiving adapter (the InventoryReservationCommerceContextAuthorityPort, #1286)
 * maps it without translation. This pins the two shapes together: Customer Context's positive slice, plus the one
 * constant Inventory adds, decodes as Inventory's trusted Current context, and the producer's refusals and
 * unavailability are never such a context. The fixtures are the producer's own field list
 * (`@app/commerce-customer-context-contracts/domain/inventory-qualified-context`), written out here because Inventory
 * does not depend on that package.
 */
const tenantId = '10000000-0000-4000-8000-000000000000';
const slice = {
  _tag: 'INVENTORY_QUALIFIED_CONTEXT_CURRENT' as const,
  channel: 'B2C' as const,
  commerceMarketRef: {
    moduleId: 'commerce.market-catalog' as const,
    resourceId: '20000000-0000-4000-8000-000000000000',
    resourceType: 'commerce.market-catalog.market' as const,
    tenantId,
  },
  customerConfigurationId: 'customer-configuration-1',
  evidenceRef: 'inventory:backend-configuration:90000000-0000-4000-8000-000000000001:r1',
  observedAt: '2030-01-01T00:00:00.000Z',
  sellingLegalEntityRef: {
    moduleId: 'core.identity' as const,
    resourceId: '30000000-0000-4000-8000-000000000000',
    resourceType: 'core.identity.legal-entity' as const,
    tenantId,
  },
  storefrontRef: { appId: 'shop-b2c', tenantId },
  tenantId,
};

it("states the slice in the field names of Inventory's trusted Current Commerce Purchasing Context", () => {
  const { _tag: _unused, ...fields } = slice;
  expect(() =>
    Schema.decodeUnknownSync(TrustedCurrentCommercePurchasingContextSchema)({
      ...fields,
      status: 'CURRENT_OWNER_VERIFIED',
    }),
  ).not.toThrow();
});

it('never lets a refusal or an unavailable slice decode as a trusted Current context', () => {
  for (const outcome of [
    { _tag: 'INVENTORY_QUALIFIED_CONTEXT_REFUSED', reason: 'CONTEXT_MISMATCH' },
    {
      _tag: 'INVENTORY_QUALIFIED_CONTEXT_UNAVAILABLE',
      reason: 'CUSTOMER_CONFIGURATION_OWNER_UNAVAILABLE',
      retryable: true,
    },
  ]) {
    expect(
      Schema.is(TrustedCurrentCommercePurchasingContextSchema)({ ...outcome, status: 'CURRENT_OWNER_VERIFIED' }),
    ).toBe(false);
  }
});
