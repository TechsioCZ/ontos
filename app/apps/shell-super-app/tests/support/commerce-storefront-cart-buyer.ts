import { SHELL_DATABASE_IDENTITY_ENROLLMENT } from '../../api/database-identity-enrollment.ts';
/*
 * The Counterparty Buyer of the composed Cart world (E29, #1906, #1933): a B2B Storefront application with its client, a B2B
 * Market associated with it, a Counterparty of the company with two Buyers, each holding the Counterparty Cart grants by
 * the owner's own `grant_access` routine, and the Counterparty's VAT status as TAX's own service declares it. The B2B
 * application and Market rows are written by the same seeds the other storefront proofs use (no owner routine writes them
 * in a world); the purchasable Variant is priced, stocked and allowed for the B2B Channel and Market.
 *
 * Each Buyer's portal roles are Core's own: the administrator's grant of each Counterparty permission runs Customer Context's
 * grant service over Core's real portal writes (`commerce-storefront-real-roles.ts`), which assigns the roles the owners
 * declare, and the revocation ends them. SUBSTITUTED: the administrator's own portal capabilities (the test role access;
 * `bootstrapAdministrator` is not run) and the reviewed Buyer group: Customer Context holds no group, each Buyer is granted
 * `counterparty.cart.read`, `counterparty.purchase.prepare` and `counterparty.profile.read` (the read of the purchasing
 * context) one by one (owner gap: #1933, WP C8).
 */
import { randomUUID } from 'node:crypto';

import type { OperationalScope } from '@app/core-runtime';
import { Context, DateTime, Effect, Layer, Redacted } from 'effect';
import { PgClient } from '@effect/sql-pg';
import { Reactivity } from 'effect/reactivity';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { withTrustedClock } from '../../../../packages/core-runtime/src/operations/transaction-time.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { layerTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { buyerVatStatusDeclarationsForScope } from '../../../../verticals/tax/tests/support/cart-world-owner-services.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { cartWorldOptions } from './commerce-storefront-cart-fixtures.ts';
import { platform } from './commerce-storefront-cart-journey-kit.ts';
import { grantBuyerPermission, revokeBuyerPermission } from './commerce-storefront-real-roles.ts';
import {
  seedCounterpartyProfile,
  seedCounterpartyRepresentative,
  seedPortalIdentity,
} from './commerce-storefront-customer.ts';
import { seedDisplayPrices } from './commerce-storefront-price.ts';
import { assortmentPolicyOf } from './commerce-storefront-products.ts';
import { seedMarket, seedStorefront } from './commerce-storefront-world.ts';
import type { World, WorldOptions } from './commerce-storefront-world.ts';

/** A Cart Scope names its Storefront by a UUID, so the B2B application's id is one. */
export const B2B_APP = '0b2b0000-0000-4000-8000-0000000000b2';

/** The world options of the Buyer journeys: the Cart's, and a second storefront client for the B2B application. */
export const buyerWorldOptions = (accessCase: AccessAdminCase): WorldOptions => ({
  ...cartWorldOptions(true, true),
  additionalStorefronts: [{ sellingLegalEntityIds: accessCase.companies.slice(0, 1), storefrontAppId: B2B_APP }],
});

class BuyerCoreDatabase extends Context.Service<BuyerCoreDatabase, TestDatabaseFromClient<typeof coreRelations>>()(
  '@app/shell-super-app/tests/support/commerce-storefront-cart-buyer/BuyerCoreDatabase',
) {}

/** The B2B application with its client and the B2B Market associated with it. */
export const seedB2bStorefront = Effect.fn(function* seedB2bStorefront(accessCase: AccessAdminCase, world: World) {
  const client = world.additionalStorefronts.at(0);
  const applicationId = yield* seedStorefront(accessCase, {
    allowedChannels: '["B2B"]',
    appId: B2B_APP,
    client,
    tenantId: world.tenantA,
  });
  const marketId = yield* seedMarket(accessCase, {
    appId: B2B_APP,
    businessCode: 'D24_B2B',
    channel: 'B2B',
    sellingLegalEntityId: world.companyA,
    tenantId: world.tenantA,
  });
  return { applicationId, client, marketId };
});

/** The Variant of the world, priced, stocked and allowed for the B2B application and Market. */
export const seedB2bPurchasable = Effect.fn(function* seedB2bPurchasable(
  accessCase: AccessAdminCase,
  world: World,
  input: {
    readonly applicationId: string;
    readonly marketId: string;
    readonly productId: string;
    readonly unitId: string;
    readonly variantId: string;
  },
) {
  const { productId, unitId, variantId } = input;
  yield* seedDisplayPrices(accessCase, {
    currencyCode: 'CZK',
    legalEntityId: world.companyA,
    marketId: input.marketId,
    pricesOnly: true,
    tenantId: world.tenantA,
    variants: [{ amount: '80', channelId: 'B2B', productId, unitId, variantId }],
  });
  // The Variant's Stock Position (written by the world's own stock seed) is shared into the B2B Market and Storefront too:
  // Inventory publishes no operation that writes a sharing eligibility, so the row is copied with the administrative login.
  yield* accessCase.admin
    .unsafe(
      `insert into inventory.stock_sharing_eligibilities
         (channel, commerce_market_id, commerce_validation_evidence_ref, commerce_validation_observed_at,
          current_revision, customer_configuration_id, effective_from, eligibility_id, lifecycle_state,
          owner_configuration_id, selling_legal_entity_id, stock_position_id, storefront_app_id, tenant_id)
       select 'B2B', '${input.marketId}', commerce_validation_evidence_ref, commerce_validation_observed_at,
              current_revision, customer_configuration_id, effective_from, gen_random_uuid(), lifecycle_state,
              owner_configuration_id, selling_legal_entity_id, stock_position_id, '${B2B_APP}', tenant_id
       from inventory.stock_sharing_eligibilities
       where tenant_id = '${world.tenantA}' and commerce_market_id = '${world.marketId}'`,
    )
    .pipe(Effect.orDie);
  const bind = yield* assortmentPolicyOf(accessCase, {
    legalEntityId: world.companyA,
    marketId: input.marketId,
    storefrontApplicationId: input.applicationId,
    tenantId: world.tenantA,
  });
  yield* bind({ channel: 'B2B', effect: 'ALLOW' }).pipe(Effect.orDie);
  yield* bind({ channel: 'B2B', effect: 'ALLOW', purpose: 'PURCHASE' }).pipe(Effect.orDie);
});

