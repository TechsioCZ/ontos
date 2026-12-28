import { describe, expect, it } from 'effect-rstest';

import { guestSessionKey } from '../../api/ingress/cart-composition.ts';
import type { GuestIntent } from '../../api/ingress/cart-composition.ts';

/*
 * E29 #1973 against #1997 B3, the intended behaviour pinned (decision recorded, not a gap): the Guest session of a first
 * addition is named by the Idempotency-Key together with the whole intent, in one Storefront of one Tenant. The key is
 * the visitor's own random secret. A visitor who sends the same key with the same body finds the stored reply, which is
 * the point of a retry after a lost reply; one who lacks the key, or sends it with another change, Market, Storefront or
 * Tenant, gets a session of their own and reaches nothing of the other visit.
 */
const channel = { storefrontAppId: '19000000-0000-4000-8000-000000000001', tenantId: 'tenant-1' } as const;
const intent: GuestIntent = { change: { additions: [{ quantity: { amount: '2' }, variantId: 'v1' }] }, marketId: 'm1' };
const key = 'visitor-key-0123456789';

describe('the Guest session of a first addition', () => {
  it('is the same for the same key and the same body, which is a retry after a lost reply', () => {
    expect(guestSessionKey(channel, key, intent)).toBe(guestSessionKey(channel, key, { ...intent }));
    expect(guestSessionKey(channel, key, intent)).toMatch(/^cart-guest-[0-9a-f]{64}$/u);
  });

  it('is another one for the same key with another body, and for another key with the same body', () => {
    const first = guestSessionKey(channel, key, intent);
    const otherChange = { ...intent, change: { additions: [{ quantity: { amount: '3' }, variantId: 'v1' }] } };
    expect(guestSessionKey(channel, key, otherChange)).not.toBe(first);
    expect(guestSessionKey(channel, key, { ...intent, marketId: 'm2' })).not.toBe(first);
    expect(guestSessionKey(channel, 'visitor-key-9876543210', intent)).not.toBe(first);
  });

  it('never reaches across a Storefront or a Tenant, and never carries the key in the clear', () => {
    const first = guestSessionKey(channel, key, intent);
    expect(
      guestSessionKey({ ...channel, storefrontAppId: '19000000-0000-4000-8000-000000000002' }, key, intent),
    ).not.toBe(first);
    expect(guestSessionKey({ ...channel, tenantId: 'tenant-2' }, key, intent)).not.toBe(first);
    expect(first).not.toContain(key);
  });
});
