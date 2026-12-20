import { sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { scopedRoutineInvokerFromTransaction } from '../../../../packages/core-runtime/src/db/scoped-routine.ts';
import {
  makeTestDatabaseFromClient,
  testDatabaseClients,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { CustomerProfileSourceFactsRequestSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { SavedAddressSourceBindingSchema } from '@app/commerce-customer-context-contracts/saved-address-source-bindings';
import {
  AddSavedAddressPayloadSchema,
  RemoveSavedAddressPayloadSchema,
  UpdateSavedAddressPayloadSchema,
} from '../../shared/domain/address-actions.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import type { CommerceCustomerContextTransaction } from '../../src/database/types.ts';
import { addressActionPersistenceForTransaction } from '../../src/persistence/address-persistence.ts';
import { readCustomerProfileSourceFacts } from '../../src/persistence/customer-profile-source-facts-persistence.ts';

const tenantId = 'ce000000-0000-4000-8000-000000000001';
const legalEntityId = 'ce000000-0000-4000-8000-000000000002';
const principalId = 'ce000000-0000-4000-8000-000000000003';
const profileId = 'ce100000-0000-4000-8000-000000000001';
const assignmentId = 'ce200000-0000-4000-8000-000000000001';
const priceGroupId = 'ce200000-0000-4000-8000-000000000002';
const invocation = (index: number) => `ce300000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`;
const scope = {
  authContextRef: 'better-auth-session:source-overwrite',
  authMethod: 'session',
  correlationId: 'source-overwrite',
  legalEntityId,
  principalId,
  tenantId,
} as const;

const profileRef = {
  moduleId: 'commerce.customer-context' as const,
  resourceId: profileId,
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
};
const profile = { kind: 'RETAIL' as const, profileRef };
const authority = {
  issuer: 'fixture-erp',
  mappingRevision: 'mapping-1',
  namespace: 'customers',
  recordType: 'customer',
  route: { id: 'customer-route', revision: 'route-1' },
};
const addressAuthority = {
  issuer: 'fixture-erp',
  mappingRevision: 'mapping-1',
  namespace: 'addresses',
  recordType: 'postal-address',
  route: { id: 'address-route', revision: 'route-1' },
};
const postalAddress = { addressLine1: '1 Source Street', city: 'Brno', countryCode: 'CZ', postalCode: '60200' };

const invokerFor = (transaction: CommerceCustomerContextTransaction) =>
  scopedRoutineInvokerFromTransaction((statement) => transaction.execute(statement, 'objects'), scope);

const assertion = (order: number, nativeAddressId?: string) => {
  const value = {
    effectId: `address-effect-${order}`,
    identity: {
      issuer: addressAuthority.issuer,
      namespace: addressAuthority.namespace,
      occurrenceId: `address-1-r${order}`,
      recordId: 'address-1',
      recordType: addressAuthority.recordType,
      routeRef: addressAuthority.route.id,
    },
    mappingRevision: addressAuthority.mappingRevision,
    order,
    purposes: ['DELIVERY'],
    revision: `r${order}`,
    routeRevision: addressAuthority.route.revision,
  };
  return nativeAddressId === undefined ? value : { ...value, nativeAddressId };
};

it.live('lets the source that created a customer read and overwrite its addresses, note and price group', () =>
  Effect.scoped(
    Effect.gen(function* sourceOverwrite() {
      const { admin: adminClient, runtime: runtimeClient } = yield* testDatabaseClients;
      const admin = yield* makeTestDatabaseFromClient(adminClient, commerceCustomerContextRelations);
      const runtime = yield* makeTestDatabaseFromClient(runtimeClient, commerceCustomerContextRelations);

      const tables = [
        'customer_price_group_assignments',
        'saved_address_source_receipts',
        'saved_address_source_bindings',
        'saved_address_source_routes',
        'saved_addresses',
        'customer_profile_ico_assertions',
        'customer_profile_source_bindings',
        'customer_profile_source_routes',
        'customer_profile_lifecycle_history',
        'retail_customer_profiles',
        'customer_profiles',
      ];
      const cleanup = () =>
        admin.transaction((transaction) =>
          Effect.gen(function* cleanFixtureScope() {
            yield* transaction.execute(sql`set local session_replication_role = 'replica'`);
            for (const table of tables) {
              yield* transaction.execute(
                sql`delete from commerce_customer_context.${sql.identifier(table)} where tenant_id = ${tenantId}::uuid`,
              );
            }
          }),
        );
      const inScope = <Value, Failure, Requirements>(
        operation: (transaction: CommerceCustomerContextTransaction) => Effect.Effect<Value, Failure, Requirements>,
      ) =>
        runtime.transaction((transaction) =>
          Effect.gen(function* scopedOperation() {
            yield* transaction.execute(
              sql`select set_config('ontos.tenant_id', ${tenantId}, true),
                           set_config('ontos.legal_entity_id', ${legalEntityId}, true)`,
              'objects',
            );
            return yield* operation(transaction);
          }),
        );
      const rows = (statement: ReturnType<typeof sql>) =>
        inScope((transaction) => transaction.execute(statement, 'objects'));

      yield* cleanup();
      yield* Effect.addFinalizer(() => cleanup().pipe(Effect.orDie));
      yield* admin.transaction((transaction) =>
        Effect.gen(function* createFixtures() {
          yield* transaction.execute(sql`
            insert into commerce_customer_context.customer_profiles
              (customer_profile_id, tenant_id, legal_entity_id, profile_kind, lifecycle, revision)
            values (${profileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, 'RETAIL', 'ACTIVE', 1)`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.retail_customer_profiles
              (retail_customer_profile_id, tenant_id, legal_entity_id, party_resource_id)
            values (${profileId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, 'party-source-1')`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.customer_profile_source_routes
              (tenant_id, legal_entity_id, route_id, route_revision, mapping_revision, issuer, namespace,
               record_type, principal_id, active)
            values (${tenantId}::uuid, ${legalEntityId}::uuid, ${authority.route.id}, ${authority.route.revision},
              ${authority.mappingRevision}, ${authority.issuer}, ${authority.namespace}, ${authority.recordType},
              ${principalId}::uuid, true)`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.customer_profile_source_bindings
              (tenant_id, legal_entity_id, issuer, namespace, record_type, record_id, customer_profile_id,
               party_resource_id, profile_kind, source_intent, source_occurrence_id, source_order, source_revision)
            values (${tenantId}::uuid, ${legalEntityId}::uuid, ${authority.issuer}, ${authority.namespace},
              ${authority.recordType}, 'ABRA-42', ${profileId}::uuid, 'party-source-1', 'RETAIL', '{}'::jsonb,
              'ABRA-42-r1', 1, 'r1')`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.saved_address_source_routes
              (tenant_id, legal_entity_id, route_ref, route_revision, mapping_revision, issuer, namespace,
               record_type, principal_id, active)
            values (${tenantId}::uuid, ${legalEntityId}::uuid, ${addressAuthority.route.id},
              ${addressAuthority.route.revision}, ${addressAuthority.mappingRevision}, ${addressAuthority.issuer},
              ${addressAuthority.namespace}, ${addressAuthority.recordType}, ${principalId}::uuid, true)`);
          yield* transaction.execute(sql`
            insert into commerce_customer_context.customer_price_group_assignments
              (customer_price_group_assignment_id, tenant_id, legal_entity_id, customer_profile_id,
               price_group_module_id, price_group_resource_type, price_group_resource_id, catalog_revision,
               compatibility_contract_id, compatibility_contract_revision, definition_revision, effective_from,
               lifecycle, revision, action_invocation_id, actor_principal_id, reason)
            values (${assignmentId}::uuid, ${tenantId}::uuid, ${legalEntityId}::uuid, ${profileId}::uuid,
              'pricing.price-group-catalog', 'pricing.price-group-catalog.price-group', ${priceGroupId}, 1,
              'fixture-contract', 1, 1, '2026-11-07T00:00:00Z'::timestamptz, 'ACTIVE', 1,
              ${invocation(1)}::uuid, ${principalId}::uuid, 'Fixture')`);
        }),
      );

      const addPayload = yield* Schema.decodeUnknownEffect(AddSavedAddressPayloadSchema)({
        companyName: 'Source Company',
        label: 'Warehouse',
        origin: { kind: 'COMMERCE_ONLY', postalAddress },
        phone: '+420 601 000 001',
        profile,
        purposes: ['DELIVERY'],
        reason: 'Source address',
        recipientName: 'Jana Source',
      });
      const add = (index: number) =>
        inScope((transaction) =>
          addressActionPersistenceForTransaction(invokerFor(transaction), scope).add(addPayload, {
            actionInvocationId: invocation(index),
            principalId,
          }),
        );
      const added = yield* add(2);
      expect(added.address).toMatchObject({
        companyName: 'Source Company',
        phone: '+420 601 000 001',
        recipientName: 'Jana Source',
        revision: 1,
      });
      const addressId = added.address.savedAddressRef.resourceId;

      const authorize = (operation: 'ADD' | 'UPDATE', order: number, savedAddressId?: string) =>
        rows(sql`select outcome from commerce_customer_context.authorize_saved_address_source(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${principalId}::uuid, ${invocation(20 + order)}::uuid,
          ${`commerce.customer-context.${operation.toLowerCase()}-saved-address`}, ${'a'.repeat(64)},
          ${JSON.stringify({
            operation,
            profile,
            purposes: ['DELIVERY'],
            savedAddressRef: savedAddressId === undefined ? undefined : { resourceId: savedAddressId },
            source: assertion(order, savedAddressId),
          })}::jsonb)`);
      const record = (order: number, savedAddressId: string, revision: number) =>
        rows(sql`select outcome from commerce_customer_context.record_saved_address_source_receipt(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${principalId}::uuid, ${invocation(30 + order)}::uuid,
          'commerce.customer-context.add-saved-address', ${'b'.repeat(64)}, ${scope.authContextRef},
          ${JSON.stringify(assertion(order))}::jsonb,
          ${JSON.stringify({
            actionInvocationId: invocation(30 + order),
            operation: 'ADD',
            outcome: 'ADDED',
            profile,
            requestHash: 'b'.repeat(64),
            revision,
            savedAddressRef: { resourceId: savedAddressId, tenantId },
          })}::jsonb)`);
      expect(yield* authorize('ADD', 1)).toEqual([{ outcome: 'AUTHORIZED' }]);
      expect(yield* record(1, addressId, 1)).toEqual([{ outcome: 'RECORDED' }]);

      const bindings = () =>
        rows(sql`select outcome, result from commerce_customer_context.read_saved_address_source_bindings(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${principalId}::uuid,
          ${JSON.stringify({ ...addressAuthority, occurrenceId: 'read', profile })}::jsonb)`).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Array(
                Schema.Struct({
                  outcome: Schema.Literal('AVAILABLE'),
                  result: Schema.Struct({ addresses: Schema.Array(SavedAddressSourceBindingSchema) }),
                }),
              ),
            ),
          ),
          Effect.map(([row]) => row?.result.addresses),
        );
      expect(yield* bindings()).toMatchObject([
        {
          companyName: 'Source Company',
          lifecycle: 'ACTIVE',
          originKind: 'COMMERCE_ONLY',
          phone: '+420 601 000 001',
          postalAddress,
          recipientName: 'Jana Source',
          recordId: 'address-1',
          revision: 1,
          sourceOrder: 1,
        },
      ]);

      // A reader of the source's customer profiles may compare the addresses; nobody else may.
      const readerId = '00000000-0000-4000-8000-0000000000aa';
      const readAs = (reader: string) =>
        rows(sql`select outcome from commerce_customer_context.read_saved_address_source_bindings(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${reader}::uuid,
          ${JSON.stringify({ ...addressAuthority, occurrenceId: 'read', profile })}::jsonb)`);
      expect(yield* readAs(readerId)).toEqual([{ outcome: 'SOURCE_AUTHORITY_DENIED' }]);
      // The reader is listed on a profile route of the same source the addresses come from.
      yield* admin.transaction((transaction) =>
        transaction.execute(sql`
          insert into commerce_customer_context.customer_profile_source_routes
            (tenant_id, legal_entity_id, route_id, route_revision, mapping_revision, issuer, namespace,
             record_type, principal_id, source_reader_principal_ids, active)
          values (${tenantId}::uuid, ${legalEntityId}::uuid, 'reader-route', 'route-1', 'mapping-1',
            ${addressAuthority.issuer}, ${addressAuthority.namespace}, ${addressAuthority.recordType},
            ${principalId}::uuid, array[${readerId}::uuid], true)`),
      );
      expect(yield* readAs(readerId)).toEqual([{ outcome: 'AVAILABLE' }]);

      // A person edits the bound address by hand, stating the whole recipient: the phone left out is cleared.
      const edit = yield* Schema.decodeUnknownEffect(UpdateSavedAddressPayloadSchema)({
        expectedRevision: 1,
        profile,
        reason: 'Hand edit',
        recipient: { companyName: 'Source Company', recipientName: 'Petr Hand' },
        savedAddressRef: added.address.savedAddressRef,
      });
      const edited = yield* inScope((transaction) =>
        addressActionPersistenceForTransaction(invokerFor(transaction), scope).update(edit, {
          actionInvocationId: invocation(3),
          principalId,
        }),
      );
      expect(edited.outcome).toBe('UPDATED');
      expect(edited.address).toMatchObject({ companyName: 'Source Company', recipientName: 'Petr Hand', revision: 2 });
      expect(edited.address.phone).toBeUndefined();
      // The hand edit does not fence the binding's own source.
      expect(yield* authorize('UPDATE', 2, addressId)).toEqual([{ outcome: 'AUTHORIZED' }]);
      expect(yield* authorize('ADD', 2)).toEqual([{ outcome: 'TARGET_ALREADY_BOUND' }]);

      const removal = yield* Schema.decodeUnknownEffect(RemoveSavedAddressPayloadSchema)({
        expectedRevision: 2,
        profile,
        reason: 'Hand removal',
        savedAddressRef: added.address.savedAddressRef,
      });
      yield* inScope((transaction) =>
        addressActionPersistenceForTransaction(invokerFor(transaction), scope).remove(removal, {
          actionInvocationId: invocation(4),
          principalId,
        }),
      );
      expect(yield* bindings()).toMatchObject([{ lifecycle: 'REMOVED', sourceOrder: 1 }]);
      expect(yield* authorize('ADD', 1)).not.toEqual([{ outcome: 'AUTHORIZED' }]);
      expect(yield* authorize('ADD', 3)).toEqual([{ outcome: 'AUTHORIZED' }]);
      const restored = yield* add(5);
      expect(restored.outcome).toBe('ADDED');
      const restoredId = restored.address.savedAddressRef.resourceId;
      expect(yield* record(3, restoredId, 1)).toEqual([{ outcome: 'RECORDED' }]);
      expect(yield* bindings()).toMatchObject([
        { lifecycle: 'ACTIVE', savedAddressRef: { resourceId: restoredId }, sourceOrder: 3 },
      ]);

      const note = (value: string | null, recordId = 'ABRA-42') =>
        rows(sql`select outcome, changed from commerce_customer_context.set_customer_profile_note(
          ${tenantId}::uuid, ${legalEntityId}::uuid, ${principalId}::uuid,
          ${JSON.stringify({
            note: value,
            profileRef: { ...profileRef, kind: 'RETAIL' },
            source: { ...authority, recordId },
          })}::jsonb)`);
      expect(yield* note('Pays late')).toEqual([{ changed: true, outcome: 'APPLIED' }]);
      expect(yield* note('Pays late')).toEqual([{ changed: false, outcome: 'APPLIED' }]);
      expect(yield* note('Other', 'ABRA-43')).toEqual([{ changed: false, outcome: 'PROFILE_INELIGIBLE' }]);

      const factsInput = yield* Schema.decodeUnknownEffect(CustomerProfileSourceFactsRequestSchema)({
        ...authority,
        profileRefs: [
          { ...profileRef, kind: 'RETAIL' },
          { ...profileRef, kind: 'RETAIL', resourceId: invocation(99) },
        ],
      });
      const facts = () =>
        inScope((transaction) => readCustomerProfileSourceFacts(invokerFor(transaction), scope, factsInput));
      expect(yield* facts()).toEqual({
        items: [
          {
            note: 'Pays late',
            partyRef: {
              moduleId: 'party.registry',
              resourceId: 'party-source-1',
              resourceType: 'party.registry.party',
              tenantId,
            },
            priceGroupAssignment: {
              assignmentRef: {
                moduleId: 'commerce.customer-context',
                resourceId: assignmentId,
                resourceType: 'commerce.customer-context.customer-price-group-assignment',
                tenantId,
              },
              effectiveFrom: '2026-11-07T00:00:00.000Z',
              priceGroupRef: {
                moduleId: 'pricing.price-group-catalog',
                resourceId: priceGroupId,
                resourceType: 'pricing.price-group-catalog.price-group',
                tenantId,
              },
              revision: 1,
            },
            profileRef: { ...profileRef, kind: 'RETAIL' },
            recordId: 'ABRA-42',
          },
        ],
      });
      // The source may end an ICO only when its principal set it and no other source record shares the profile.
      const icoSetBySource = () => facts().pipe(Effect.map(({ items }) => items[0]?.icoSetBySource ?? false));
      yield* admin.execute(sql`
        insert into commerce_customer_context.customer_profile_ico_assertions
          (tenant_id, customer_profile_id, revision, effect_id, is_current, effective_at, normalized_value,
           assertion, intent, action_invocation_id, actor_principal_id, recorded_at)
        values (${tenantId}::uuid, ${profileId}::uuid, 1, 'ico-effect-1', true, '2026-11-07T00:00:00Z'::timestamptz,
          '27074358', '{}'::jsonb, '{"organizationCommand":{}}'::jsonb, ${invocation(6)}::uuid,
          ${principalId}::uuid, '2026-11-07T00:00:00Z'::timestamptz)`);
      expect((yield* facts()).items).toMatchObject([{ ico: '27074358', icoRevision: 1, icoSetBySource: true }]);
      yield* admin.execute(sql`
        insert into commerce_customer_context.customer_profile_source_bindings
          (tenant_id, legal_entity_id, issuer, namespace, record_type, record_id, customer_profile_id,
           party_resource_id, profile_kind, source_intent, source_occurrence_id, source_order, source_revision)
        values (${tenantId}::uuid, ${legalEntityId}::uuid, ${authority.issuer}, ${authority.namespace},
          ${authority.recordType}, 'ABRA-44', ${profileId}::uuid, 'party-source-1', 'RETAIL', '{}'::jsonb,
          'ABRA-44-r1', 1, 'r1')`);
      expect(yield* icoSetBySource()).toBe(false);
      yield* admin.execute(sql`delete from commerce_customer_context.customer_profile_source_bindings
        where tenant_id = ${tenantId}::uuid and record_id = 'ABRA-44'`);
      // A route of another source under the same principal, bound to the same profile, owns nothing of this ICO.
      yield* admin.execute(sql`
        insert into commerce_customer_context.customer_profile_source_routes
          (tenant_id, legal_entity_id, route_id, route_revision, mapping_revision, issuer, namespace,
           record_type, principal_id, active)
        values (${tenantId}::uuid, ${legalEntityId}::uuid, 'other-route', ${authority.route.revision},
          ${authority.mappingRevision}, 'other-erp', ${authority.namespace}, ${authority.recordType},
          ${principalId}::uuid, true)`);
      yield* admin.execute(sql`
        insert into commerce_customer_context.customer_profile_source_bindings
          (tenant_id, legal_entity_id, issuer, namespace, record_type, record_id, customer_profile_id,
           party_resource_id, profile_kind, source_intent, source_occurrence_id, source_order, source_revision)
        values (${tenantId}::uuid, ${legalEntityId}::uuid, 'other-erp', ${authority.namespace},
          ${authority.recordType}, 'ABRA-42', ${profileId}::uuid, 'party-source-1', 'RETAIL', '{}'::jsonb,
          'other-42-r1', 1, 'r1')`);
      expect(yield* icoSetBySource()).toBe(false);
      const otherSource = yield* inScope((transaction) =>
        readCustomerProfileSourceFacts(invokerFor(transaction), scope, {
          ...factsInput,
          issuer: 'other-erp',
          route: { ...factsInput.route, id: 'other-route' },
        }),
      );
      expect(otherSource.items).toMatchObject([{ ico: '27074358' }]);
      expect(otherSource.items[0]?.icoSetBySource).toBeUndefined();
      yield* admin.execute(sql`delete from commerce_customer_context.customer_profile_source_bindings
        where tenant_id = ${tenantId}::uuid and issuer = 'other-erp'`);
      expect(yield* icoSetBySource()).toBe(true);
      yield* admin.execute(sql`update commerce_customer_context.customer_profile_ico_assertions
        set actor_principal_id = ${invocation(7)}::uuid where tenant_id = ${tenantId}::uuid`);
      expect(yield* icoSetBySource()).toBe(false);
      yield* admin.execute(
        sql`update commerce_customer_context.customer_profile_source_routes set active = false
              where tenant_id = ${tenantId}::uuid`,
      );
      expect(yield* Effect.flip(facts())).toMatchObject({ code: 'read_permission_denied' });
    }),
  ),
);
