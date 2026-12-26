/*
 * The Buyers of the rights-matrix and isolation journeys of the B2B browser run (E29, #1906, #1998). Beside the two Buyers of
 * the composed world (`seedBuyers`: both Cart rights, one Counterparty), each Buyer holds a different subset of the Counterparty
 * Cart rights, granted and revoked by the owner's own services as the world's Buyers are (`commerce-storefront-real-roles.ts`),
 * and one Buyer belongs to another firm (the Counterparty of the sibling company of the same Tenant).
 *
 * Every Buyer holds `counterparty.profile.read` (the read of the purchasing context): a Buyer without it is refused before any
 * Cart right is asked, which is not what the matrix tests. SUBSTITUTED like the world's Buyers: the administrator's own portal
 * capabilities, and the reviewed Buyer group (Customer Context holds none, #1933).
 */
import { Effect } from 'effect';

import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { revokeCounterpartyPermission } from './commerce-storefront-cart-buyer.ts';
import {
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
  seedPortalIdentity,
} from './commerce-storefront-customer.ts';
import { grantBuyerPermission } from './commerce-storefront-real-roles.ts';
import type { World } from './commerce-storefront-world.ts';

type Permission = Parameters<typeof grantBuyerPermission>[2]['permissionCode'];

const READ = 'counterparty.cart.read';
const PREPARE = 'counterparty.purchase.prepare';
const PROFILE = 'counterparty.profile.read';

/** A Buyer of the company's Counterparty holding exactly `permissions`. */
const buyerWith = Effect.fn(function* buyerWith(
  accessCase: AccessAdminCase,
  scope: { readonly legalEntityId: string; readonly tenantId: string },
  counterparty: {
    readonly administrator: Parameters<typeof grantBuyerPermission>[2]['administrator'];
    readonly counterpartyId: string;
  },
  permissions: readonly Permission[],
) {
  const account = yield* seedPortalIdentity(accessCase, scope);
  for (const permissionCode of permissions) {
    yield* grantBuyerPermission(accessCase, scope, {
      administrator: counterparty.administrator,
      counterpartyId: counterparty.counterpartyId,
      permissionCode,
      principalId: account.principalId,
    });
  }
  return account;
});

/** The rights-matrix Buyers of the Counterparty of the world, and the Buyer of another firm. */
export const seedBuyerMatrix = Effect.fn(function* seedBuyerMatrix(
  accessCase: AccessAdminCase,
  world: World,
  counterparty: {
    readonly administrator: Parameters<typeof grantBuyerPermission>[2]['administrator'];
    readonly counterpartyId: string;
  },
) {
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  const readOnly = yield* buyerWith(accessCase, scope, counterparty, [PROFILE, READ]);
  const prepareOnly = yield* buyerWith(accessCase, scope, counterparty, [PROFILE, PREPARE]);
  const neither = yield* buyerWith(accessCase, scope, counterparty, [PROFILE]);
  const both = [PROFILE, READ, PREPARE] as const;
  const third = yield* buyerWith(accessCase, scope, counterparty, both);
  const revokeAdd = yield* buyerWith(accessCase, scope, counterparty, both);
  const revokeChange = yield* buyerWith(accessCase, scope, counterparty, both);
  const revokeRead = yield* buyerWith(accessCase, scope, counterparty, both);
  const otherScope = { legalEntityId: world.siblingCompany, tenantId: world.tenantA };
  const administrator = yield* seedCounterpartyRepresentative(accessCase, otherScope);
  const profile = yield* seedCounterpartyProfile(accessCase, otherScope, administrator.principalId);
  const otherFirm = yield* buyerWith(
    accessCase,
    otherScope,
    { administrator, counterpartyId: profile.counterpartyId },
    [PROFILE, READ, PREPARE],
  );
  return { neither, otherFirm, prepareOnly, readOnly, revokeAdd, revokeChange, revokeRead, third };
});

/** Revokes one Cart right of a Buyer of the world's Counterparty through the owner's revoke service. */
export const revokeBuyerRight = (
  accessCase: AccessAdminCase,
  world: World,
  counterparty: {
    readonly administrator: { readonly authBindingId: string; readonly principalId: string };
    readonly counterpartyId: string;
  },
  principalId: string,
  right: 'read' | 'prepare',
) =>
  revokeCounterpartyPermission(accessCase, {
    administrator: counterparty.administrator,
    counterpartyId: counterparty.counterpartyId,
    legalEntityId: world.companyA,
    permissionCode: right === 'read' ? READ : PREPARE,
    principalId,
    tenantId: world.tenantA,
  });
