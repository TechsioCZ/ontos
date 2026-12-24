import { sql } from 'drizzle-orm';
import { Effect, Result } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import type { CommerceCustomerContextTransaction } from '../../src/database/types.ts';

const tenantId = 'ca000000-0000-4000-8000-000000000001';
const legalEntityId = 'ca000000-0000-4000-8000-000000000002';
const principalId = 'ca000000-0000-4000-8000-000000000003';
const invocationId = 'ca000000-0000-4000-8000-000000000004';
const COMPANY_CUSTOMERS = 2000;
/** The newest customer, as an import that has just created its profile finds it. */
const profileId = 'ca100000-0000-4000-8000-000000002000';
const recordedAt = '2030-01-01T10:00:00Z';

interface RowsRead extends Record<string, unknown> {
  readonly addresses: number;
  readonly assignments: number;
  readonly profiles: number;
}
interface Outcome extends Record<string, unknown> {
  readonly outcome: string;
  readonly resource_id: string | null;
}

const one = <Row>(rows: readonly Row[]): Row => {
  const [row] = rows;
  if (row === undefined) {
    throw new Error('Expected one routine result row');
  }
  return row;
};

/**
 * The rows each routine of a customer's import reads in a company that already holds 2,000 customers with one address
 * and one price group each. Measured on the previous routines, every one of them read the whole company.
 */
const before = {
  address: { addresses: 2 * COMPANY_CUSTOMERS, assignments: 0, profiles: COMPANY_CUSTOMERS + 1 },
  assign: { profiles: COMPANY_CUSTOMERS + 1 },
  evidence: { assignments: COMPANY_CUSTOMERS + 1 },
  inspect: { addresses: 0, assignments: 0, profiles: COMPANY_CUSTOMERS },
  receipt: { assignments: COMPANY_CUSTOMERS + 1 },
};
const after = {
  address: { addresses: 2, assignments: 0, profiles: 2 },
  assign: { profiles: 2 },
  evidence: { assignments: 1 },
  inspect: { addresses: 0, assignments: 0, profiles: 1 },
  receipt: { assignments: 1 },
};

const rowsRead = (transaction: CommerceCustomerContextTransaction) =>
  transaction
    .execute<RowsRead>(
      sql`select
        coalesce(sum(seq_tup_read + idx_tup_fetch) filter (where relname = 'customer_profiles'), 0)::integer as profiles,
        coalesce(sum(seq_tup_read + idx_tup_fetch) filter (where relname = 'saved_addresses'), 0)::integer as addresses,
        coalesce(sum(seq_tup_read + idx_tup_fetch)
          filter (where relname = 'customer_price_group_assignments'), 0)::integer as assignments
      from pg_catalog.pg_stat_xact_user_tables where schemaname = 'commerce_customer_context'`,
      'objects',
    )
    .pipe(Effect.map(one));

const countedCall = Effect.fn('CustomerImportCost.call')(function* countedCall(
  transaction: CommerceCustomerContextTransaction,
  statement: ReturnType<typeof sql>,
) {
  const start = yield* rowsRead(transaction);
  const result = one(yield* transaction.execute<Outcome>(statement, 'objects'));
  const end = yield* rowsRead(transaction);
  return {
    read: {
      addresses: end.addresses - start.addresses,
      assignments: end.assignments - start.assignments,
      profiles: end.profiles - start.profiles,
    },
    result,
  };
});

