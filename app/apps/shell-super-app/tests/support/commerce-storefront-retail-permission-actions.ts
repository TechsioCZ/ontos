import { Effect, Schema } from 'effect';

import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import type { World } from './commerce-storefront-world.ts';
import { capabilitiesOf, ownerActionRaw } from './owner-actions.ts';

/*
 * The Retail Portal permissions of the world's customer changed through Customer Context's own Actions over HTTP (E29
 * #1906, #1998; lane w85): the administrator of the seller company calls `grant-retail-portal-permission`
 * and `revoke-retail-portal-permission` through the Shell, as production does, and
 * Core reconciles the portal roles the owner's grants stand for. This replaces the in-process owner services of
 * `commerce-storefront-real-roles.ts` and the owner's SQL routine of `commerce-storefront-cart-fixtures.ts` for these
 * changes; the customer's first binding is still the in-process service (the Action that binds is the enrollment's own).
 */
const MODULE = 'commerce-customer-context';
const CUSTOMER_CONTEXT = 'commerce.customer-context';
const REASON = 'E29 sign-in world';

const ACTIONS = [
  `${CUSTOMER_CONTEXT}/grant-retail-portal-permission`,
  `${CUSTOMER_CONTEXT}/revoke-retail-portal-permission`,
] as const;

export const RetailCartCodeSchema = Schema.Literals(['retail.cart.prepare', 'retail.cart.read']);
export type RetailCartCode = typeof RetailCartCodeSchema.Type;

/** The administrator the staff Principal of the browser world acts as: its role in the seller company holds the three Actions. */
export const assignRetailAdministratorRole = Effect.fn('RetailPermissionActions.assignAdministrator')(
  function* assignRetailAdministrator(accessCase: AccessAdminCase, world: Pick<World, 'companyA'>) {
    yield* accessCase.assignRole({
      capabilityKeys: capabilitiesOf(accessCase, ACTIONS),
      legalEntityId: world.companyA,
      persona: 'member',
    });
  },
);

const GrantRowSchema = Schema.Struct({ revision: Schema.Number, transition: Schema.String });

/** The latest transition of one permission of the customer's binding, from the owner's own table. */
export const latestRetailGrant = Effect.fn('RetailPermissionActions.latestGrant')(function* latestRetailGrant(
  world: Pick<World, 'accessCase' | 'customer'>,
  code: RetailCartCode,
) {
  const rows = yield* world.accessCase.admin
    .unsafe(
      `select revision, transition from commerce_customer_context.retail_portal_permission_grant_transitions
       where retail_portal_profile_binding_id = '${world.customer.bindingId}' and permission_code = '${code}'
       order by revision desc limit 1`,
    )
    .pipe(Effect.orDie);
  const [latest] = yield* Schema.decodeUnknownEffect(Schema.Array(GrantRowSchema))(rows).pipe(Effect.orDie);
  return latest;
});

const bindingRefOf = (world: Pick<World, 'customer' | 'tenantA'>) => ({
  moduleId: CUSTOMER_CONTEXT,
  resourceId: world.customer.bindingId,
  resourceType: 'commerce.customer-context.retail-portal-profile-binding',
  tenantId: world.tenantA,
});

type ActionWorld = Pick<
  World,
  'accessCase' | 'companyA' | 'compositionRevision' | 'customer' | 'shellOrigin' | 'tenantA'
>;

const send = Effect.fn('RetailPermissionActions.send')(function* send(
  world: ActionWorld,
  staff: { readonly secret: string },
  action: string,
  body: Schema.JsonObject,
) {
  return yield* ownerActionRaw(
    { compositionRevision: world.compositionRevision, secret: staff.secret, shellOrigin: world.shellOrigin },
    { action, body, legalEntityId: world.companyA, module: MODULE },
  );
});

/** Revokes or grants one Cart permission of the customer's binding, as the administrator; the raw answer. */
export const changeRetailCartPermission = Effect.fn('RetailPermissionActions.change')(
  function* changeRetailCartPermission(
    world: ActionWorld,
    staff: { readonly secret: string },
    input: { readonly change: 'grant' | 'revoke'; readonly code: RetailCartCode },
  ) {
    const latest = yield* latestRetailGrant(world, input.code);
    return yield* send(
      world,
      staff,
      input.change === 'revoke' ? 'revoke-retail-portal-permission' : 'grant-retail-portal-permission',
      {
        bindingRef: bindingRefOf(world),
        expectedBindingRevision: 1,
        expectedGrantRevision: latest?.revision ?? null,
        permissionCode: input.code,
        reason: REASON,
      },
    );
  },
);
