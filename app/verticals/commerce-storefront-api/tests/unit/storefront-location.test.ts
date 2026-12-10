import { describe, expect, it } from 'effect-rstest';

import { storefrontLocation } from '../../api/ingress/change-semantics.ts';

/*
 * A `Location` is built from the path template of the route the definition names (ADR-0037, decision 1), so no path is
 * written out twice. Each string below is what the hand-written builders answered, which the wire is frozen to.
 */

const prefix = '/commerce-storefront-api-api';

describe('the Location of a created resource', () => {
  it('names the saved address of a Retail profile', () => {
    expect(storefrontLocation('retail-profile.address.read', { addressId: 'a-1', profileId: 'p-1' })).toBe(
      `${prefix}/storefront/v1/retail-profiles/p-1/addresses/a-1`,
    );
  });

  it('names the saved address of a Counterparty profile', () => {
    expect(
      storefrontLocation('counterparty-profile.address.read', {
        addressId: 'a-1',
        counterpartyId: 'c-1',
        profileId: 'p-1',
      }),
    ).toBe(`${prefix}/storefront/v1/counterparties/c-1/profiles/p-1/addresses/a-1`);
  });

  it('names the access grant that only its removal addresses', () => {
    expect(storefrontLocation('counterparty-access-change.revoke', { counterpartyId: 'c-1', grantId: 'g-1' })).toBe(
      `${prefix}/storefront/v1/counterparties/c-1/access-grants/g-1`,
    );
  });

  it('names an invitation without the query its reader requires', () => {
    expect(storefrontLocation('counterparty-invitation.revoke', { counterpartyId: 'c-1', invitationId: 'i-1' })).toBe(
      `${prefix}/storefront/v1/counterparties/c-1/invitations/i-1`,
    );
  });

  it('fails when a path selector of the route is not stated', () => {
    expect(() => storefrontLocation('counterparty-invitation.revoke', { counterpartyId: 'c-1' })).toThrow();
  });
});
