import { Effect } from 'effect';
import { expect } from 'effect-rstest';

import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { assignedPortalRoles } from './commerce-storefront-real-roles.ts';
import type { World } from './commerce-storefront-world.ts';

/** The roles the owners declare for the Cart journey: the Cart's own and the admitting owners' (Promotion's too). */
export const CART_JOURNEY_ROLE_KEYS = [
  'commerce.assortment.purchase-admission',
  'commerce.availability.purchase-admission',
  'commerce.cart.customer',
  'commerce.pricing.purchase-admission',
  'commerce.promotion.purchase-admission',
  'commerce.tax.purchase-admission',
] as const;

/** Core holds exactly the roles a Retail binding stands for, in the company, as Core's own access tables say. */
export const expectRetailRoles = Effect.fn(function* expectRetailRoles(accessCase: AccessAdminCase, world: World) {
  const held = yield* assignedPortalRoles(accessCase, world.customer.principalId);
  expect(held.map(({ roleKey }) => roleKey).toSorted()).toEqual(
    [
      ...CART_JOURNEY_ROLE_KEYS,
      'commerce.customer-context.retail-customer',
      'commerce.order.buyer',
      'commerce.pricing.customer',
      'commerce.pricing.customer-alternatives',
      'privacy.core.consent-subject',
    ].toSorted(),
  );
  expect(new Set(held.map(({ legalEntityId }) => legalEntityId))).toEqual(new Set([world.companyA]));
});

/**
 * A Buyer holds the roles of its Counterparty grants in the Counterparty's company and in no other company: every one of
 * its three ACTIVE grant rows is a source of the same nine roles, so the roles outlive any one revoked right. The role
 * for customer alternatives has one source, the profile-read row.
 */
export const expectBuyerRoles = Effect.fn(function* expectBuyerRoles(
  accessCase: AccessAdminCase,
  world: World,
  principalId: string,
) {
  const held = yield* assignedPortalRoles(accessCase, principalId);
  const ofEveryRow = [
    ...CART_JOURNEY_ROLE_KEYS,
    'commerce.customer-context.counterparty-customer',
    'commerce.order.buyer',
    'commerce.pricing.customer',
  ];
  const expected = [...ofEveryRow, 'commerce.pricing.customer-alternatives'].toSorted();
  expect([...new Set(held.map(({ roleKey }) => roleKey))].toSorted()).toEqual(expected);
  expect(
    held,
    'each of the three grant rows is one source of every role, the profile-read row alone of the alternatives',
  ).toHaveLength(ofEveryRow.length * 3 + 1);
  expect(
    new Set(held.map(({ legalEntityId }) => legalEntityId)),
    'the Buyer holds no role in the sibling company or any other',
  ).toEqual(new Set([world.companyA]));
});