it.live('one customer of an import reads its own rows, however many customers the company holds', () =>
  Effect.scoped(
    Effect.gen(function* customerImportCost() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);
      const cleanup = admin.transaction((transaction) =>
        Effect.gen(function* cleanCompany() {
          yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
          for (const table of [
            'customer_price_group_assignment_receipts',
            'customer_price_group_assignments',
            'customer_profile_lifecycle_history',
            'saved_addresses',
            'retail_customer_profiles',
            'customer_profiles',
          ]) {
            yield* transaction.execute(
              sql`delete from ${sql.identifier('commerce_customer_context')}.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`,
            );
          }
        }),
      );
      yield* cleanup;
      yield* Effect.addFinalizer(() => cleanup.pipe(Effect.orDie));
      const customer = sql.raw(`('ca100000-0000-4000-8000-' || lpad(customer::text, 12, '0'))::uuid`);
      const company = sql`from generate_series(1, ${COMPANY_CUSTOMERS}::integer) as customer`;
      yield* admin.transaction((transaction) =>
        Effect.gen(function* seedCompany() {
          yield* transaction.execute(sql`
            insert into commerce_customer_context.customer_profiles
              (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
            select ${customer}, ${tenantId}::uuid, ${legalEntityId}::uuid, 'RETAIL', 'ACTIVE', 1 ${company}`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.retail_customer_profiles
              (retail_customer_profile_id, tenant_id, legal_entity_id, party_resource_id)
            select ${customer}, ${tenantId}::uuid, ${legalEntityId}::uuid, 'party-' || customer ${company}`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.customer_profile_lifecycle_history
              (tenant_id, legal_entity_id, customer_profile_id, revision, from_lifecycle, to_lifecycle,
               action_invocation_id, actor_principal_id, reason, recorded_at)
            select ${tenantId}::uuid, ${legalEntityId}::uuid, ${customer}, 1, null, 'ACTIVE', ${invocationId}::uuid,
              ${principalId}::uuid, 'Import cost', '2030-01-01T08:00:00Z'::timestamptz ${company}`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.saved_addresses
              (tenant_id, legal_entity_id, customer_profile_id, source_kind, purposes, address_line_1, locality,
               postal_code, country_code, last_action_invocation_id, last_actor_principal_id)
            select ${tenantId}::uuid, ${legalEntityId}::uuid, ${customer}, 'COMMERCE_ONLY', '["BILLING"]'::jsonb,
              'Street ' || customer, 'Praha', '11000', 'CZ', ${principalId}::uuid, ${principalId}::uuid ${company}`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.customer_price_group_assignments
              (tenant_id, legal_entity_id, customer_profile_id, price_group_module_id, price_group_resource_type,
               price_group_resource_id, catalog_revision, compatibility_contract_id, compatibility_contract_revision,
               definition_revision, effective_from, effective_to, lifecycle, revision, action_invocation_id,
               actor_principal_id, reason, recorded_at)
            select ${tenantId}::uuid, ${legalEntityId}::uuid, ${customer}, 'pricing.catalog',
              'pricing.catalog.price-group', 'wholesale', 1, 'commerce.customer-price-group-assignment.v1', 1, 1,
              '2030-01-01T08:00:00Z'::timestamptz, '2030-01-01T09:00:00Z'::timestamptz, 'ENDED', 1,
              ${invocationId}::uuid, ${principalId}::uuid, 'Import cost', '2030-01-01T08:00:00Z'::timestamptz
              ${company}`);
        }),
      );
      for (const table of ['customer_profiles', 'saved_addresses', 'customer_price_group_assignments']) {
        yield* admin.execute(sql`analyze ${sql.identifier('commerce_customer_context')}.${sql.identifier(table)}`);
      }

      const measured = yield* runtime.transaction((transaction) =>
        Effect.gen(function* importCustomer() {
          yield* transaction.execute(
            sql`select set_config('ontos.tenant_id', ${tenantId}, true),
              set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
          );
          const call = (statement: ReturnType<typeof sql>) => countedCall(transaction, statement);
          const address = (reference: string) =>
            call(sql`select outcome, saved_address_id as resource_id
              from commerce_customer_context.add_saved_address(
                ${tenantId}::uuid, ${legalEntityId}::uuid, ${reference}::text, 'RETAIL', null, 'COMMERCE_ONLY', null,
                array['DELIVERY']::text[], null, null, null,
                '{"addressLine1":"New Street 1","city":"Praha","postalCode":"11000","countryCode":"CZ"}'::jsonb,
                'Import cost', ${principalId}::uuid, ${invocationId}::uuid, null, null, null)`);
          const added = yield* address(profileId);
          const unknown = yield* address('not-a-stored-identity');
          const inspect = yield* call(sql`select outcome, profile_state as resource_id
            from commerce_customer_context.inspect_price_group_profile(
              ${tenantId}::uuid, ${legalEntityId}::uuid, ${profileId}::text, 'RETAIL', ${recordedAt}::timestamptz, null)`);
          const assign = yield* call(sql`select outcome, assignment_id as resource_id
            from commerce_customer_context.assign_price_group(
              ${tenantId}::uuid, ${legalEntityId}::uuid, ${profileId}::text, 'RETAIL', null, 'pricing.catalog',
              'pricing.catalog.price-group', 'wholesale', 1, 'commerce.customer-price-group-assignment.v1', 1, 1,
              ${recordedAt}::timestamptz, null, 1, 'Import cost', ${recordedAt}::timestamptz, ${principalId}::uuid,
              ${invocationId}::uuid)`);
          const receipt = yield* call(sql`select outcome, null::text as resource_id
            from commerce_customer_context.record_customer_price_group_assignment_receipt(
              ${tenantId}::uuid, ${legalEntityId}::uuid, ${invocationId}::uuid, ${principalId}::uuid,
              'commerce.customer-context.assign-customer-price-group', jsonb_build_object(
                'recordedPrincipalId', ${principalId}::text,
                'recordedActionKey', 'commerce.customer-context.assign-customer-price-group',
                'actionInvocationId', ${invocationId}::text,
                'profile', jsonb_build_object('tenantId', ${tenantId}::text, 'kind', 'RETAIL', 'resourceId', ${profileId}::text),
                'assignmentRef', jsonb_build_object('tenantId', ${tenantId}::text, 'resourceId', ${assign.result.resource_id}::text),
                'priceGroupRef', jsonb_build_object('tenantId', ${tenantId}::text, 'moduleId', 'pricing.catalog',
                  'resourceType', 'pricing.catalog.price-group', 'resourceId', 'wholesale'),
                'revision', 1))`);
          // A resent assignment reads the evidence its first acceptance was bound to.
          const evidence = yield* call(sql`select outcome, null::text as resource_id
            from commerce_customer_context.read_price_group_assignment_compatibility_evidence(
              ${tenantId}::uuid, ${legalEntityId}::uuid, ${assign.result.resource_id}::text)`);
          return { added, assign, evidence, inspect, receipt, unknown };
        }),
      );
      expect([
        measured.added.result.outcome,
        measured.unknown.result.outcome,
        measured.inspect.result.outcome,
        measured.assign.result.outcome,
        measured.receipt.result.outcome,
        measured.evidence.result.outcome,
      ]).toEqual(['ADDED', 'PROFILE_NOT_FOUND', 'CURRENT', 'ASSIGNED', 'RECORDED', 'LEGACY']);
      expect({
        address: measured.added.read,
        assign: { profiles: measured.assign.read.profiles },
        evidence: { assignments: measured.evidence.read.assignments },
        inspect: measured.inspect.read,
        receipt: { assignments: measured.receipt.read.assignments },
      }).toEqual(after);
      // Why the writer trims every line: a padded one breaks a CHECK constraint, which no retry can ever pass.
      const padded = yield* admin
        .execute(sql`insert into commerce_customer_context.saved_addresses
          (tenant_id, legal_entity_id, customer_profile_id, source_kind, purposes, address_line_1, locality,
           postal_code, country_code, last_action_invocation_id, last_actor_principal_id)
          values (${tenantId}::uuid, ${legalEntityId}::uuid, ${profileId}::uuid, 'COMMERCE_ONLY', '["BILLING"]'::jsonb,
            'New Street 1', 'Praha ', '11000', 'CZ', ${invocationId}::uuid, ${principalId}::uuid)`)
        .pipe(Effect.result);
      expect(Result.isFailure(padded)).toBe(true);
      expect(before.address.addresses / after.address.addresses).toBe(COMPANY_CUSTOMERS);
    }),
  ),
);
