import { getTableName } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';

import { gatewayAssertionRedemptions, PRICING_TABLE_INVENTORY } from '../../src/database/schema.ts';

describe('Pricing gateway assertion redemption database contract', () => {
  it('owns one global non-RLS replay table without business scope columns', () => {
    const config = getTableConfig(gatewayAssertionRedemptions);

    expect(PRICING_TABLE_INVENTORY).toContain('gateway_assertion_redemptions');
    expect(getTableName(gatewayAssertionRedemptions)).toBe('gateway_assertion_redemptions');
    expect(config.enableRLS).toBe(false);
    expect(config.columns.map(({ name }) => name)).toEqual(['audience', 'expires_at', 'issuer', 'jti', 'redeemed_at']);
    expect(config.columns.map(({ name }) => name)).not.toEqual(
      expect.arrayContaining(['tenant_id', 'legal_entity_id']),
    );
  });

  it('keys replay by issuer, audience, and jti and indexes expiry cleanup', () => {
    const config = getTableConfig(gatewayAssertionRedemptions);

    expect(config.uniqueConstraints.map(({ name }) => name)).toEqual([
      'pricing_gateway_assertion_redemptions_identity_uk',
    ]);
    expect(config.indexes.map(({ config: index }) => index.name)).toEqual([
      'pricing_gateway_assertion_redemptions_expiry_idx',
    ]);
  });
});
