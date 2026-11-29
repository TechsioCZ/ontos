import {
  StorefrontAddressSchema,
  StorefrontAddressDefaultsSchema,
} from '@app/commerce-storefront-api-contracts/retail-address';
import { Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  projectAddress,
  projectDefaults,
  projectProfile,
  projectSubjects,
  retailAddressBookProfile,
  retailProfileRequest,
  savedAddressRef,
} from '../../api/ingress/retail-projection.ts';

/*
 * Owner references are built from the token and the path only; public answers are mapped field by field, so no Party,
 * contact point, source revision or lifecycle fact can reach a storefront.
 */

const scope = {
  sellingLegalEntityId: '44444444-4444-4444-8444-444444444444',
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const profileId = '22222222-2222-4222-8222-222222222222';
const addressId = '33333333-3333-4333-8333-333333333333';
const postalAddress = { addressLine1: 'Dlouhá 1', city: 'Praha', countryCode: 'CZ', postalCode: '11000' };

describe('Retail owner requests', () => {
  it('names the profile, company and Tenant of the token, never of the client', () => {
    const profileRef = {
      moduleId: 'commerce.customer-context',
      resourceId: profileId,
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId: scope.tenantId,
    };
    expect(retailAddressBookProfile(scope, profileId)).toStrictEqual({ kind: 'RETAIL', profileRef });
    expect(retailProfileRequest(scope, profileId)).toStrictEqual({
      authorizationSubject: {
        kind: 'RETAIL',
        sellingLegalEntityRef: {
          moduleId: 'core.identity',
          resourceId: scope.sellingLegalEntityId,
          resourceType: 'core.identity.legal-entity',
          tenantId: scope.tenantId,
        },
      },
      profileRef: { kind: 'RETAIL', ...profileRef },
    });
    expect(savedAddressRef(scope, addressId)).toStrictEqual({
      moduleId: 'commerce.customer-context',
      resourceId: addressId,
      resourceType: 'commerce.customer-context.saved-address',
      tenantId: scope.tenantId,
    });
  });
});

describe('Retail customer answers', () => {
  it('answers a Commerce address and a Party address without their owner facts', () => {
    const view = {
      label: 'Doma',
      origin: { kind: 'COMMERCE_ONLY' as const, postalAddress },
      purposes: ['DELIVERY' as const],
      revision: 3,
      savedAddressRef: { resourceId: addressId },
    };
    expect(projectAddress(view)).toStrictEqual({
      addressId,
      label: 'Doma',
      postalAddress,
      purposes: ['DELIVERY'],
      revision: 3,
      source: 'COMMERCE',
    });
    // A Party address whose value the owner withheld stays without one.
    const party = projectAddress({
      origin: { kind: 'PARTY_BACKED' },
      purposes: ['BILLING'],
      revision: 1,
      savedAddressRef: { resourceId: addressId },
    });
    expect(party).toStrictEqual({ addressId, purposes: ['BILLING'], revision: 1, source: 'PARTY' });
    expect(Schema.is(StorefrontAddressSchema)(party)).toBe(true);
  });

  it('answers defaults by address identifier only', () => {
    const defaults = projectDefaults({ delivery: { resourceId: addressId }, revision: 4 });
    expect(defaults).toStrictEqual({ deliveryAddressId: addressId, revision: 4 });
    expect(projectDefaults({ billing: { resourceId: addressId }, revision: 0 })).toStrictEqual({
      billingAddressId: addressId,
      revision: 0,
    });
    expect(Schema.is(StorefrontAddressDefaultsSchema)(defaults)).toBe(true);
  });

  it('answers the profile state, and a profile under reconciliation as its own refusal', () => {
    const available = projectProfile(profileId, {
      _tag: 'BOUND_PROFILE_AVAILABLE',
      completeness: 'PARTIAL',
      profile: { revision: 2, state: 'SUSPENDED' },
      unavailableSections: ['PARTY_IDENTITY'],
    });
    expect(available).toStrictEqual(
      Result.succeed({
        completeness: 'PARTIAL',
        profileId,
        revision: 2,
        state: 'SUSPENDED',
        unavailableSections: ['PARTY_IDENTITY'],
      }),
    );
    expect(projectProfile(profileId, { _tag: 'BOUND_PROFILE_RECONCILIATION_REQUIRED' })).toStrictEqual(
      Result.fail({ code: 'PROFILE_RECONCILIATION_REQUIRED' }),
    );
  });
});

const ownedProfile = (resourceId: string, state: 'ACTIVE' | 'SUSPENDED') => ({
  profileRef: {
    moduleId: 'commerce.customer-context' as const,
    resourceId,
    resourceType: 'commerce.customer-context.retail-customer-profile' as const,
    tenantId: scope.tenantId,
  },
  state,
});

describe('The signed-in customer’s own profiles', () => {
  it('publishes the profile selector and state only, for none, one or several profiles', () => {
    expect(projectSubjects({ _tag: 'SUBJECTS_AVAILABLE', retailProfiles: [] })).toStrictEqual(
      Result.succeed({ retailProfiles: [] }),
    );
    expect(
      projectSubjects({
        _tag: 'SUBJECTS_AVAILABLE',
        retailProfiles: [ownedProfile(profileId, 'ACTIVE'), ownedProfile(addressId, 'SUSPENDED')],
      }),
    ).toStrictEqual(
      Result.succeed({
        retailProfiles: [
          { profileId, state: 'ACTIVE' },
          { profileId: addressId, state: 'SUSPENDED' },
        ],
      }),
    );
  });

  it('refuses an ambiguous subject instead of offering any profile', () => {
    expect(projectSubjects({ _tag: 'SUBJECTS_RECONCILIATION_REQUIRED' })).toStrictEqual(
      Result.fail({ code: 'PROFILE_RECONCILIATION_REQUIRED' }),
    );
  });
});