/** The Counterparty's VAT status, declared through TAX's own service (the one its `declare-buyer-vat-status` Action runs). */
export const declareBuyerVatStatus = Effect.fn(function* declareBuyerVatStatus(
  accessCase: AccessAdminCase,
  input: {
    readonly counterpartyRef: string;
    readonly legalEntityId: string;
    readonly status: 'NON_PAYER' | 'VAT_PAYER';
    readonly tenantId: string;
  },
) {
  const client = yield* Layer.build(
    PgClient.layer({ url: Redacted.make(accessCase.databases.runtime.connectionString) }).pipe(
      Layer.provide(Reactivity.layer),
    ),
  ).pipe(Effect.map((built) => Context.get(built, PgClient.PgClient)));
  const database = yield* Layer.build(layerTestDatabaseFromClient(BuyerCoreDatabase, client, coreRelations)).pipe(
    Effect.map((built) => Context.get(built, BuyerCoreDatabase)),
  );
  const principalId = randomUUID();
  const scope = {
    authContextRef: `job:cart-buyer:${randomUUID()}`,
    authMethod: 'system',
    correlationId: randomUUID(),
    legalEntityId: input.legalEntityId,
    principalId,
    tenantId: input.tenantId,
  } satisfies OperationalScope;
  return yield* database.transaction((transaction) =>
    installOperationalScope(transaction, scope, SHELL_DATABASE_IDENTITY_ENROLLMENT)
      .pipe(
        Effect.flatMap((scoped) =>
          buyerVatStatusDeclarationsForScope(scoped, scope).declare({
            _tag: 'declare',
            actionInvocationId: randomUUID(),
            actorPrincipalId: principalId,
            counterpartyRef: input.counterpartyRef,
            evidenceNoteRef: 'cart-acceptance:buyer-vat-status',
            expectedCurrentRevision: 0,
            legalEntityId: input.legalEntityId,
            operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-02-01T00:00:00.000Z')),
            status: input.status,
            tenantId: input.tenantId,
            validFrom: DateTime.makeUnsafe('2026-01-01T00:00:00.000Z'),
          }),
        ),
      )
      .pipe(withTrustedClock(transaction)),
  );
});

const BUYER_PERMISSIONS = [
  'counterparty.cart.read',
  'counterparty.profile.read',
  'counterparty.purchase.prepare',
] as const;

/** The Counterparty of the company with two Buyers holding the Counterparty Cart grants. */
export const seedBuyers = Effect.fn(function* seedBuyers(accessCase: AccessAdminCase, world: World) {
  const scope = { legalEntityId: world.companyA, tenantId: world.tenantA };
  const administrator = yield* seedCounterpartyRepresentative(accessCase, scope);
  const profile = yield* seedCounterpartyProfile(accessCase, scope, administrator.principalId);
  const buyer = Effect.fn(function* buyer() {
    const account = yield* seedPortalIdentity(accessCase, scope);
    for (const permissionCode of BUYER_PERMISSIONS) {
      yield* grantBuyerPermission(accessCase, scope, {
        administrator,
        counterpartyId: profile.counterpartyId,
        permissionCode,
        principalId: account.principalId,
      });
    }
    return account;
  });
  return { administrator, counterpartyId: profile.counterpartyId, first: yield* buyer(), second: yield* buyer() };
});

/** Revokes one Counterparty permission of one Buyer through the owner's revoke service, which ends the roles that grant held. */
export const revokeCounterpartyPermission = Effect.fn(function* revokeCounterpartyPermission(
  accessCase: AccessAdminCase,
  input: {
    readonly administrator: { readonly authBindingId: string; readonly principalId: string };
    readonly counterpartyId: string;
    readonly legalEntityId: string;
    readonly permissionCode: (typeof BUYER_PERMISSIONS)[number];
    readonly principalId: string;
    readonly tenantId: string;
  },
) {
  const services = yield* Layer.build(platform);
  yield* revokeBuyerPermission(
    accessCase,
    { legalEntityId: input.legalEntityId, tenantId: input.tenantId },
    {
      administrator: input.administrator,
      counterpartyId: input.counterpartyId,
      permissionCode: input.permissionCode,
      principalId: input.principalId,
    },
  ).pipe(Effect.provideContext(services));
}, Effect.scoped);
