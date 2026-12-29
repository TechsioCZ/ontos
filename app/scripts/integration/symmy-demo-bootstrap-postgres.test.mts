import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { sql } from 'drizzle-orm';
import { expect, it } from 'effect-rstest';
import { ConfigProvider, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { AccessWorkloadBindingSourceLive } from '../../packages/core-runtime/src/access/workloads/bindings.ts';
import { CoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../../packages/core-runtime/src/db/database-identities.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../packages/core-runtime/src/testing/isolated-native-database.ts';
import { provisionStockItemOperation } from '../../verticals/symmy-integration/src/persistence/symmy-product-plan.ts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from '../application-composition-authority-publication.mts';
import { stageWorkloadBindingIds } from '../demo/register-stage-workloads.mts';
import { SymmyFixtureExecutionPlanSchema } from '../../verticals/symmy-integration/shared/domain/symmy-job-execution.ts';
import {
  bootstrapSymmyDemoCustomerAuthority,
  buildSymmyDemoCustomerRoutes,
  readSymmyDemoCustomerEnvironment,
  SYMMY_DEMO_CUSTOMERS_ROUTE,
  SYMMY_DEMO_GROUPS_ROUTE,
  SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
  symmyDemoCustomerInternalWorkloadDeclarations,
  SymmyDemoCustomerAuthorityLive,
  SymmyDemoCustomerDiscoveryLive,
} from '../demo/symmy-demo-customer-authority.mts';
import {
  bootstrapSymmyDemoExchangeAuthority,
  SYMMY_DEMO_EXCHANGE_PRODUCTS_ROUTE,
  SymmyDemoExchangeAuthorityLive,
  symmyDemoExchangeScope,
} from '../demo/symmy-demo-exchange-authority.mts';
import {
  bootstrapSymmyDemoInventoryAuthority,
  SymmyDemoInventoryAuthorityLive,
} from '../demo/symmy-demo-inventory-authority.mts';

const { legalEntityId, principalId, tenantId } = symmyDemoExchangeScope;
const ownerId = 'b0000000-0000-4000-8000-000000000001';
const scopeId = 'b0000000-0000-4000-8000-000000000002';
const membershipId = 'b0000000-0000-4000-8000-000000000003';
const productSourceId = 'b0000000-0000-4000-8000-000000000004';
const productReadRouteId = 'b0000000-0000-4000-8000-000000000005';
const revision = 'v1';
// An earlier bootstrap release repaired a revoked deterministic Privacy check binding with a fresh active row.
const stalePrivacy = {
  bindingId: 'b0000000-0000-4000-8000-0000000000aa',
  incarnation: 'b0000000-0000-4000-8000-0000000000ab',
};

const seedScope = Effect.fn('SymmyDemoBootstrap.seedScope')(function* seedScope(admin: PgClient.PgClient) {
  yield* admin`insert into core.tenants (tenant_id,name,slug,status,default_locale)
    values (${tenantId},'Stage bootstrap fixture','stage-bootstrap-fixture','active','en')`;
  yield* admin`insert into core.legal_entities (legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
    values (${legalEntityId},${tenantId},'Stage bootstrap fixture','CZ','STAGE_BOOTSTRAP_FIXTURE','active')`;
  yield* admin`insert into core.principals (principal_id,tenant_id,kind,status,display_name)
    values (${ownerId},${tenantId},'human','active','Stage fixture owner'),
      (${principalId},${tenantId},'integration','active','Stage fixture integration')`;
  const retiredPrivacy = stageWorkloadBindingIds(tenantId, principalId, 'privacy.core.source-processing-check');
  yield* admin`insert into core.access_workload_bindings
    (binding_id,incarnation,tenant_id,principal_id,workload_key,status,revoked_at)
    values (${retiredPrivacy.bindingId},${retiredPrivacy.bindingIncarnation},${tenantId},${principalId},
      'privacy.core.source-processing-check','revoked',clock_timestamp())`;
  // This release must retire a stale active binding too, so the integration is not classified as internal.
  yield* admin`insert into core.access_workload_bindings
    (binding_id,incarnation,tenant_id,principal_id,workload_key,status)
    values (${stalePrivacy.bindingId},${stalePrivacy.incarnation},${tenantId},${principalId},
      'privacy.core.source-processing-check','active')`;
  yield* admin`insert into core.access_scopes (scope_id,tenant_id,tenant_context_id)
    values (${scopeId},${tenantId},${tenantId})`;
  yield* admin`insert into core.access_scope_fences (scope_id,tenant_id,state,revision)
    values (${scopeId},${tenantId},'Ready',1)`;
  yield* admin`insert into core.access_memberships
    (membership_id,tenant_id,scope_id,principal_id,recorded_by,kind,status,valid_from)
    values (${membershipId},${tenantId},${scopeId},${ownerId},${ownerId},'owner','active',clock_timestamp())`;
  const modules = new Set([
    'commerce.inventory',
    ...symmyDemoCustomerInternalWorkloadDeclarations.map(({ moduleKey }) => moduleKey),
  ]);
  for (const moduleKey of modules) {
    yield* admin`insert into core.tenant_module_states (tenant_id,module_key,state)
      values (${tenantId},${moduleKey},'active')`;
  }
  // The released job executor, not a separate system principal per receiver, holds the customer bindings.
  const workerId = 'b0000000-0000-4000-8000-000000000006';
  const workerKey = 'integration.symmy.execute-symmy-job';
  yield* admin`insert into core.principals (principal_id,tenant_id,kind,status,display_name,system_workload_key)
    values (${workerId},${tenantId},'system','active','Symmy job worker',${workerKey})`;
  for (const key of [
    workerKey,
    'commerce.customer-context.source-read',
    'commerce.customer-context.source-write',
    'pricing.price-group-catalog.source-read',
  ]) {
    yield* admin`insert into core.access_workload_bindings (binding_id,incarnation,tenant_id,principal_id,workload_key,status)
      values (gen_random_uuid(),gen_random_uuid(),${tenantId},${workerId},${key},'active')`;
  }
  return yield* Effect.void;
});

const seedRoutes = Effect.fn('SymmyDemoBootstrap.seedRoutes')(function* seedRoutes(admin: PgClient.PgClient) {
  for (const [routeKey, routeId, sourceRouteId, company, entityKind, moduleId, entrypointKey] of [
    [
      'customerGroupsBatch',
      SYMMY_DEMO_GROUPS_ROUTE,
      SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
      legalEntityId,
      'CUSTOMER_GROUP',
      'commerce.customer-context',
      'commerce.customer-context.apply-customer-group-definition-source',
    ],
    [
      'productsBatch',
      SYMMY_DEMO_EXCHANGE_PRODUCTS_ROUTE,
      productSourceId,
      legalEntityId,
      'PRODUCT',
      'commerce.catalog',
      'commerce.catalog.create-product',
    ],
    [
      'adminProducts',
      productReadRouteId,
      productSourceId,
      null,
      'PRODUCT',
      'commerce.catalog',
      'commerce.catalog.api.product-source-page',
    ],
  ] as const) {
    const plan = {
      items: [
        {
          effects: [
            { effectKey: 'original', operation: { entrypointKey, moduleId, schemaVersion: '1' } },
            ...(routeKey === 'productsBatch'
              ? [{ effectKey: 'source-stock-provision', operation: provisionStockItemOperation }]
              : []),
          ],
          itemKey: 'source-template',
          source: { entityKind, issuerId: 'symmy-akros', sourceNamespace: 'akros-erp', sourceRecordId: 'fixture' },
        },
      ],
      sourceMappingVersion: revision,
      sourceRouteId,
      sourceRouteRevision: revision,
    };
    yield* admin`insert into symmy_integration.job_routes
      (tenant_id, legal_entity_id, principal_id, route_id, route_key, route_revision, mapping_version,
        fixture_ids, fixture_plan, active)
      values (${tenantId},${company},${principalId},${routeId},${routeKey},${revision},${revision},
        array['source-template'],${admin.json(plan)},true)`;
  }
  // The customers route as the bootstrap enrolled it before the Party name update and the TAX buyer VAT handoff.
  const customers = (yield* buildSymmyDemoCustomerRoutes(principalId, [])).find(
    ({ routeKey }) => routeKey === 'customersBatch',
  );
  if (customers === undefined) {
    return yield* Effect.die('The bootstrap builds no customers route');
  }
  const current = yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(customers.configuration);
  const earlier = {
    ...current,
    items: current.items.map((item) => ({
      ...item,
      effects: item.effects.slice(0, 7),
    })),
  };
  yield* admin`insert into symmy_integration.job_routes
    (tenant_id, legal_entity_id, principal_id, route_id, route_key, route_revision, mapping_version,
      fixture_ids, fixture_plan, lifecycle_policy, active)
    values (${tenantId},${legalEntityId},${principalId},${SYMMY_DEMO_CUSTOMERS_ROUTE},'customersBatch',${revision},
      ${revision},array['INTERNAL_C14'],${admin.json(earlier)},${admin.json(customers.lifecyclePolicy ?? null)},true)`;
  return yield* Effect.void;
});

const stableAuthority = (admin: PgClient.PgClient) =>
  Effect.all({
    bindings: admin`select * from core.access_workload_bindings where tenant_id=${tenantId} order by binding_id`,
    companies: admin`select * from core.access_workload_company_bindings
      where tenant_id=${tenantId} order by company_binding_id`,
    groupSources: admin`select route_id, generation, source_reader_principal_ids
      from commerce_customer_context.customer_group_definition_source_routes
      where tenant_id=${tenantId} order by route_id`,
    policies: admin`select policy_id, policy_record from privacy.demo_source_processing_policies
      where tenant_id=${tenantId} order by policy_id`,
    profileSources: admin`select route_id, generation, source_reader_principal_ids
      from commerce_customer_context.customer_profile_source_routes
      where tenant_id=${tenantId} order by route_id`,
    routeEpochs: admin`select route_id, change_token, legal_entity_id, fixture_plan from symmy_integration.job_routes
      where tenant_id=${tenantId} order by route_id`,
    routeHistory: admin`select route_id,change_token from symmy_integration.route_enrollment_records
      where tenant_id=${tenantId} order by route_id,change_token`,
  });

const sessionRole = (database: (typeof CoreDatabase)['Service']) =>
  database.executor.execute<{ readonly role: string }>(sql`select current_user as role`, 'objects');
const enrollment = Layer.succeed(DatabaseIdentityEnrollmentContext, APP_DATABASE_IDENTITY_ENROLLMENT);
const hostAdmin = AccessWorkloadBindingSourceLive.pipe(
  Layer.provideMerge(ApplicationCompositionAuthorityAdminDatabaseLive),
  Layer.provide(enrollment),
);
const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.merge(NodeCrypto.layer),
);

const bootstrapsScenario = Effect.gen(function* bootstraps() {
  const { connections } = yield* makeIsolatedNativeDatabaseFixture({
    databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
    mode: 'schema-only',
    purpose: 'demo-symmy-authority-bootstrap',
  });
  const admin = yield* PgClient.make({ url: Redacted.make(connections.admin.connectionString) });
  yield* seedScope(admin);
  yield* seedRoutes(admin);
  yield* Effect.gen(function* withHostAdmin() {
    const host = yield* Layer.build(hostAdmin);
    yield* Effect.gen(function* runStageAuthority() {
      const adminDatabase = yield* CoreDatabase;
      expect(yield* sessionRole(adminDatabase)).toEqual([{ role: connections.admin.user }]);
      // Run their entry-point effects in host order, sharing the memo map to exercise the collision case.
      const inventory = yield* Layer.build(SymmyDemoInventoryAuthorityLive);
      const inventoryBoot = Effect.gen(function* inventoryBoot() {
        expect(yield* sessionRole(yield* CoreDatabase)).toEqual([{ role: connections.runtime.user }]);
        return yield* bootstrapSymmyDemoInventoryAuthority;
      }).pipe(Effect.provideContext(inventory));
      const firstInventory = yield* inventoryBoot;
      const customer = yield* Layer.build(SymmyDemoCustomerAuthorityLive);
      const customerBoot = Effect.gen(function* customerBoot() {
        expect(yield* sessionRole(yield* CoreDatabase)).toEqual([{ role: connections.runtime.user }]);
        return yield* bootstrapSymmyDemoCustomerAuthority('apply');
      }).pipe(Effect.provideContext(customer));
      const firstCustomer = yield* customerBoot;
      const activePrivacy = yield* admin`select binding_id as "bindingId"
        from core.access_workload_bindings
        where tenant_id=${tenantId} and principal_id=${principalId}
          and workload_key='privacy.core.source-processing-check' and status='active'`;
      expect(activePrivacy).toHaveLength(0);
      const activePrivacyIntake = yield* admin`select binding_id as "bindingId"
        from core.access_workload_bindings
        where tenant_id=${tenantId} and principal_id=${principalId}
          and workload_key='privacy.core.source-processing-intake' and status='active'`;
      expect(activePrivacyIntake).toHaveLength(1);
      const [staleBinding] = yield* admin`select status from core.access_workload_bindings
        where tenant_id=${tenantId} and binding_id=${stalePrivacy.bindingId}`;
      expect(staleBinding?.['status']).toBe('revoked');
      // The next boot discovers the writers this boot's post-migration enrollment registered.
      const discovery = yield* Layer.build(SymmyDemoCustomerDiscoveryLive);
      const discover = readSymmyDemoCustomerEnvironment.pipe(Effect.provideContext(discovery));
      const firstDiscovery = yield* discover;
      expect(firstDiscovery.identities.integrationPrincipalId).toBe(principalId);
      // The enclosing reader cannot see the first exchange grants until the exchange transaction commits.
      const exchange = yield* Layer.build(SymmyDemoExchangeAuthorityLive);
      const exchangeBoot = bootstrapSymmyDemoExchangeAuthority('apply').pipe(Effect.provideContext(exchange));
      const firstExchange = yield* exchangeBoot;
      const firstState = yield* stableAuthority(admin);
      expect(firstInventory.outcome).toBe('ENROLLED');
      expect(
        yield* admin`select p.system_workload_key as job, cb.legal_entity_id as company
        from core.access_workload_bindings b join core.principals p using (tenant_id,principal_id)
        left join core.access_workload_company_bindings cb on cb.tenant_id=b.tenant_id and cb.workload_binding_id=b.binding_id
        where b.tenant_id=${tenantId} and b.workload_key='commerce.inventory.source-provision' and b.status='active'
        order by p.system_workload_key`,
      ).toEqual([
        { company: null, job: 'commerce.inventory.source-provision' },
        { company: null, job: 'integration.symmy.execute-symmy-job' },
      ]);
      expect(firstExchange.routes.map(({ outcome }) => outcome)).toEqual(['replaced', 'replaced']);
      expect(firstCustomer.receipts).toHaveLength(2);
      // The customers route an earlier release enrolled is brought to the operations its organization plan needs.
      const [customersRoute] = yield* admin`select fixture_plan #> '{items,0,effects}' as effects
        from symmy_integration.job_routes where tenant_id=${tenantId} and route_id=${SYMMY_DEMO_CUSTOMERS_ROUTE}`;
      expect(customersRoute?.['effects']).toContainEqual({
        effectKey: 'operation-7',
        operation: {
          entrypointKey: 'party.registry.update-party',
          moduleId: 'party.registry',
          schemaVersion: '1',
        },
      });
      expect(customersRoute?.['effects']).toContainEqual({
        effectKey: 'operation-8',
        operation: {
          entrypointKey: 'commerce.tax.import-buyer-vat-status',
          moduleId: 'commerce.tax',
          schemaVersion: '1',
        },
      });
      expect(
        yield* admin`select change, stated_operator_ref as "operator" from symmy_integration.route_enrollment_records
          where tenant_id=${tenantId} and route_id=${SYMMY_DEMO_CUSTOMERS_ROUTE}`,
      ).toEqual([{ change: 'replace', operator: 'ontos:stage:symmy-demo-customer-authority:v1' }]);
      // The customers route's retention is route data the bootstrap recorded with it.
      expect(
        yield* admin`select policy_id as "policyId", retention_ms::float8 as "retentionMs"
          from symmy_integration.route_retention_policies
          where tenant_id=${tenantId} and route_id=${SYMMY_DEMO_CUSTOMERS_ROUTE}`,
      ).toEqual([{ policyId: 'akros-symmy-customers', retentionMs: 2_592_000_000 }]);
      expect(yield* discover).toEqual(firstDiscovery);
      const secondInventory = yield* inventoryBoot;
      expect(secondInventory.outcome).toBe('ALREADY_ENROLLED');
      expect(secondInventory.bindingId).toBe(firstInventory.bindingId);
      // The owner-decided Privacy authorizations of the customers route and of the group membership source are written
      // once and verified afterwards.
      expect(firstCustomer.privacyAuthority.outcome).toBe('created');
      expect(firstCustomer.membershipPrivacyAuthority.outcome).toBe('created');
      expect(
        yield* admin`select lifecycle, source_route_ref as "routeRef" from privacy.source_processing_authorizations
          where tenant_id=${tenantId} order by source_namespace`,
      ).toEqual([
        { lifecycle: 'ACTIVE', routeRef: SYMMY_DEMO_CUSTOMERS_ROUTE },
        { lifecycle: 'ACTIVE', routeRef: SYMMY_DEMO_GROUPS_SOURCE_ROUTE },
      ]);
      expect(yield* customerBoot).toEqual({
        ...firstCustomer,
        membershipPrivacyAuthority: { ...firstCustomer.membershipPrivacyAuthority, outcome: 'verified' },
        privacyAuthority: { ...firstCustomer.privacyAuthority, outcome: 'verified' },
      });
      // ON CONFLICT DO NOTHING would preserve the rows but still contend on the tenant authority fence.
      // Reject even attempted inserts on a boot that should only read the existing grants.
      yield* admin`create function public.reject_exchange_reinsert() returns trigger language plpgsql as $$
        begin raise exception 'Unexpected write to a verified grant'; end $$`;
      yield* admin`create trigger reject_exchange_reinsert before insert on core.access_workload_bindings
        for each statement execute function public.reject_exchange_reinsert()`;
      yield* admin`create trigger reject_exchange_reinsert before insert on core.access_workload_company_bindings
        for each statement execute function public.reject_exchange_reinsert()`;
      const secondExchange = yield* exchangeBoot;
      expect(secondExchange.grants).toEqual(firstExchange.grants);
      expect(secondExchange.routes.map(({ outcome }) => outcome)).toEqual(['verified', 'verified']);
      yield* bootstrapSymmyDemoExchangeAuthority('verify').pipe(Effect.provideContext(exchange));
      expect(yield* stableAuthority(admin)).toEqual(firstState);
      return yield* Effect.void;
    }).pipe(Effect.provideContext(host));
  }).pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        DATABASE_ADMIN_URL: connections.admin.connectionString,
        DATABASE_URL: connections.runtime.connectionString,
        ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
      }),
    ),
  );
  return yield* Effect.void;
});

it.layer(services, { excludeTestServices: true })((suite) => {
  suite.effect(
    'bootstraps AKROS twice under a prebuilt admin database and preserves native grants and route epochs',
    () => bootstrapsScenario.pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), Effect.scoped),
  );
});
