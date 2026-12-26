import { randomUUID } from 'node:crypto';

import { loadDatabaseConnectionPair, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { TrustedPrincipalContextSchema } from '../../../../packages/core-runtime/src/actions/principal-context.ts';
import { ContextAccess } from '../../../../packages/core-runtime/src/permissions/context-access.ts';
import { PrincipalEligibility } from '../../../../packages/core-runtime/src/permissions/principal-ref.ts';
import { commercePortalAuthPlatformCryptoLive } from '../../api/portal-auth/deployment.ts';
import { CounterpartyRefSchema, PrincipalRefSchema } from '../../shared/domain/access-contract.ts';
import type { CounterpartyPermissionScope } from '../../shared/domain/access-contract.ts';
import {
  COUNTERPARTY_AUTHORITY_GROUPS,
  COUNTERPARTY_CART_READ_PERMISSION,
} from '../../shared/domain/permission-catalog.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import { counterpartyAccessPortForOwnerTransaction } from '../../src/persistence/access-persistence.ts';
import { counterpartyCartAuthorityForTransaction } from '../../src/persistence/counterparty-subject-persistence.ts';
import { profilePersistenceServicesForTransaction } from '../../src/persistence/profile-persistence.ts';
import { purchasingContextRightsForTransaction } from '../../src/services/storefront-purchasing-context.service.ts';
import { purchasePurposeRightsFromServices } from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeRightsServices } from '../../src/services/purchase-purpose-context.service.ts';
import { makeCapturingCounterpartyInvitationProofSealer } from '../support/counterparty-invitation-proof-capture.ts';

/*
 * #1933 on a real PostgreSQL under the runtime role: a real `counterparty.cart.read` grant is written by the owner's
 * own grant routine (the port the governed Grant Action calls), read back by the owner's own Cart-authority read and
 * answered by the purchase-purpose rights the Cart relies on. Nothing in between is scripted: no row of a Buyer is
 * inserted, and every answer is read again from the database after each change, so no earlier answer is returned.
 */

const envPath = new URL('../../../../.env', import.meta.url).pathname;
const STOREFRONT_A = '40000000-0000-4000-8000-00000000b4a1';
const STOREFRONT_B = '40000000-0000-4000-8000-00000000b4b2';

const tenantId = randomUUID();
const legalEntityId = randomUUID();
const profileId = randomUUID();
const counterpartyResourceId = `counterparty-${randomUUID()}`;
const administrator = randomUUID();
const buyerOne = randomUUID();
const buyerTwo = randomUUID();
const otherCounterpartyBuyer = randomUUID();
const buyerThree = randomUUID();
const GrantCountRowsSchema = Schema.Array(Schema.Struct({ n: Schema.Number }));
const COUNTERPARTY_PREPARE_PERMISSION = 'counterparty.purchase.prepare' as const;

const counterpartyRef = Schema.decodeUnknownSync(CounterpartyRefSchema)({
  moduleId: 'party.registry',
  resourceId: counterpartyResourceId,
  resourceType: 'party.registry.counterparty',
  tenantId,
});
const principalRef = (principalId: string) => Schema.decodeUnknownSync(PrincipalRefSchema)({ principalId, tenantId });

/** The verified operation of one Principal, optionally for the trusted Storefront of the request. */
const scopeOf = (principalId: string, storefront?: string): OperationalScope & { readonly legalEntityId: string } => {
  const context = {
    authBindingId: randomUUID(),
    authContextRef: `portal-session:${principalId}`,
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  };
  return {
    ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(
      storefront === undefined ? context : { ...context, trustedStorefrontId: storefront },
    ),
    correlationId: `cart-read-grant-${randomUUID()}`,
    legalEntityId,
  };
};

const eligiblePrincipals = Layer.succeed(PrincipalEligibility, {
  resolve: (principal) => Effect.succeed({ decision: 'eligible' as const, principal, reason: 'active' as const }),
});
const allowed = (keys: readonly string[]) => Effect.succeed(keys.map((key) => ({ decision: 'allowed' as const, key })));
const openContextAccess = Layer.succeed(ContextAccess, {
  identityNamespaces: ({ authenticationNamespaceIds }) => allowed(authenticationNamespaceIds),
  legalEntities: ({ legalEntityIds }) => allowed(legalEntityIds),
  modules: ({ moduleIds }) => allowed(moduleIds),
  ownerPermissions: ({ targets }) => allowed(targets.map(({ target }) => target.key)),
  resources: ({ resources }) =>
    allowed(resources.map(({ moduleId, resourceId, resourceType }) => `${moduleId}:${resourceType}:${resourceId}`)),
  tenants: ({ tenantIds }) => allowed(tenantIds),
});

/** The SpiceDB-backed portal role is Core's separate write; the owner record this test proves is the Cart authority. */
const noPortalWrites = {
  grant: () => Effect.succeed({ changed: false }),
  revoke: () => Effect.succeed({ changed: false }),
};

