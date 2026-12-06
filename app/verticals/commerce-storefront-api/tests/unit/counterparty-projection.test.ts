import { Result } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  counterpartyAddressBookProfile,
  counterpartyProfileRequest,
  ownerPermissionScope,
  projectAccessGrant,
  projectCounterpartyProfile,
  projectCounterpartySubjects,
} from '../../api/ingress/counterparty-projection.ts';

/*
 * The Counterparty half of the edge (#1419, #1422, #1423): owner references come from the verified token and the path
 * alone, and every public answer is built member by member.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const counterpartyId = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const principalId = '44444444-4444-4444-8444-444444444444';
const grantId = '55555555-5555-4555-8555-555555555555';
const scope = { storefrontAppId: 'shop-b2b', tenantId };
const selectors = { counterpartyId, profileId };

const counterpartyRef = {
  moduleId: 'party.registry',
  resourceId: counterpartyId,
  resourceType: 'party.registry.counterparty',
  tenantId,
} as const;
const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: profileId,
  resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
  tenantId,
} as const;

describe('Commerce Storefront Counterparty projections', () => {
  it('names owner records from the token Tenant and the path selectors only', () => {
    expect(counterpartyAddressBookProfile(scope, selectors)).toStrictEqual({
      counterpartyRef,
      kind: 'COUNTERPARTY',
      profileRef,
    });
    expect(counterpartyProfileRequest(scope, selectors)).toStrictEqual({
      authorizationSubject: { counterpartyRef, kind: 'COUNTERPARTY' },
      profileRef: { ...profileRef, kind: 'COUNTERPARTY' },
    });
  });

  it('reads a storefront scope as the Storefront of the verified token', () => {
    expect(ownerPermissionScope(scope, 'STOREFRONT')).toStrictEqual({ kind: 'storefront', storefrontKey: 'shop-b2b' });
    expect(ownerPermissionScope(scope, 'COUNTERPARTY')).toStrictEqual({ kind: 'counterparty' });
  });

  it('publishes a grant without its owner references, storefront key or audit facts', () => {
    expect(
      projectAccessGrant({
        grantRef: { resourceId: grantId },
        permission: 'counterparty.purchase.submit',
        recipient: { principalId },
        scope: { kind: 'storefront', storefrontKey: 'shop-b2b' },
        state: 'ACTIVE',
      }),
    ).toStrictEqual({
      grantId,
      permission: 'counterparty.purchase.submit',
      principalId,
      scope: 'STOREFRONT',
      state: 'ACTIVE',
    });
  });

  it('answers the owner’s Counterparties with a state only where the owner states one', () => {
    const view = {
      _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE',
      counterparties: [
        {
          counterpartyRef,
          permissions: ['counterparty.profile.read'],
          profileRef,
          state: 'SUSPENDED',
        },
        { counterpartyRef, permissions: ['counterparty.address_book.use'], profileRef },
      ],
    } as const;
    expect(projectCounterpartySubjects(view)).toStrictEqual(
      Result.succeed({
        counterparties: [
          { counterpartyId, permissions: ['counterparty.profile.read'], profileId, state: 'SUSPENDED' },
          { counterpartyId, permissions: ['counterparty.address_book.use'], profileId },
        ],
      }),
    );
  });

  it('never answers a profile or a list in place of one under reconciliation', () => {
    const refused = Result.fail({ code: 'PROFILE_RECONCILIATION_REQUIRED' });
    expect(projectCounterpartySubjects({ _tag: 'COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED' })).toStrictEqual(
      refused,
    );
    expect(projectCounterpartyProfile(selectors, { _tag: 'PROFILE_RECONCILIATION_REQUIRED' })).toStrictEqual(refused);
  });
});
