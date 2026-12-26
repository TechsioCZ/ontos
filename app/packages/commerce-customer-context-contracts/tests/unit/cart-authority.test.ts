import { describe, expect, it } from 'effect-rstest';

import {
  CART_AUTHORITY_PERMISSIONS,
  decideCartAuthority,
  requiredCartPermission,
} from '../../src/domain/cart-authority.ts';

describe('Cart authority rule (#1932, #1933)', () => {
  it('names one separate permission per audience and operation', () => {
    expect(requiredCartPermission('RETAIL', 'READ')).toBe('retail.cart.read');
    expect(requiredCartPermission('RETAIL', 'PREPARE')).toBe('retail.cart.prepare');
    expect(requiredCartPermission('COUNTERPARTY', 'READ')).toBe('counterparty.cart.read');
    // The existing meaning of prepare is kept for a Buyer; submit is not a Cart permission at all.
    expect(requiredCartPermission('COUNTERPARTY', 'PREPARE')).toBe('counterparty.purchase.prepare');
    const all = Object.values(CART_AUTHORITY_PERMISSIONS).flatMap((operations) => Object.values(operations));
    expect(new Set(all).size).toBe(all.length);
    expect(all).not.toContain('counterparty.purchase.submit');
    expect(all).not.toContain('retail.repeat_order');
  });

  it('lets a read-only holder read but not prepare, and a prepare-only holder prepare without disclosure', () => {
    for (const audience of ['RETAIL', 'COUNTERPARTY'] as const) {
      const read = requiredCartPermission(audience, 'READ');
      const prepare = requiredCartPermission(audience, 'PREPARE');
      expect(decideCartAuthority({ audience, held: [read], operation: 'READ' })).toMatchObject({
        allowed: true,
        disclosure: 'CONTENT',
      });
      expect(decideCartAuthority({ audience, held: [read], operation: 'PREPARE' })).toStrictEqual({
        allowed: false,
        missing: prepare,
        outcome: 'PERMISSION_NOT_HELD',
      });
      expect(decideCartAuthority({ audience, held: [prepare], operation: 'READ' })).toStrictEqual({
        allowed: false,
        missing: read,
        outcome: 'PERMISSION_NOT_HELD',
      });
      // Prepare alone is a write that must not leak the Cart through its own answer.
      expect(decideCartAuthority({ audience, held: [prepare], operation: 'PREPARE' })).toMatchObject({
        allowed: true,
        disclosure: 'ACKNOWLEDGEMENT_ONLY',
      });
      expect(decideCartAuthority({ audience, held: [prepare, read], operation: 'PREPARE' })).toMatchObject({
        allowed: true,
        disclosure: 'CONTENT',
      });
    }
  });

  it('does not take another audience, a neighbouring permission or a revoked right as authority', () => {
    expect(
      decideCartAuthority({ audience: 'RETAIL', held: ['counterparty.cart.read'], operation: 'READ' }).allowed,
    ).toBe(false);
    expect(
      decideCartAuthority({
        audience: 'COUNTERPARTY',
        held: ['counterparty.purchase.submit', 'counterparty.history.read_all', 'counterparty.access.manage'],
        operation: 'PREPARE',
      }).allowed,
    ).toBe(false);
    expect(
      decideCartAuthority({
        audience: 'RETAIL',
        held: ['retail.repeat_order', 'retail.history.read'],
        operation: 'READ',
      }).allowed,
    ).toBe(false);
    expect(decideCartAuthority({ audience: 'RETAIL', held: [], operation: 'READ' }).allowed).toBe(false);
  });
});
