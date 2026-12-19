import { expect, it } from 'effect-rstest';
import { companyPriceCustomer } from '../../api/portal-auth/session/customer-catalog-page-prices.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const company = {
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: '22222222-2222-4222-8222-222222222222',
    resourceType: 'party.registry.counterparty',
    tenantId,
  },
  permissions: ['counterparty.profile.read'],
  profileRef: {
    moduleId: 'commerce.customer-context',
    resourceId: '33333333-3333-4333-8333-333333333333',
    resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
    tenantId,
  },
  state: 'ACTIVE',
} as const;
const current = { _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE', counterparties: [company] } as const;

it('prices only the currently authorized company and stops on revocation, suspension or ambiguity', () => {
  expect(companyPriceCustomer(current, tenantId)).toEqual({
    authorizationSubject: { counterpartyRef: company.counterpartyRef, kind: 'COUNTERPARTY' },
    profile: { ...company.profileRef, kind: 'COUNTERPARTY' },
  });
  expect(companyPriceCustomer({ ...current, counterparties: [] }, tenantId)).toBeUndefined();
  expect(
    companyPriceCustomer(
      { ...current, counterparties: [{ ...company, permissions: ['counterparty.history.read_own'] }] },
      tenantId,
    ),
  ).toBeUndefined();
  expect(
    companyPriceCustomer({ ...current, counterparties: [{ ...company, state: 'SUSPENDED' }] }, tenantId),
  ).toBeUndefined();
  expect(companyPriceCustomer({ ...current, counterparties: [company, company] }, tenantId)).toBeUndefined();
  expect(companyPriceCustomer(current, '44444444-4444-4444-8444-444444444444')).toBeUndefined();
});
