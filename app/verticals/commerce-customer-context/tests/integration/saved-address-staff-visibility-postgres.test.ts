import { randomUUID } from 'node:crypto';

import { decodeOwnerAuthorizationOutcome } from '@app/core-runtime';
import type { OperationalScope, OwnerAccessFacts } from '@app/core-runtime';
import type { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { DateTime, Effect } from 'effect';
import { expect, it } from 'effect-rstest';

import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { counterpartyOwnerFacts, retailOwnerFacts } from '../../src/actions/owner-access-facts.ts';
import { makeCommerceCustomerContextOwnerAuthorizationOverlay } from '../../src/persistence/owner-authorization-overlay.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/*
 * The Saved Address staff visibility function (`commerce_customer_context.staff_search_visible_saved_addresses`,
 * which Core's staff search page statement calls) answers exactly what the Saved Address detail read's owner rule
 * answers a staff caller: every principal of the fixture is asked about every address of the fixture both ways, in
 * one scoped transaction of the runtime role.
 */

const ADDRESS_BOOK_USE = 'counterparty.address_book.use';
const REMOVED_AT = '2030-01-01T00:00:00.000Z';
const operationAt = DateTime.makeUnsafe('2030-02-01T00:00:00.000Z');

interface SeededAddress {
  readonly counterpartyResourceId?: string;
  readonly customerProfileId: string;
  readonly lifecycle: 'ACTIVE' | 'REMOVED';
  readonly profileKind: 'COUNTERPARTY' | 'RETAIL';
  readonly savedAddressId: string;
}

interface GrantSeed {
  readonly companyId: string;
  readonly permission?: string;
  readonly principalId: string;
  readonly profileId: string;
  readonly revoked?: boolean;
  readonly storefront?: string;
}

interface World {
  readonly addresses: readonly SeededAddress[];
  readonly granted: string;
  readonly legalEntityId: string;
  readonly principals: readonly string[];
  readonly tenantId: string;
}

const inCompany = (admin: PgClient.PgClient, tenantId: string, companyId: string) =>
  admin`select set_config('ontos.tenant_id', ${tenantId}, true), set_config('ontos.legal_entity_id', ${companyId}, true)`;

const seedProfile = (
  admin: PgClient.PgClient,
  tenantId: string,
  companyId: string,
  profile: { readonly counterparty?: string; readonly id: string; readonly kind: 'COUNTERPARTY' | 'RETAIL' },
) =>
  admin.withTransaction(
    Effect.gen(function* seedProfileRows() {
      yield* inCompany(admin, tenantId, companyId);
      yield* admin`insert into commerce_customer_context.customer_profiles
        (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
        values (${profile.id}::uuid, ${tenantId}::uuid, ${companyId}::uuid, ${profile.kind}, 'ACTIVE', 1)`;
      if (profile.counterparty !== undefined) {
        yield* admin`insert into commerce_customer_context.counterparty_purchasing_profiles
          (counterparty_purchasing_profile_id, tenant_id, legal_entity_id, counterparty_resource_id)
          values (${profile.id}::uuid, ${tenantId}::uuid, ${companyId}::uuid, ${profile.counterparty})`;
      }
    }),
  );

const seedGrant = (admin: PgClient.PgClient, tenantId: string, seed: GrantSeed) =>
  admin.withTransaction(
    Effect.gen(function* seedGrantRow() {
      yield* inCompany(admin, tenantId, seed.companyId);
      const lifecycle = seed.revoked === true ? 'REVOKED' : 'ACTIVE';
      const revokedAt = seed.revoked === true ? REMOVED_AT : null;
      yield* admin`insert into commerce_customer_context.counterparty_commerce_access_grants
        (tenant_id, legal_entity_id, counterparty_purchasing_profile_id, lifecycle, permission_code, principal_id,
         storefront_resource_id, revoked_at, revision, action_invocation_id, actor_principal_id)
        values (${tenantId}::uuid, ${seed.companyId}::uuid, ${seed.profileId}::uuid, ${lifecycle},
          ${seed.permission ?? ADDRESS_BOOK_USE}, ${seed.principalId}::uuid, ${seed.storefront ?? null},
          ${revokedAt}::timestamptz, 1, ${randomUUID()}::uuid, ${seed.principalId}::uuid)`;
    }),
  );

const seedAddress = (
  admin: PgClient.PgClient,
  world: Pick<World, 'granted' | 'legalEntityId' | 'tenantId'>,
  address: SeededAddress,
) =>
  admin`insert into commerce_customer_context.saved_addresses
    (saved_address_id, tenant_id, legal_entity_id, customer_profile_id, source_kind, address_line_1, locality,
     postal_code, country_code, purposes, lifecycle, removed_at, revision, last_action_invocation_id,
     last_actor_principal_id)
    values (${address.savedAddressId}::uuid, ${world.tenantId}::uuid, ${world.legalEntityId}::uuid,
      ${address.customerProfileId}::uuid, 'COMMERCE_ONLY', 'Vídeňská 12', 'Brno', '63900', 'CZ',
      '["DELIVERY"]'::jsonb, ${address.lifecycle}, ${address.lifecycle === 'REMOVED' ? REMOVED_AT : null}::timestamptz,
      1, ${randomUUID()}::uuid, ${world.granted}::uuid)`;

/**
 * One company of Counterparty and Retail address books, principals holding every kind of grant or none, and another
 * Tenant with the same company id, Counterparty and granted principal whose address must never be answered here.
 */
const seedWorld = Effect.fn('SavedAddressStaffVisibilityTest.seed')(function* seedWorld(admin: PgClient.PgClient) {
  const tenantId = randomUUID();
  const legalEntityId = randomUUID();
  const otherLegalEntityId = randomUUID();
  const granted = randomUUID();
  const storefrontOnly = randomUUID();
  const revoked = randomUUID();
  const otherPermission = randomUUID();
  const otherCompany = randomUUID();
  const otherTenantPrincipal = randomUUID();
  const otherTenantId = randomUUID();
  const otherTenantProfile = randomUUID();
  const counterpartyProfile = randomUUID();
  const otherCompanyProfile = randomUUID();
  const retailProfile = randomUUID();
  const counterparty = `counterparty-${randomUUID()}`;
  yield* seedProfile(admin, tenantId, legalEntityId, { counterparty, id: counterpartyProfile, kind: 'COUNTERPARTY' });
  yield* seedProfile(admin, tenantId, legalEntityId, { id: retailProfile, kind: 'RETAIL' });
  // A counterparty is unique in its tenant: the other company's address book belongs to another one.
  yield* seedProfile(admin, tenantId, otherLegalEntityId, {
    counterparty: [counterparty, 'other'].join('-'),
    id: otherCompanyProfile,
    kind: 'COUNTERPARTY',
  });
  const grants: readonly GrantSeed[] = [
    { companyId: legalEntityId, principalId: granted, profileId: counterpartyProfile },
    { companyId: legalEntityId, principalId: storefrontOnly, profileId: counterpartyProfile, storefront: 'akros' },
    { companyId: legalEntityId, principalId: revoked, profileId: counterpartyProfile, revoked: true },
    {
      companyId: legalEntityId,
      permission: 'counterparty.access.manage',
      principalId: otherPermission,
      profileId: counterpartyProfile,
    },
    { companyId: otherLegalEntityId, principalId: otherCompany, profileId: otherCompanyProfile },
  ];
  yield* Effect.forEach(grants, (seed) => seedGrant(admin, tenantId, seed), { discard: true });
  yield* seedProfile(admin, otherTenantId, legalEntityId, {
    counterparty,
    id: otherTenantProfile,
    kind: 'COUNTERPARTY',
  });
  yield* Effect.forEach(
    [granted, otherTenantPrincipal],
    (principalId) =>
      seedGrant(admin, otherTenantId, { companyId: legalEntityId, principalId, profileId: otherTenantProfile }),
    { discard: true },
  );
  const otherTenant = { granted, legalEntityId, tenantId: otherTenantId };
  yield* admin.withTransaction(
    inCompany(admin, otherTenantId, legalEntityId).pipe(
      Effect.andThen(
        seedAddress(admin, otherTenant, {
          counterpartyResourceId: counterparty,
          customerProfileId: otherTenantProfile,
          lifecycle: 'ACTIVE',
          profileKind: 'COUNTERPARTY',
          savedAddressId: randomUUID(),
        }),
      ),
    ),
  );
  const addresses: readonly SeededAddress[] = [
    {
      counterpartyResourceId: counterparty,
      customerProfileId: counterpartyProfile,
      lifecycle: 'ACTIVE',
      profileKind: 'COUNTERPARTY',
      savedAddressId: randomUUID(),
    },
    {
      counterpartyResourceId: counterparty,
      customerProfileId: counterpartyProfile,
      lifecycle: 'REMOVED',
      profileKind: 'COUNTERPARTY',
      savedAddressId: randomUUID(),
    },
    { customerProfileId: retailProfile, lifecycle: 'ACTIVE', profileKind: 'RETAIL', savedAddressId: randomUUID() },
  ];
  const world = { addresses, granted, legalEntityId, tenantId };
  yield* admin.withTransaction(
    inCompany(admin, tenantId, legalEntityId).pipe(
      Effect.andThen(Effect.forEach(addresses, (address) => seedAddress(admin, world, address), { discard: true })),
    ),
  );
  return {
    ...world,
    principals: [granted, storefrontOnly, revoked, otherPermission, otherCompany, otherTenantPrincipal, randomUUID()],
  };
});

const overlay = makeCommerceCustomerContextOwnerAuthorizationOverlay();
const ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const factsOf = (address: SeededAddress): OwnerAccessFacts =>
  address.profileKind === 'COUNTERPARTY'
    ? counterpartyOwnerFacts(address.counterpartyResourceId ?? '')
    : retailOwnerFacts(address.customerProfileId, 'retail.address_book.use');

/** The addresses one principal may see, by the detail read's owner rule and by the published function. */
const bothWays = (runtime: TestDatabaseFromClient<typeof coreRelations>, world: World, principalId: string) => {
  const scope: OperationalScope = {
    authContextRef: 'job:saved-address-staff-visibility-test',
    authMethod: 'system',
    correlationId: randomUUID(),
    legalEntityId: world.legalEntityId,
    principalId,
    tenantId: world.tenantId,
  };
  const ruled = (scoped: Effect.Success<ReturnType<typeof installOperationalScope>>, address: SeededAddress) =>
    address.lifecycle === 'ACTIVE'
      ? overlay
          .authorize(scoped, {
            capabilityKey: 'commerce.customer-context.saved-address.read',
            operation: 'read',
            operationAt,
            operationKey: 'commerce.customer-context.api.saved-address-detail',
            ownerFacts: factsOf(address),
            owningModuleKey: 'commerce.customer-context',
            scope,
            targets: [],
          })
          .pipe(
            Effect.map((outcome) =>
              decodeOwnerAuthorizationOutcome(outcome).decision === 'allowed' ? [address.savedAddressId] : [],
            ),
          )
      : Effect.succeed([]);
  return runtime.transaction((transaction) =>
    Effect.gen(function* decideBothWays() {
      const scoped = yield* installOperationalScope(transaction, scope, ENROLLMENT);
      const rule = yield* Effect.forEach(world.addresses, (address) => ruled(scoped, address), {
        concurrency: 1,
      });
      const rows = yield* transaction.execute<{ readonly record_id: string }>(
        sql`select f.record_id from commerce_customer_context.staff_search_visible_saved_addresses(${principalId}::uuid) f(record_id)`,
        'objects',
      );
      return {
        function: rows.map(({ record_id: recordId }) => recordId).toSorted(),
        principalId,
        rule: rule.flat().toSorted(),
      };
    }),
  );
};

it.live('the Saved Address staff visibility function answers what the detail read owner rule answers', () =>
  Effect.scoped(
    Effect.gen(function* staffVisibilityEquivalence() {
      const clients = yield* testDatabaseClients;
      const world = yield* seedWorld(clients.admin);
      const runtime = yield* makeTestDatabaseFromClient(clients.runtime, coreRelations);
      const answers = yield* Effect.forEach(world.principals, (principalId) => bothWays(runtime, world, principalId), {
        concurrency: 1,
      });

      for (const answer of answers) {
        expect(answer.function).toStrictEqual(answer.rule);
      }
      // Both answers occur: only the Counterparty-wide grant of this company admits the active address.
      const visible = answers.filter((answer) => answer.function.length > 0);
      expect(visible.map(({ principalId }) => principalId)).toStrictEqual([world.granted]);
      expect(visible[0]?.function).toStrictEqual([world.addresses[0]?.savedAddressId]);
    }),
  ).pipe(withStandInDatabaseClock),
);