interface ChangeInput {
  readonly actingStorefront?: string;
  readonly permission: (typeof COUNTERPARTY_AUTHORITY_GROUPS.COUNTERPARTY_BUYER)[number];
  readonly recipient: string;
  readonly scope: CounterpartyPermissionScope;
}

const request = (input: ChangeInput) => ({
  actionInvocationId: randomUUID(),
  actor: principalRef(administrator),
  counterpartyRef,
  legalEntityId,
  permission: input.permission,
  recipient: principalRef(input.recipient),
  scope: input.scope,
});

/** The rights services exactly as the production authority composes them over one scoped transaction. */
const productionRights = (
  invoker: Parameters<typeof counterpartyCartAuthorityForTransaction>[0],
  scope: OperationalScope,
): PurchasePurposeRightsServices => ({
  ...purchasingContextRightsForTransaction(invoker, scope),
  counterpartyCart: counterpartyCartAuthorityForTransaction(invoker, scope),
  retailAccess: profilePersistenceServicesForTransaction(invoker, {
    legalEntityId,
    principalId: scope.principalId,
    tenantId,
  }).retailAccessDecision,
});

const rows = Effect.gen(function* rowsEffect() {
  const connections = yield* loadDatabaseConnectionPair({ envPath });
  const admin = yield* makeTestPgClient(connections.admin.connectionString);
  const runtime = yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 2 });
  const adminDatabase = yield* makeTestDatabaseFromClient(admin, commerceCustomerContextRelations);
  const runtimeDatabase = yield* makeTestDatabaseFromClient(runtime, commerceCustomerContextRelations);
  // The Counterparty and its administrator are the owner's precondition, written with the owner role.
  yield* adminDatabase
    .transaction((transaction) =>
      Effect.gen(function* seed() {
        yield* transaction.execute(
          sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into commerce_customer_context.customer_profiles
                (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
              values (${profileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, 'COUNTERPARTY', 'ACTIVE', 1)`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into commerce_customer_context.counterparty_purchasing_profiles
                (counterparty_purchasing_profile_id, tenant_id, legal_entity_id, counterparty_resource_id)
              values (${profileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, ${counterpartyResourceId})`,
          'objects',
        );
        yield* transaction.execute(
          sql`insert into commerce_customer_context.counterparty_commerce_access_grants
                (tenant_id, legal_entity_id, counterparty_purchasing_profile_id, lifecycle, permission_code,
                 principal_id, revision, action_invocation_id, actor_principal_id)
              values (${tenantId}::uuid, ${legalEntityId}::uuid, ${profileId}::uuid, 'ACTIVE', 'counterparty.access.manage',
                      ${administrator}::uuid, 1, ${randomUUID()}::uuid, ${administrator}::uuid)`,
          'objects',
        );
      }),
    )
    .pipe(Effect.orDie);
  const sealer = makeCapturingCounterpartyInvitationProofSealer();
  const platform = Layer.mergeAll(
    sealer.live,
    commercePortalAuthPlatformCryptoLive,
    openContextAccess,
    eligiblePrincipals,
  );
  const installScope = (transaction: Pick<typeof adminDatabase, 'execute'>) =>
    transaction.execute(
      sql`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
      'objects',
    );
  const invokerOf = (transaction: Pick<typeof adminDatabase, 'execute'>) =>
    scopedRoutineInvokerFromTransaction((statement) => transaction.execute(statement, 'objects'), {
      legalEntityId,
      tenantId,
    });
  /** One owner transaction on the runtime role, scope installed as a governed operation installs it. */
  const withOwnerTransaction = <Value, Failure>(
    operation: (invoker: ReturnType<typeof invokerOf>) => Effect.Effect<Value, Failure>,
  ) =>
    runtimeDatabase
      .transaction((transaction) =>
        installScope(transaction).pipe(Effect.flatMap(() => operation(invokerOf(transaction)))),
      )
      .pipe(Effect.orDie);
  /** The owner port of the governed Grant Action, on the runtime role. */
  const grant = (input: ChangeInput) => {
    const scope = scopeOf(administrator, input.actingStorefront);
    return withOwnerTransaction((invoker) =>
      counterpartyAccessPortForOwnerTransaction(invoker, scope, noPortalWrites).pipe(
        Effect.flatMap((port) => port.grant(request(input))),
        Effect.provide(platform),
        Effect.orDie,
      ),
    );
  };
  /** The owner port of the governed Revoke Action, on the runtime role. */
  const revoke = (input: ChangeInput) => {
    const scope = scopeOf(administrator, input.actingStorefront);
    return withOwnerTransaction((invoker) =>
      counterpartyAccessPortForOwnerTransaction(invoker, scope, noPortalWrites).pipe(
        Effect.flatMap((port) => port.revoke(request(input))),
        Effect.provide(platform),
        Effect.orDie,
      ),
    );
  };
  /** What the Cart's rights read answers for one Buyer, read afresh from the owner record. */
  const cartRead = (principalId: string, storefront?: string) => {
    const scope = scopeOf(principalId, storefront);
    return withOwnerTransaction((invoker) =>
      purchasePurposeRightsFromServices(productionRights(invoker, scope), tenantId).counterparty({
        counterpartyId: counterpartyResourceId,
        permission: COUNTERPARTY_CART_READ_PERMISSION,
        principalId,
      }),
    );
  };
  /** What the same rights read answers for the prepare right of one Buyer, read afresh from the owner record. */
  const prepareRead = (principalId: string, storefront?: string) => {
    const scope = scopeOf(principalId, storefront);
    return withOwnerTransaction((invoker) =>
      purchasePurposeRightsFromServices(productionRights(invoker, scope), tenantId).counterparty({
        counterpartyId: counterpartyResourceId,
        permission: COUNTERPARTY_PREPARE_PERMISSION,
        principalId,
      }),
    );
  };
  /** The grant rows the owner holds for one Buyer and permission, counted as the table owner. */
  const grantRows = (principalId: string, permissionCode: string) =>
    adminDatabase
      .execute(
        sql`select count(*)::int as n from commerce_customer_context.counterparty_commerce_access_grants
            where tenant_id = ${tenantId}::uuid and principal_id = ${principalId}::uuid and permission_code = ${permissionCode}`,
        'objects',
      )
      .pipe(
        Effect.map((result) => Schema.decodeUnknownSync(GrantCountRowsSchema)(result)[0]?.n ?? -1),
        Effect.orDie,
      );
  return { cartRead, grant, grantRows, prepareRead, revoke };
});

const storefront = (storefrontKey: string): CounterpartyPermissionScope => ({ kind: 'storefront', storefrontKey });
const counterpartyWide: CounterpartyPermissionScope = { kind: 'counterparty' };

it.live('answers the Cart read right from real Counterparty grants, scope union and revocation on PostgreSQL', () =>
  Effect.scoped(
    Effect.gen(function* proof() {
      const { cartRead, grant, grantRows, prepareRead, revoke } = yield* rows;

      // No grant: the Counterparty is not one of the Principal's, so nothing is allowed.
      expect(yield* cartRead(buyerOne, STOREFRONT_A)).toBe('PROFILE_NOT_CURRENT');

      // The reviewed Buyer group, granted as the owner records it, includes the Cart read and nothing else for Buyer 1.
      const buyerGroup = COUNTERPARTY_AUTHORITY_GROUPS.COUNTERPARTY_BUYER;
      expect(buyerGroup).toContain(COUNTERPARTY_CART_READ_PERMISSION);
      for (const permission of buyerGroup) {
        const outcome = yield* grant({ permission, recipient: buyerOne, scope: counterpartyWide });
        expect(outcome.outcome).toBe('APPLIED');
      }
      expect(yield* cartRead(buyerOne, STOREFRONT_A)).toBe('ALLOWED');
      expect(yield* cartRead(buyerOne, STOREFRONT_B)).toBe('ALLOWED');
      // The same Counterparty, another Buyer: membership of the company alone is no right (rule 6).
      expect(yield* cartRead(buyerTwo, STOREFRONT_A)).toBe('PROFILE_NOT_CURRENT');
      expect(yield* cartRead(otherCounterpartyBuyer, STOREFRONT_A)).toBe('PROFILE_NOT_CURRENT');

      // Buyer 2 holds only the prepare right: prepare is not read (rule 2), though the Counterparty is now theirs.
      expect(
        (yield* grant({
          permission: 'counterparty.purchase.prepare',
          recipient: buyerTwo,
          scope: counterpartyWide,
        })).outcome,
      ).toBe('APPLIED');
      expect(yield* cartRead(buyerTwo, STOREFRONT_A)).toBe('PERMISSION_NOT_HELD');

      // A Storefront-restricted read grant applies to that Storefront alone.
      expect(
        (yield* grant({
          actingStorefront: STOREFRONT_A,
          permission: COUNTERPARTY_CART_READ_PERMISSION,
          recipient: buyerTwo,
          scope: storefront(STOREFRONT_A),
        })).outcome,
      ).toBe('APPLIED');
      expect(yield* cartRead(buyerTwo, STOREFRONT_A)).toBe('ALLOWED');
      expect(yield* cartRead(buyerTwo, STOREFRONT_B)).toBe('PERMISSION_NOT_HELD');

      // The narrow grant does not deny a separate wider one: the union of positive grants (#328).
      expect(
        (yield* grant({
          permission: COUNTERPARTY_CART_READ_PERMISSION,
          recipient: buyerTwo,
          scope: counterpartyWide,
        })).outcome,
      ).toBe('APPLIED');
      expect(yield* cartRead(buyerTwo, STOREFRONT_A)).toBe('ALLOWED');
      expect(yield* cartRead(buyerTwo, STOREFRONT_B)).toBe('ALLOWED');

      // Revoking the wider one leaves the narrow one usable for its own Storefront only.
      expect(
        (yield* revoke({
          permission: COUNTERPARTY_CART_READ_PERMISSION,
          recipient: buyerTwo,
          scope: counterpartyWide,
        })).outcome,
      ).toBe('REVOKED');
      expect(yield* cartRead(buyerTwo, STOREFRONT_A)).toBe('ALLOWED');
      expect(yield* cartRead(buyerTwo, STOREFRONT_B)).toBe('PERMISSION_NOT_HELD');

      // Revoking the only usable grant ends the right at the next read, whatever was answered before; the prepare
      // grant it did not touch is still held, and Buyer 1 is untouched (independent grants do not lapse).
      expect(
        (yield* revoke({
          actingStorefront: STOREFRONT_A,
          permission: COUNTERPARTY_CART_READ_PERMISSION,
          recipient: buyerTwo,
          scope: storefront(STOREFRONT_A),
        })).outcome,
      ).toBe('REVOKED');
      expect(yield* cartRead(buyerTwo, STOREFRONT_A)).toBe('PERMISSION_NOT_HELD');
      expect(yield* cartRead(buyerOne, STOREFRONT_A)).toBe('ALLOWED');

      // A retried revoke does not bring the right back (rule 5), and a retried grant is the owner's idempotent answer.
      expect(
        (yield* revoke({
          permission: COUNTERPARTY_CART_READ_PERMISSION,
          recipient: buyerOne,
          scope: counterpartyWide,
        })).outcome,
      ).toBe('REVOKED');
      expect(yield* cartRead(buyerOne, STOREFRONT_A)).toBe('PERMISSION_NOT_HELD');
      expect(
        (yield* revoke({
          permission: COUNTERPARTY_CART_READ_PERMISSION,
          recipient: buyerOne,
          scope: counterpartyWide,
        })).outcome,
      ).toBe('ALREADY_REVOKED');
      expect(yield* cartRead(buyerOne, STOREFRONT_A)).toBe('PERMISSION_NOT_HELD');

      // The prepare right composes the same way (#1933, #328): a new Buyer holds nothing by being in the catalog, a
      // Storefront-restricted grant is that Storefront's alone, a wider grant is a union and a revocation ends the right.
      expect(yield* prepareRead(buyerThree, STOREFRONT_A)).toBe('PROFILE_NOT_CURRENT');
      expect(yield* grantRows(buyerThree, COUNTERPARTY_PREPARE_PERMISSION)).toBe(0);
      expect(yield* grantRows(buyerThree, COUNTERPARTY_CART_READ_PERMISSION)).toBe(0);
      expect(
        (yield* grant({
          actingStorefront: STOREFRONT_A,
          permission: COUNTERPARTY_PREPARE_PERMISSION,
          recipient: buyerThree,
          scope: storefront(STOREFRONT_A),
        })).outcome,
      ).toBe('APPLIED');
      expect(yield* prepareRead(buyerThree, STOREFRONT_A)).toBe('ALLOWED');
      // a grant of one Storefront gives the Buyer no standing at another Storefront's Counterparty at all
      expect(yield* prepareRead(buyerThree, STOREFRONT_B)).toBe('PROFILE_NOT_CURRENT');
      // granting prepare wrote that one grant and no read grant: the new code in the catalog grants nothing by itself
      expect(yield* grantRows(buyerThree, COUNTERPARTY_PREPARE_PERMISSION)).toBe(1);
      expect(yield* grantRows(buyerThree, COUNTERPARTY_CART_READ_PERMISSION)).toBe(0);
      expect(yield* cartRead(buyerThree, STOREFRONT_A)).toBe('PERMISSION_NOT_HELD');
      expect(
        (yield* grant({
          permission: COUNTERPARTY_PREPARE_PERMISSION,
          recipient: buyerThree,
          scope: counterpartyWide,
        })).outcome,
      ).toBe('APPLIED');
      expect(yield* prepareRead(buyerThree, STOREFRONT_B)).toBe('ALLOWED');
      expect(
        (yield* revoke({
          permission: COUNTERPARTY_PREPARE_PERMISSION,
          recipient: buyerThree,
          scope: counterpartyWide,
        })).outcome,
      ).toBe('REVOKED');
      expect(yield* prepareRead(buyerThree, STOREFRONT_A)).toBe('ALLOWED');
      expect(yield* prepareRead(buyerThree, STOREFRONT_B)).toBe('PROFILE_NOT_CURRENT');
    }),
  ),
);
