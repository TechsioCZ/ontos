/**
 * The whole AKROS customer import, end to end: the Shell's Symmy ingress, governed dispatch, the owner job admission
 * with its Privacy intake, the job worker and the Party, Customer Context and Privacy owners, each a real process,
 * after the REAL boot bootstrap (`bootstrapSymmyDemoCustomerAuthority('apply')`, self-check included) provisioned the
 * environment. The test seeds only what the bootstrap finds on a deployment (the tenant, its company and owner, the
 * modules, the integration and its key, the groups route, the system principals the normal release publishes) and,
 * for the STABLE-shaped database, the history STABLE carried into the release of 2026-12-17: the customers route as
 * the bootstrap of 2026-11-23 enrolled it, the receiver aliases earlier releases left on the integration, an
 * operator's Privacy authorization without the native receiver, and a job an earlier release left running with its
 * Party created but no customer profile. Every documented customer must end as a finished job and a customer Symmy
 * reads back.
 */
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';

import { PgClient } from '@effect/sql-pg';
import { expect } from 'effect-rstest';
import {
  Clock,
  Config,
  ConfigProvider,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schema,
  Stream,
} from 'effect';
import { HttpBody, HttpClient } from 'effect/http';
import type { SqlError } from 'effect/sql/SqlError';

import {
  SymmyFixtureAdmissionSchema,
  SymmyFixtureJobStatusSchema,
} from '../../../apps/shell-super-app/api/symmy/contract.ts';
import { SymmyCustomersResponseSchema } from '../../../apps/shell-super-app/api/symmy/customers-public-contract.ts';
import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../database/identity-enrollment.ts';
import { stageWorkloadBindingIds } from '../../demo/register-stage-workloads.mts';
import {
  buildSymmyDemoCustomerRoutes,
  SYMMY_DEMO_CUSTOMER_COMPANY,
  SYMMY_DEMO_CUSTOMER_TENANT,
  SYMMY_DEMO_CUSTOMERS_ROUTE,
  SYMMY_DEMO_GROUPS_ROUTE,
  SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
} from '../../demo/symmy-demo-customer-authority.mts';
import { settleDeadSymmyJobs } from '../../demo/symmy-demo-dead-job-settlement.mts';
import {
  planSymmyDemoPrivacyAuthority,
  symmyDemoCustomerPrivacyAuthority,
} from '../../demo/symmy-demo-privacy-authority.mts';
import { ApplicationCompositionAuthorityAdminDatabaseLive } from '../../application-composition-authority-publication.mts';
import {
  SourceProcessingAuthorizationSchema,
  sourceProcessingScopeRef,
} from '../../../verticals/privacy/shared/domain/privacy-source-processing-authorization.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../../verticals/symmy-integration/shared/domain/symmy-job-execution.ts';
import {
  collectFixtureDiagnostics,
  describeFixtureDiagnostics,
  encodeFixtureOwnerDiagnostics,
  fixtureDiagnosticTail,
} from './fixture-diagnostics.mts';
import {
  runCustomerBootstrap,
  bindCustomerFixtureProviderKey as bindProviderKey,
  customerFixtureUuid as uuid,
  seedCustomerFixtureProviderPrincipal as seedPrincipal,
} from './symmy-c14-customer-native-authority.mts';
import { nativePorts } from './native-fixture-ports.mts';
import { bindFixtureRoutes } from './symmy-c14-route-identities.mts';
import { recordSymmyRetentionPolicies } from './symmy-route-data-fixture.mts';
import {
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  productComposition,
  startProductOwner,
  startProductWorker,
  SymmyC14ProductFixtureUnavailable,
} from './symmy-c14-product-runtime.mts';

const tenantId = SYMMY_DEMO_CUSTOMER_TENANT;
const nameOnlyOrganizationId = 'AKROS-E2E-ORG-NAME';
const legalEntityId = SYMMY_DEMO_CUSTOMER_COMPANY;
const symmyAppId = 'symmy-integration';
const symmyIssuer = 'symmy-akros';
const sourceNamespace = 'akros-erp';
// Only the isolated TAX receiver is handed authority for this fixture's source and logical route.
const taxSource = JSON.stringify([
  {
    handovers: [
      {
        issuerId: symmyIssuer,
        routeId: SYMMY_DEMO_CUSTOMERS_ROUTE,
        since: '2026-11-23T00:00:00.000Z',
        source: 'ERP_VIA_SYMMY',
        sourceNamespace,
      },
    ],
    tenantId,
  },
]);
const ownerAppIds = ['party-registry', 'commerce-customer-context', 'privacy'] as const;
const profileExportRead = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      path: Schema.String.check(Schema.isEndingWith('/reads/source-profile-export')),
      type: Schema.Literal('owner-read'),
    }),
  ),
);
const workerKey = 'integration.symmy.execute-symmy-job';
const revision = 'v1';
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });

const address = (line: string) => ({
  label: `AKROS-E2E TEST adresa ${line}`,
  postalAddress: { addressLine1: `Testovací ${line}`, city: 'Testov', countryCode: 'CZ', postalCode: '11000' },
  purposes: ['BILLING', 'DELIVERY'],
});
const email = (n: number) => ({ preferred: true, type: 'EMAIL', value: `akros-e2e+symmy-${String(n)}@example.com` });
const phone = { preferred: false, type: 'PHONE', value: '+420 555 000 103' };
const personName = 'AKROS-E2E TEST';
const organizationWithContacts = {
  addresses: [{ postalAddress: address('3').postalAddress, purposes: ['BILLING'] }],
  businessName: 'AKROS-E2E TEST Organizace s kontaktem',
  contacts: [email(3), phone],
  customerId: 'AKROS-E2E-ORG-CONTACTS',
  kind: 'ORGANIZATION',
} as const;
/**
 * Every customer `POST /customers/batch` documents, each sent alone as Symmy sends it: an organization with IČO and
 * DIČ, by name only, with e-mail, phone and address in combinations, and a person with and without contacts and an
 * address. `kind` marks what the readback checks.
 */
export const documentedCustomerRequests = [
  {
    businessName: 'AKROS-E2E TEST Organizace IČO DIČ',
    customerId: 'AKROS-E2E-ORG-ICO-DIC',
    kind: 'ORGANIZATION',
    officialIdentifiers: [
      { type: 'ICO', value: '12345679' },
      { type: 'CZ_DIC', value: 'CZ12345679' },
    ],
  },
  { businessName: 'AKROS-E2E TEST Organizace jen název', customerId: nameOnlyOrganizationId, kind: 'ORGANIZATION' },
  organizationWithContacts,
  {
    addresses: [address('5')],
    businessName: 'AKROS-E2E TEST Organizace telefon adresa',
    contacts: [phone],
    customerId: 'AKROS-E2E-ORG-PHONE',
    kind: 'ORGANIZATION',
    officialIdentifiers: [{ type: 'ICO', value: '25596641' }],
  },
  {
    addresses: [address('6')],
    businessName: 'AKROS-E2E TEST Organizace jen adresa',
    customerId: 'AKROS-E2E-ORG-ADDRESS',
    kind: 'ORGANIZATION',
  },
  { customerId: 'AKROS-E2E-PERSON-NAME', firstName: personName, kind: 'PERSON', lastName: 'Osoba jen jméno' },
  {
    addresses: [address('4')],
    contacts: [email(4)],
    customerId: 'AKROS-E2E-PERSON-CONTACTS',
    firstName: personName,
    kind: 'PERSON',
    lastName: 'Osoba s kontaktem',
  },
  {
    contacts: [phone],
    customerId: 'AKROS-E2E-PERSON-PHONE',
    firstName: personName,
    kind: 'PERSON',
    lastName: 'Osoba s telefonem',
  },
] as const;

/**
 * Several customers in one request, as Symmy may send up to 16: organizations and persons mixed, each with its own
 * contacts and addresses. Each must stay its own customer (its own Party and profile): the intake's root of a contact
 * or address is the customer of its own request item, never a sibling's.
 */
export const batchedCustomerRequest = [
  {
    addresses: [address('7')],
    businessName: 'AKROS-E2E TEST Dávka organizace',
    contacts: [email(7), phone],
    customerId: 'AKROS-E2E-BATCH-ORG',
    kind: 'ORGANIZATION',
    officialIdentifiers: [{ type: 'ICO', value: '27082440' }],
    vatPayer: true,
  },
  {
    addresses: [address('8')],
    contacts: [email(8)],
    customerId: 'AKROS-E2E-BATCH-PERSON',
    firstName: personName,
    kind: 'PERSON',
    lastName: 'Dávka osoba',
  },
  {
    businessName: 'AKROS-E2E TEST Dávka organizace s telefonem',
    contacts: [phone],
    customerId: 'AKROS-E2E-BATCH-ORG-PHONE',
    kind: 'ORGANIZATION',
    vatPayer: false,
  },
  { customerId: 'AKROS-E2E-BATCH-PERSON-NAME', firstName: personName, kind: 'PERSON', lastName: 'Dávka jen jméno' },
] as const;

/**
 * A clock after the source-sync policy v2 lapsed (2026-12-23T00:00Z): the import must not depend on anything that ends
 * then. Only the wall time moves; sleeping stays real.
 */
const afterPolicyLapse = DateTime.makeUnsafe('2027-01-15T12:00:00.000Z');
const clockAt = (instant: DateTime.DateTime) =>
  Effect.gen(function* shiftedClock() {
    const real = yield* Clock.Clock;
    const offset = DateTime.toEpochMillis(instant) - real.currentTimeMillisUnsafe();
    const millis = () => real.currentTimeMillisUnsafe() + offset;
    const nanos = () => real.currentTimeNanosUnsafe() + BigInt(offset) * 1_000_000n;
    return {
      currentTimeMillis: Effect.sync(millis),
      currentTimeMillisUnsafe: millis,
      currentTimeNanos: Effect.sync(nanos),
      currentTimeNanosUnsafe: nanos,
      monotonicTimeNanos: real.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
      sleep: (duration) => real.sleep(duration),
    } satisfies Clock.Clock;
  });
const finished = (status: string) => status.startsWith('completed_') || status === 'indeterminate';

/** What a deployment holds before the customer authority bootstrap: nothing the bootstrap itself provisions. */
const seedDeployment = Effect.fn('SymmyCustomerImport.seedDeployment')(function* seedDeployment(
  admin: PgClient.PgClient,
  shell: Effect.Success<ReturnType<typeof makeApiKeyGatewayNativeFixture>>,
  release: {
    readonly runtimeConnectionString: string;
    readonly snapshot: Parameters<typeof provisionFixtureStaffSearch>[0]['snapshot'];
  },
) {
  const modules = release.snapshot.composition.modules.map(({ moduleId }) => moduleId);
  yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
    values(${tenantId},'AKROS full-path fixture','akros-full-path','active','cs')`;
  yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
    values(${legalEntityId},${tenantId},'AKROS full-path company','CZ','AKROS_FULL_PATH','active')`;
  for (const moduleKey of modules) {
    yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${moduleKey},'active')`;
  }
  const ownerId = yield* uuid;
  const workerId = yield* uuid;
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
    values(${ownerId},${tenantId},'human','active','AKROS full-path owner',null),
      (${workerId},${tenantId},'system','active','AKROS full-path Symmy job worker',${workerKey})`;
  const tenantScope = yield* uuid;
  const companyScope = yield* uuid;
  yield* admin`insert into core.access_scopes(scope_id,tenant_id,tenant_context_id) values(${tenantScope},${tenantId},${tenantId})`;
  yield* admin`insert into core.access_scopes(scope_id,tenant_id,legal_entity_id) values(${companyScope},${tenantId},${legalEntityId})`;
  for (const scope of [tenantScope, companyScope]) {
    yield* admin`insert into core.access_scope_fences(scope_id,tenant_id,state,revision) values(${scope},${tenantId},'Ready',1)`;
  }
  yield* admin`insert into core.access_memberships(membership_id,tenant_id,scope_id,principal_id,recorded_by,kind,status,valid_from)
    values(${yield* uuid},${tenantId},${tenantScope},${ownerId},${ownerId},'owner','active',clock_timestamp())`;
  const integration = yield* seedPrincipal(admin, tenantId, 'integration', shell.providerUserId);
  // The job's single enrolled SYSTEM principal holds all three receiver bindings on STABLE.
  for (const workloadKey of [
    workerKey,
    'commerce.customer-context.source-read',
    'commerce.customer-context.source-write',
    'pricing.price-group-catalog.source-read',
  ]) {
    const bindingId = yield* uuid;
    const incarnation = yield* uuid;
    yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
      values(${bindingId},${incarnation},${tenantId},${workerId},${workloadKey},'active')`;
  }
  yield* provisionFixtureStaffSearch({
    principalId: workerId,
    runtimeConnectionString: Redacted.make(release.runtimeConnectionString),
    snapshot: release.snapshot,
    tenantId,
  });
  // The groups route an operator enrolled for the integration; the bootstrap reads the integration from it.
  const groups = {
    items: [
      {
        effects: [
          {
            effectKey: 'original',
            operation: {
              entrypointKey: 'commerce.customer-context.apply-customer-group-definition-source',
              moduleId: 'commerce.customer-context',
              schemaVersion: '1',
            },
          },
        ],
        itemKey: 'source-template',
        source: {
          entityKind: 'CUSTOMER_GROUP',
          issuerId: symmyIssuer,
          sourceNamespace,
          sourceRecordId: 'groups',
        },
      },
    ],
    sourceMappingVersion: revision,
    sourceRouteId: SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
    sourceRouteRevision: revision,
  };
  yield* admin`insert into symmy_integration.job_routes
    (tenant_id, legal_entity_id, principal_id, route_id, route_key, route_revision, mapping_version, fixture_ids, fixture_plan, active)
    values (${tenantId},${legalEntityId},${integration.principalId},${SYMMY_DEMO_GROUPS_ROUTE},'customerGroupsBatch',
      ${revision},${revision},array['source-template'],${admin.json(groups)},true)`;
  return { integration, ownerId, workerId };
});

/**
 * STABLE's history before the release: the customers route of 2026-11-23 (no Party name update or buyer VAT import), the receiver aliases
 * earlier releases left on the integration, and an operator's ACTIVE Privacy authorization of the customers route that
 * grants the integration the intake but lists no native receiver (as e48ec483 on STABLE).
 */
const seedStableHistory = Effect.fn('SymmyCustomerImport.seedStableHistory')(function* seedStableHistory(
  admin: PgClient.PgClient,
  integrationPrincipalId: string,
  ownerId: string,
) {
  const customers = (yield* buildSymmyDemoCustomerRoutes(integrationPrincipalId, [])).find(
    ({ routeKey }) => routeKey === 'customersBatch',
  );
  if (customers === undefined) {
    return yield* unavailable('The bootstrap builds no customers route');
  }
  const current = yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(customers.configuration);
  const earlier = {
    ...current,
    items: current.items.map((item) => ({
      ...item,
      effects: item.effects.filter(
        ({ operation }) =>
          operation.entrypointKey !== 'party.registry.update-party' &&
          operation.entrypointKey !== 'commerce.tax.import-buyer-vat-status' &&
          operation.entrypointKey !== 'commerce.customer-context.assign-counterparty-price-group' &&
          operation.entrypointKey !== 'pricing.price-group-catalog.api.price-group-source-associations',
      ),
    })),
  };
  yield* admin`insert into symmy_integration.job_routes
    (tenant_id, legal_entity_id, principal_id, route_id, route_key, route_revision, mapping_version,
      fixture_ids, fixture_plan, lifecycle_policy, active)
    values (${tenantId},${legalEntityId},${integrationPrincipalId},${SYMMY_DEMO_CUSTOMERS_ROUTE},'customersBatch',${revision},
      ${revision},array['INTERNAL_C14'],${admin.json(earlier)},${admin.json(customers.lifecyclePolicy ?? null)},true)`;
  for (const workloadKey of ['party.registry.source-read', 'privacy.core.source-processing-check']) {
    const ids = stageWorkloadBindingIds(tenantId, integrationPrincipalId, workloadKey);
    yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
      values(${ids.bindingId},${ids.bindingIncarnation},${tenantId},${integrationPrincipalId},${workloadKey},'active')`;
  }
  const privacyInput = {
    commerceWriterPrincipalId: ownerId,
    governancePrincipalId: ownerId,
    integrationPrincipalId,
    legalEntityId,
    privacyReceiverPrincipalId: ownerId,
    tenantId,
  };
  const planned = yield* planSymmyDemoPrivacyAuthority(
    privacyInput,
    symmyDemoCustomerPrivacyAuthority({
      ...privacyInput,
      issuer: symmyIssuer,
      namespace: sourceNamespace,
      routeId: SYMMY_DEMO_CUSTOMERS_ROUTE,
    }),
  );
  const operatorAuthorizationId = yield* uuid;
  const operatorAuthorization = yield* Schema.encodeEffect(SourceProcessingAuthorizationSchema)({
    ...planned.authorization,
    authorizationRef: { ...planned.authorization.authorizationRef, resourceId: operatorAuthorizationId },
    principals: [{ authMethod: 'api_key', principalId: integrationPrincipalId }],
    // An authorization's processing scope is its own: the operator's has the scope of its own id.
    scopeTemplate: {
      ...planned.authorization.scopeTemplate,
      processingScopeRef: yield* sourceProcessingScopeRef(operatorAuthorizationId),
    },
  });
  yield* admin`insert into privacy.source_processing_authorizations
    (authorization_id,tenant_id,legal_entity_id,authorization_record,created_at,created_by_action_invocation_id,
      lifecycle,revision,source_issuer,source_namespace,source_route_ref)
    values(${operatorAuthorizationId},${tenantId},${legalEntityId},${admin.json(operatorAuthorization)},clock_timestamp(),
      ${yield* uuid},'ACTIVE',1,'symmy-akros','akros-erp',${SYMMY_DEMO_CUSTOMERS_ROUTE})`;
  return operatorAuthorizationId;
});

const observe = <Value, Failure, Requirements>(
  read: Effect.Effect<Value, Failure, Requirements>,
  done: (value: Value) => boolean,
  message: string,
  attempts = 1200,
) =>
  Effect.gen(function* observeUntil() {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const value = yield* read;
      if (done(value)) {
        return value;
      }
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* unavailable(message);
  });

const acceptedStatuses = new Set<string>(['accepted_change', 'accepted_no_change', 'duplicate']);
/** A finished job that did not accept every step, with each step it did not accept; none when all were accepted. */
const notAllAccepted = (customerId: string, job: typeof SymmyFixtureJobStatusSchema.Type) => {
  const refused = (job.items ?? [])
    .flatMap((item) => item.effects)
    .filter((effect) => !acceptedStatuses.has(effect.status));
  return job.status === 'completed_all' && refused.length === 0 ? [] : [{ customerId, refused, status: job.status }];
};

const expectUnchangedOrganization = (
  job: typeof SymmyFixtureJobStatusSchema.Type,
  readback: typeof SymmyCustomersResponseSchema.Type,
) => {
  const { customerId } = organizationWithContacts;
  expect(notAllAccepted(customerId, job)).toEqual([]);
  const commerceSteps = job.items?.flatMap(({ effects }) =>
    effects.filter(({ owner }) => owner === 'commerce.customer-context').map(({ status }) => status),
  );
  expect(commerceSteps).toEqual(['accepted_no_change', 'accepted_no_change']);
  expect(readback.customers.find(({ sourceRecordId }) => sourceRecordId === customerId)?.addresses).toMatchObject([
    { lifecycle: 'ACTIVE', purposes: ['BILLING'], revision: 1 },
  ]);
};

// A running host may already be matching the admission. Take the message's FK lock before touching the delivery,
// in the same order as the outbox matcher, even when the Symmy worker has not started yet.
const seedPriorDelivery = Effect.fn('SymmyCustomerImport.seedPriorDelivery')(function* seedPriorDelivery(
  admin: PgClient.PgClient,
  jobId: string,
  status: 'pending' | 'dead',
) {
  const attempts = status === 'pending' ? 17 : 60;
  const seeded = yield* admin`insert into core.outbox_deliveries
      (outbox_message_id, worker_key, consumer_module_key, status, attempts_count)
    select m.outbox_message_id, ${workerKey}, 'integration.symmy', ${status}, ${attempts} from core.outbox_messages m
    where m.topic='integration.symmy.job-admitted.v1' and m.payload_json->>'jobId'=${jobId}
    for key share of m
    on conflict (outbox_message_id, worker_key) do update set status=excluded.status, attempts_count=excluded.attempts_count,
      claimed_by=null, claimed_at=null, claim_expires_at=null
    returning outbox_delivery_id`;
  expect(seeded).toHaveLength(1);
});

/**
 * What the release of 93a8c77fa3 left of a job on STABLE: the refused step recorded unavailable (never sent) and the
 * delivery pending after 17 attempts, due now.
 */
const seedStuckJob = Effect.fn('SymmyCustomerImport.seedStuckJob')(function* seedStuckJob(
  admin: PgClient.PgClient,
  jobId: string,
  refusedStep: string,
) {
  const marked = yield* admin`update symmy_integration.job_effects
    set state='indeterminate', version=version+1,
      outcome=jsonb_build_object('effectId',effect_id,'owner',effect#>>'{ref,operation,moduleId}','status','unavailable')
    where job_id=${jobId} and effect#>>'{ref,operation,entrypointKey}'=${refusedStep} and state='planned'
    returning effect_id`;
  expect(marked.length).toBeGreaterThan(0);
  yield* seedPriorDelivery(admin, jobId, 'pending');
});

/** The stuck job's delivery, 17 attempts spent by the old release, completed on the 18th: its very next attempt. */
const expectResumedOnNextAttempt = Effect.fn('SymmyCustomerImport.resumedOnNextAttempt')(function* resumed(
  admin: PgClient.PgClient,
  jobId: string,
) {
  expect(
    yield* admin`select d.status, d.attempts_count as attempts from core.outbox_deliveries d
      join core.outbox_messages m on m.outbox_message_id=d.outbox_message_id
      where m.payload_json->>'jobId'=${jobId} and d.worker_key=${workerKey}`,
  ).toEqual([{ attempts: 18, status: 'done' }]);
});

const priceGroupAssignment = 'commerce.customer-context.assign-counterparty-price-group';
const priceGroupOperations = [priceGroupAssignment, 'pricing.price-group-catalog.api.price-group-source-associations'];
/** The customers route without the price class operations, as the release before them enrolled it. */
const withoutPriceGroups = (admin: PgClient.PgClient) =>
  admin`update symmy_integration.job_routes r set fixture_plan=jsonb_set(r.fixture_plan,'{items,0,effects}',
      (select jsonb_agg(effect order by position) from jsonb_array_elements(r.fixture_plan#>'{items,0,effects}')
        with ordinality as enrolled(effect,position)
        where effect#>>'{operation,entrypointKey}' <> all(${priceGroupOperations}::text[])))
    where r.tenant_id=${tenantId} and r.route_id=${SYMMY_DEMO_CUSTOMERS_ROUTE}`;
/** The customers route beside the plan of every job it has outstanding. */
const customersImport = (admin: PgClient.PgClient) =>
  admin`select g.epoch::text as epoch, g.active, r.change_token as token,
      jsonb_path_query_array(r.fixture_plan,'$.items[*].effects[*].operation.entrypointKey') as operations,
      (select count(*)::integer from symmy_integration.route_enrollment_records e
        where e.tenant_id=r.tenant_id and e.route_id=r.route_id and e.change='replace') as replaced,
      (select jsonb_object_agg(j.job_id,j.execution_plan) from symmy_integration.import_jobs j
        where j.tenant_id=r.tenant_id and j.route_id=r.route_id) as plans
    from symmy_integration.job_routes r
    join core.source_execution_gates g on g.tenant_id=r.tenant_id and g.gate_id=r.route_id
    where r.tenant_id=${tenantId} and r.route_id=${SYMMY_DEMO_CUSTOMERS_ROUTE}`.pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Tuple([
          Schema.Struct({
            active: Schema.Boolean,
            epoch: Schema.String,
            operations: Schema.Array(Schema.String),
            plans: Schema.Record(Schema.String, Schema.Json),
            replaced: Schema.Int,
            token: Schema.Int,
          }),
        ]),
      ),
    ),
    Effect.map(([state]) => state),
  );
/** Another session holds what `lock` takes from now on, until the returned release. */
const holdLock = (admin: PgClient.PgClient, lock: Effect.Effect<unknown, SqlError>) =>
  Effect.gen(function* holdOpen() {
    const held = yield* Deferred.make<boolean>();
    const release = yield* Deferred.make<boolean>();
    const holder = yield* admin
      .withTransaction(lock.pipe(Effect.andThen(Deferred.succeed(held, true)), Effect.andThen(Deferred.await(release))))
      .pipe(Effect.forkScoped);
    yield* Deferred.await(held);
    return Deferred.succeed(release, true).pipe(Effect.andThen(Fiber.join(holder)));
  });
const awaitLockWaiters = (admin: PgClient.PgClient, statement: string, count = 1) =>
  observe(
    admin`select 1 from pg_catalog.pg_stat_activity
      where datname=current_database() and wait_event_type='Lock' and query ilike ${statement}`,
    (waiting) => waiting.length >= count,
    `Nothing waits on ${statement}`,
    200,
  );

const liveCustomers = (['Organizace během vydání', 'Organizace po vydání'] as const).map((name, index) => ({
  businessName: `AKROS-E2E TEST ${name}`,
  customerId: `AKROS-E2E-ORG-LIVE-${String(index)}`,
  kind: 'ORGANIZATION' as const,
}));

/**
 * The release that appends the price class operations, twice, while the import keeps sending. Jobs admitted under the
 * earlier route are outstanding, and a new batch and a resend of an admitted one arrive while the boot step is open:
 * first the admission holds the Tenant and the step waits, then the step holds it and the admissions wait. Each is
 * answered, a resend with its own job, and no job loses its plan or the epoch its steps are applied under.
 */
const releaseBesideImport = Effect.fn('SymmyCustomerImport.releaseBesideImport')(function* releaseBesideImport<
  E,
  R,
  F,
  S,
>(input: {
  readonly admin: PgClient.PgClient;
  readonly boot: Effect.Effect<unknown, E, R>;
  readonly resend: Effect.Effect<string, F, S>;
  readonly resentJobId: string;
  readonly submitNew: (customer: (typeof liveCustomers)[number]) => Effect.Effect<string, F, S>;
}) {
  const { admin, boot, resend, resentJobId, submitNew } = input;
  const stepWaits = awaitLockWaiters(admin, 'select 1 from core.tenants%for no key update');
  const release = Effect.fn('SymmyCustomerImport.release')(function* release(
    customer: (typeof liveCustomers)[number],
    hold: Effect.Effect<unknown, SqlError>,
    admissionFirst: boolean,
  ) {
    const before = yield* customersImport(admin);
    expect(before.operations).not.toEqual(expect.arrayContaining(priceGroupOperations));
    const letGo = yield* holdLock(admin, hold);
    const startBoot = boot.pipe(Effect.forkScoped);
    const send = Effect.all([submitNew(customer), resend], { concurrency: 2 }).pipe(Effect.forkScoped);
    let booting: Effect.Success<typeof startBoot>;
    let sending: Effect.Success<typeof send>;
    if (admissionFirst) {
      sending = yield* send;
      yield* awaitLockWaiters(admin, '%insert into "symmy_integration"."import_jobs"%');
      booting = yield* startBoot;
      yield* stepWaits;
    } else {
      booting = yield* startBoot;
      yield* awaitLockWaiters(admin, 'select pg_advisory_xact_lock%');
      sending = yield* send;
      yield* awaitLockWaiters(admin, '%from "core"."tenants"%for no key update');
    }
    yield* letGo;
    yield* Fiber.join(booting);
    const [jobId, resent] = yield* Fiber.join(sending);
    expect(resent).toBe(resentJobId);
    expect(jobId).not.toBe(resentJobId);
    const after = yield* customersImport(admin);
    expect(after).toMatchObject({ active: true, epoch: before.epoch, replaced: before.replaced + 1 });
    expect(after.token).toBeGreaterThan(before.token);
    expect(after.operations).toEqual([...before.operations, ...priceGroupOperations]);
    expect(after.plans).toMatchObject(before.plans);
    expect(Object.keys(after.plans).toSorted()).toEqual([...Object.keys(before.plans), jobId].toSorted());
    return { customer, jobId };
  });
  const [during, waiting] = liveCustomers;
  if (during === undefined || waiting === undefined) {
    return yield* unavailable('The release needs two new customers');
  }
  const first = yield* release(during, admin`lock table symmy_integration.import_jobs in share mode`, true);
  // Put the earlier route back beside its outstanding jobs, its epoch included, as no writer but this fixture can.
  yield* admin.withTransaction(
    admin`set local session_replication_role=replica`.pipe(Effect.andThen(withoutPriceGroups(admin))),
  );
  const executorLock = `integration.symmy.executor-workloads:${tenantId}`;
  const second = yield* release(
    waiting,
    admin`select pg_advisory_xact_lock(hashtextextended(${executorLock},0))`,
    false,
  );
  return [first, second];
});

const priceListRoute = { policyId: 'akros-e2e-price-lists', revision } as const;
/** The price list route an operator enrolls beside the customers route: the lists a price class code names. */
const seedPriceListRoute = Effect.fn('SymmyCustomerImport.seedPriceListRoute')(function* seedPriceListRoute(
  input: Omit<Parameters<typeof bindFixtureRoutes>[0], 'legalEntityId' | 'tenantId'>,
) {
  const routeId = yield* uuid;
  const configuration = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: [
      {
        effects: [
          {
            effectKey: 'group-create',
            operation: {
              entrypointKey: 'pricing.price-group-catalog.create-price-group',
              moduleId: 'pricing.price-group-catalog',
              schemaVersion: '1',
            },
          },
        ],
        itemKey: 'source-template',
        source: { entityKind: 'PRICE_GROUP', issuerId: symmyIssuer, sourceNamespace, sourceRecordId: 'price-lists' },
      },
    ],
    sourceMappingVersion: revision,
    sourceRouteId: yield* uuid,
    sourceRouteRevision: revision,
  });
  yield* input.admin`insert into symmy_integration.job_routes
    (tenant_id, legal_entity_id, principal_id, route_id, route_key, route_revision, mapping_version, fixture_ids,
      fixture_plan, lifecycle_policy, active)
    values (${tenantId},${legalEntityId},${input.integration.principalId},${routeId},'priceListsBatchUpsert',${revision},
      ${revision},array['INTERNAL_C14'],
      ${input.admin.json(yield* Schema.encodeEffect(SymmyFixtureExecutionPlanSchema)(configuration))},
      ${input.admin.json(priceListRoute)},true)`;
  yield* recordSymmyRetentionPolicies(input.admin, [
    {
      ...priceListRoute,
      governanceLegalEntityId: legalEntityId,
      retentionMs: Duration.toMillis(Duration.days(30)),
      routeId,
      targetLegalEntityId: legalEntityId,
      tenantId,
    },
  ]);
  yield* bindFixtureRoutes({ ...input, legalEntityId, tenantId }, [
    { configuration, routeKey: 'priceListsBatchUpsert' },
  ]);
});

/** The jobs of the STABLE history are admitted by the release before the price class operations. */
const seedEarlierRelease = (input: Parameters<typeof seedPriceListRoute>[0]) =>
  withoutPriceGroups(input.admin).pipe(Effect.andThen(seedPriceListRoute(input)));

const pricedCustomer = {
  businessName: 'AKROS-E2E TEST Organizace s cenovou třídou',
  customerId: 'AKROS-E2E-ORG-PRICED',
  kind: 'ORGANIZATION',
  priceGroupCode: 'AKROS-E2E-TRIDA_3',
} as const;

const unknownClassCustomer = {
  businessName: 'AKROS-E2E TEST Organizace s neznámou třídou',
  customerId: 'AKROS-E2E-ORG-UNKNOWN-CLASS',
  kind: 'ORGANIZATION',
  priceGroupCode: 'AKROS-E2E-NEZNAMA',
} as const;
type PricedCustomer = typeof pricedCustomer | typeof unknownClassCustomer;

/** Creates price lists as Symmy does and waits until they are in effect. */
const createPriceLists = Effect.fn('SymmyCustomerImport.createPriceLists')(function* createPriceLists<E, R>(input: {
  readonly codes: readonly string[];
  readonly finishedJob: (jobId: string) => Effect.Effect<typeof SymmyFixtureJobStatusSchema.Type, E, R>;
  readonly headers: Readonly<Record<string, string>>;
  readonly idempotencyKey: string;
  readonly shellUrl: string;
}) {
  const startsAt = DateTime.add(yield* DateTime.now, { seconds: 15 });
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.post(`${input.shellUrl}/api/symmy/v1/price-lists/batch-upsert`, {
    body: yield* HttpBody.json({
      priceLists: input.codes.map((code) => ({
        businessCode: code.replaceAll('-', '_'),
        code,
        description: 'AKROS-E2E TEST cenová třída',
        effectiveFrom: DateTime.formatIso(startsAt),
        name: `AKROS-E2E TEST ${code}`,
        purpose: `AKROS-E2E TEST ${code}`,
      })),
    }),
    headers: { ...input.headers, 'idempotency-key': input.idempotencyKey },
  });
  expect(response.status).toBe(202);
  const { jobId } = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureAdmissionSchema)));
  expect(notAllAccepted(input.codes.join(','), yield* input.finishedJob(jobId))).toEqual([]);
  yield* Effect.sleep(Duration.max(Duration.zero, DateTime.distance(yield* DateTime.now, startsAt)));
});

/**
 * Creates the price list a class code names and sends a company of that class, then one of a class no list answers:
 * the released route takes them at once.
 */
const sendPricedCompany = Effect.fn('SymmyCustomerImport.sendPricedCompany')(function* sendPricedCompany<
  E,
  R,
  F,
  S,
>(input: {
  readonly earlierJobIds: readonly string[];
  readonly finishedJob: (jobId: string) => Effect.Effect<typeof SymmyFixtureJobStatusSchema.Type, E, R>;
  readonly headers: Readonly<Record<string, string>>;
  readonly history: 'fresh' | 'stable';
  readonly shellUrl: string;
  readonly submit: (customer: PricedCustomer, idempotencyKey: string) => Effect.Effect<string, F, S>;
}) {
  if (input.history === 'fresh') {
    return [];
  }
  // The worker takes jobs in order: an idle one creates the list before the list starts, as its owner requires.
  yield* Effect.forEach(input.earlierJobIds, input.finishedJob, { concurrency: 1, discard: true });
  yield* createPriceLists({
    codes: [pricedCustomer.priceGroupCode],
    finishedJob: input.finishedJob,
    headers: input.headers,
    idempotencyKey: 'AKROS-E2E-stable-price-list',
    shellUrl: input.shellUrl,
  });
  return yield* Effect.forEach(
    [pricedCustomer, unknownClassCustomer],
    (customer) =>
      input
        .submit(customer, `AKROS-E2E-stable-${customer.customerId}`)
        .pipe(Effect.map((priced) => ({ customer, jobId: priced }))),
    { concurrency: 1 },
  );
});

/** The price class steps of the jobs so far. */
const priceAssignmentSteps = (admin: PgClient.PgClient) =>
  admin`select c.record_key as code from symmy_integration.job_effects e
    left join price_group_catalog.price_group_source_correlations c on c.tenant_id=e.tenant_id
      and c.price_group_id::text=e.effect#>>'{intent,payload,priceGroupRef,resourceId}'
    where e.tenant_id=${tenantId} and e.effect#>>'{ref,operation,entrypointKey}'=${priceGroupAssignment}`;

/**
 * The class of the company is stored once, for its own profile; the company whose code no list answers is imported
 * without one and told so. No other customer, no person among them, has a price group.
 */
const expectPriceClasses = Effect.fn('SymmyCustomerImport.expectPriceClasses')(function* expectPriceClasses<E, R>(
  admin: PgClient.PgClient,
  pricedJobs: readonly { readonly jobId: string }[],
  finishedJob: (jobId: string) => Effect.Effect<typeof SymmyFixtureJobStatusSchema.Type, E, R>,
) {
  const [priced, unknownClass] = yield* Effect.forEach(pricedJobs, ({ jobId }) => finishedJob(jobId), {
    concurrency: 1,
  });
  if (priced === undefined || unknownClass === undefined) {
    return yield* unavailable('The price class check needs both companies');
  }
  expect(notAllAccepted(pricedCustomer.customerId, priced)).toEqual([]);
  expect(notAllAccepted(unknownClassCustomer.customerId, unknownClass)).toMatchObject([
    { refused: [{ branchKind: 'PriceHint', status: 'unsupported' }], status: 'completed_partial' },
  ]);
  expect(
    yield* admin`select b.record_id as customer, c.record_key as code, a.lifecycle, a.effective_to as ends
      from commerce_customer_context.customer_price_group_assignments a
      left join commerce_customer_context.customer_profile_source_bindings b
        on b.tenant_id=a.tenant_id and b.customer_profile_id=a.customer_profile_id
      left join price_group_catalog.price_group_source_correlations c
        on c.tenant_id=a.tenant_id and c.price_group_id::text=a.price_group_resource_id
      where a.tenant_id=${tenantId}`,
  ).toEqual([
    { code: pricedCustomer.priceGroupCode, customer: pricedCustomer.customerId, ends: null, lifecycle: 'ACTIVE' },
  ]);
  return yield* Effect.void;
});

const baseClassCode = 'AKROS-E2E-TRIDA_1';
const otherClassCode = 'AKROS-E2E-TRIDA_0';
/** The class in effect for the priced company and the discount its source asserts; null where it asserts none. */
const storedPricing = (admin: PgClient.PgClient) =>
  admin`select c.record_key as code, b.source_intent->'dealerDiscountBps' as discount
    from commerce_customer_context.customer_profile_source_bindings b
    left join commerce_customer_context.customer_price_group_assignments a
      on a.tenant_id=b.tenant_id and a.customer_profile_id=b.customer_profile_id and a.lifecycle='ACTIVE'
        and a.effective_from <= clock_timestamp() and (a.effective_to is null or a.effective_to > clock_timestamp())
    left join price_group_catalog.price_group_source_correlations c
      on c.tenant_id=a.tenant_id and c.price_group_id::text=a.price_group_resource_id
    where b.tenant_id=${tenantId} and b.record_id=${pricedCustomer.customerId}`;

/**
 * What a later import does to the class and the discount a company already has. Only a code a price list answers to
 * moves the class, the base class included; the discount follows each import on its own, whatever becomes of the class.
 */
const expectPriceClassReactions = Effect.fn('SymmyCustomerImport.expectPriceClassReactions')(
  function* expectPriceClassReactions<E, R, F, S, G, T>(input: {
    readonly admin: PgClient.PgClient;
    readonly createLists: (codes: readonly string[]) => Effect.Effect<unknown, G, T>;
    readonly finishedJob: (jobId: string) => Effect.Effect<typeof SymmyFixtureJobStatusSchema.Type, E, R>;
    readonly headers: Readonly<Record<string, string>>;
    readonly shellUrl: string;
    readonly submit: (customer: { readonly customerId: string }, idempotencyKey: string) => Effect.Effect<string, F, S>;
  }) {
    const { businessName, customerId, kind, priceGroupCode: classThree } = pricedCustomer;
    const company = { businessName, customerId, kind };
    const resend = Effect.fn('SymmyCustomerImport.resendPriced')(function* resendPriced(
      name: string,
      stated: { readonly dealerDiscountBps?: number; readonly priceGroupCode?: string },
      expected: { readonly code: string; readonly discount: number | null; readonly hint?: true },
    ) {
      // The source order is the admission's second: the next import of a company is a later one.
      yield* Effect.sleep(Duration.seconds(1));
      const jobId = yield* input.submit({ ...company, ...stated }, `AKROS-E2E-stable-class-${name}`);
      const refused = notAllAccepted(customerId, yield* input.finishedJob(jobId));
      expect({ name, refused }).toMatchObject({
        name,
        refused:
          expected.hint === true
            ? [{ refused: [{ branchKind: 'PriceHint', status: 'unsupported' }], status: 'completed_partial' }]
            : [],
      });
      expect({ name, stored: yield* storedPricing(input.admin) }).toEqual({
        name,
        stored: [{ code: expected.code, discount: expected.discount }],
      });
    });
    // No code keeps the class, while the discount is set and, left out, removed.
    yield* resend('omitted-discount', { dealerDiscountBps: 4500 }, { code: classThree, discount: 4500 });
    yield* resend('omitted', {}, { code: classThree, discount: null });
    // A code without a price list keeps the class and says so; the base class without its list is no exception.
    yield* resend(
      'unknown',
      { dealerDiscountBps: 1250, priceGroupCode: unknownClassCustomer.priceGroupCode },
      { code: classThree, discount: 1250, hint: true },
    );
    yield* resend(
      'base-without-list',
      { dealerDiscountBps: 0, priceGroupCode: baseClassCode },
      { code: classThree, discount: 0, hint: true },
    );
    // Null and an empty code are refused whole: no job, no change, the valid discount beside them included.
    const jobCount = input.admin`select count(*)::integer as jobs from symmy_integration.import_jobs
      where tenant_id=${tenantId}`;
    const before = yield* jobCount;
    const client = yield* HttpClient.HttpClient;
    for (const [name, priceGroupCode] of [
      ['null', null],
      ['empty', ''],
    ] as const) {
      const response = yield* client.post(`${input.shellUrl}/api/symmy/v1/customers/batch`, {
        body: yield* HttpBody.json({ customers: [{ ...company, dealerDiscountBps: 9999, priceGroupCode }] }),
        headers: { ...input.headers, 'idempotency-key': `AKROS-E2E-stable-class-${name}` },
      });
      expect({ name, status: response.status }).toEqual({ name, status: 400 });
    }
    expect(yield* jobCount).toEqual(before);
    expect(yield* storedPricing(input.admin)).toEqual([{ code: classThree, discount: 0 }]);
    // Once their lists exist, another class and then the base class each replace the stored one.
    yield* input.createLists([otherClassCode, baseClassCode]);
    yield* resend(
      'other-class',
      { dealerDiscountBps: 300, priceGroupCode: otherClassCode },
      { code: otherClassCode, discount: 300 },
    );
    yield* resend('base-with-list', { priceGroupCode: baseClassCode }, { code: baseClassCode, discount: null });
  },
);

export const runSymmyCustomerImportFullPath = Effect.fn('SymmyCustomerImport.fullPath')(function* fullPath(
  history: 'fresh' | 'stable',
) {
  const appIds = [...ownerAppIds, 'tax', 'price-group-catalog', symmyAppId] as const;
  const ports = yield* nativePorts(appIds);
  const { contracts, snapshot } = yield* productComposition(
    Object.fromEntries([...ports].map(([appId, port]) => [appId, `http://127.0.0.1:${port}/`])),
    ['tax'],
  );
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  const admin = yield* PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) });
  const shell = yield* makeApiKeyGatewayNativeFixture({
    additionalRelaySources: ownerAppIds.map((sourceAppId) => ({ sourceAppId })),
    ownedDatabase: isolated,
    productionGate: true,
    relaySource: { sourceAppId: symmyAppId },
    requestDeadlineSeconds: 60,
    snapshotJson: yield* encodeProductComposition(snapshot),
  });
  const { integration, ownerId, workerId } = yield* seedDeployment(admin, shell, {
    runtimeConnectionString: isolated.connections.runtime.connectionString,
    snapshot,
  });
  const key = yield* shell.issueFixtureProviderKey(integration);
  yield* bindProviderKey(admin, integration, key.providerKeyId);
  yield* key.acknowledgeBinding;
  const moduleKeys = new Map<string, Redacted.Redacted>([[symmyAppId, (yield* shell.provisionRelaySource()).secret]]);
  for (const appId of ownerAppIds) {
    moduleKeys.set(appId, (yield* shell.provisionModuleSource(appId)).secret);
  }
  const superseded =
    history === 'stable' ? yield* seedStableHistory(admin, integration.principalId, ownerId) : undefined;

  // The real boot bootstrap, twice: a release converges the environment, the next one only verifies it.
  const connections = {
    admin: isolated.connections.admin.connectionString,
    runtime: isolated.connections.runtime.connectionString,
  };
  const first = yield* runCustomerBootstrap(connections);
  expect(first.privacyAuthority.outcome).toBe(history === 'stable' ? 'superseded' : 'created');
  const second = yield* runCustomerBootstrap(connections);
  expect(second.privacyAuthority).toEqual({
    authorizationId: first.privacyAuthority.authorizationId,
    outcome: 'verified',
  });
  if (superseded !== undefined) {
    expect(
      yield* admin`select lifecycle from privacy.source_processing_authorizations where authorization_id=${superseded}`,
    ).toEqual([{ lifecycle: 'ENDED' }]);
    expect(
      yield* admin`select status from core.access_workload_bindings
        where tenant_id=${tenantId} and principal_id=${integration.principalId}
          and workload_key in ('party.registry.source-read','privacy.core.source-processing-check')`,
    ).toEqual([{ status: 'revoked' }, { status: 'revoked' }]);
  }

  yield* seedEarlierRelease({ admin, contracts, integration, systemId: workerId }).pipe(
    Effect.when(Effect.succeed(history === 'stable')),
  );

  const partyUrl = new URL(Redacted.value(yield* Config.Redacted('PARTY_REGISTRY_DATABASE_URL')));
  const partyWorkerUrl = new URL(Redacted.value(yield* Config.Redacted('PARTY_REGISTRY_WORKER_DATABASE_URL')));
  for (const url of [partyUrl, partyWorkerUrl]) {
    url.pathname = `/${isolated.connections.runtime.database}`;
    url.hostname = isolated.connections.runtime.host;
    url.port = String(isolated.connections.runtime.port);
  }
  const environment = {
    ...first.environment,
    APP_ENV_PATH: '/dev/null',
    DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
    DATABASE_URL: isolated.connections.runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
    ONTOS_C14_TRACE_PROBLEMS: 'true',
    ONTOS_GATEWAY_ISSUER: shell.issuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
    ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
    PARTY_REGISTRY_DATABASE_URL: partyUrl.href,
    PARTY_REGISTRY_WORKER_DATABASE_URL: partyWorkerUrl.href,
    // The owners run as on the stage deployments (DEV and STABLE): Privacy loads the source-sync policy only there.
    ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
  };
  const prefixes = {
    'commerce-customer-context': '/commerce-customer-context-api',
    'party-registry': '/party-registry-api',
    'price-group-catalog': '/price-group-catalog-api',
    privacy: '/privacy-api',
    'symmy-integration': '/symmy-integration-api',
    tax: '/tax-api',
  } as const;
  const symmy = contracts.find(({ deployment }) => deployment.appId === symmyAppId);
  const symmyKey = moduleKeys.get(symmyAppId);
  if (symmy === undefined || symmyKey === undefined) {
    return yield* unavailable('The Symmy contract or module key is missing');
  }
  const [receivers, workerArtifact] = yield* Effect.all(
    [
      Effect.forEach(
        appIds,
        Effect.fnUntraced(function* startOwner(appId) {
          const contract = contracts.find(({ deployment }) => deployment.appId === appId);
          const port = ports.get(appId);
          if (contract === undefined || port === undefined) {
            return yield* unavailable(`The ${appId} contract or port is missing`);
          }
          const receiver = yield* startProductOwner({
            artifacts: yield* buildProductOwner(contract),
            contract,
            environment:
              appId === 'tax' ? { ...environment, ONTOS_TAX_BUYER_VAT_STATUS_SOURCES: taxSource } : environment,
            moduleKey: moduleKeys.get(appId),
            port,
            prefix: prefixes[appId],
          });
          return { appId, diagnostic: receiver.diagnostic, output: receiver.output };
        }),
        { concurrency: 2 },
      ),
      buildProductWorker(symmy),
    ],
    { concurrency: 2 },
  );
  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(key.secret) };
  const ownerDiagnostics = new Map(receivers.map(({ appId, diagnostic }) => [appId, diagnostic]));
  const diagnostics = Effect.all([
    collectFixtureDiagnostics(ownerDiagnostics).pipe(Effect.flatMap(encodeFixtureOwnerDiagnostics)),
    describeFixtureDiagnostics(shell.gatewayDiagnostics()),
  ]).pipe(Effect.map(([owners, gateway]) => `owners: ${owners}; gateway: ${gateway}`));
  const submit = Effect.fn('SymmyCustomerImport.submit')(function* submit(
    customer: { readonly customerId: string },
    idempotencyKey: string,
    batch: readonly unknown[] = [customer],
  ) {
    const response = yield* client.post(`${shell.baseUrl}/api/symmy/v1/customers/batch`, {
      body: yield* HttpBody.json({ customers: batch }),
      headers: { ...headers, 'idempotency-key': idempotencyKey },
    });
    if (response.status !== 202) {
      const problem = fixtureDiagnosticTail(yield* response.text);
      return yield* unavailable(
        `${customer.customerId} was answered ${String(response.status)}: ${problem}; ${yield* diagnostics}`,
      );
    }
    return (yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureAdmissionSchema)))).jobId;
  });
  const jobStatus = (jobId: string) =>
    client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${jobId}`, { headers }).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureJobStatusSchema)),
    );

  // STABLE: the jobs the release of 93a8c77fa3 left running, admitted by that release: an organisation whose Party name
  // update was refused and a person whose contact was refused AUTHORITY_NOT_CURRENT, each step recorded unavailable.
  // Their deliveries spent 17 attempts and are due again: the released worker resumes them without a new admission.
  const stuck =
    history === 'stable'
      ? ([
          {
            customer: {
              businessName: 'AKROS-E2E TEST Organizace z dřívějšího vydání',
              customerId: 'AKROS-E2E-ORG-STUCK',
              kind: 'ORGANIZATION',
            },
            refusedStep: 'party.registry.update-party',
          },
          {
            customer: {
              contacts: [email(9)],
              customerId: 'AKROS-E2E-PERSON-STUCK',
              firstName: personName,
              kind: 'PERSON',
              lastName: 'Osoba z dřívějšího vydání',
            },
            refusedStep: 'party.registry.add-contact-point',
          },
        ] as const)
      : [];
  const stuckJobs: { readonly customer: (typeof stuck)[number]['customer']; readonly jobId: string }[] = [];
  for (const { customer, refusedStep } of stuck) {
    const jobId = yield* submit(customer, `AKROS-E2E-stable-stuck-${customer.customerId}`);
    yield* seedStuckJob(admin, jobId, refusedStep);
    expect((yield* jobStatus(jobId)).status).toBe('running');
    stuckJobs.push({ customer, jobId });
  }

  // STABLE: a job whose execution delivery went dead before the release, its steps never run. The boot's dead-job
  // settlement releases the delivery and settles the job: Symmy reads it finished, its steps withdrawn.
  const deadCustomer = {
    businessName: 'AKROS-E2E TEST Organizace s mrtvým doručením',
    customerId: 'AKROS-E2E-ORG-DEAD',
    kind: 'ORGANIZATION',
  } as const;
  const deadJobId = history === 'stable' ? yield* submit(deadCustomer, 'AKROS-E2E-stable-dead') : undefined;
  if (deadJobId !== undefined) {
    yield* seedPriorDelivery(admin, deadJobId, 'dead');
    const settlement = yield* Effect.gen(function* settleAsAdmin() {
      const adminDatabase = yield* Layer.build(ApplicationCompositionAuthorityAdminDatabaseLive);
      return yield* settleDeadSymmyJobs().pipe(Effect.provideContext(adminDatabase));
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ DATABASE_ADMIN_URL: connections.admin, DATABASE_URL: connections.runtime }),
      ),
    );
    expect(settlement.refused).toEqual([]);
    expect(settlement.settled).toHaveLength(1);
    const dead = yield* jobStatus(deadJobId);
    expect(dead.status).toBe('completed_none');
    expect((dead.items ?? []).flatMap(({ effects }) => effects.map(({ status }) => status))).not.toContain('waiting');
  }

  // STABLE: the release arrives while those jobs are outstanding and Symmy keeps sending.
  const liveJobs = yield* Effect.forEach(
    stuckJobs.slice(0, 1),
    ({ customer, jobId }) =>
      releaseBesideImport({
        admin,
        boot: runCustomerBootstrap(connections),
        resend: submit(customer, `AKROS-E2E-stable-stuck-${customer.customerId}`),
        resentJobId: jobId,
        submitNew: (live) => submit(live, `AKROS-E2E-stable-live-${live.customerId}`),
      }),
    { concurrency: 1 },
  ).pipe(Effect.map((released) => released.flat()));

  // Why an owner refused the worker: the gate's own decisions and the Party and Privacy executors it chose from.
  const accessDiagnostics = Effect.all([
    admin`select capability_key, outcome, reasons_json, actor_principal_id, delegate_app_id, delegate_principal_id,
        on_behalf_of_principal_id, target from core.access_decision_logs
      where tenant_id=${tenantId} and outcome <> 'ALLOWED' order by decided_at desc limit 20`,
    admin`select b.principal_id, p.kind, b.workload_key, b.status,
        array(select cb.legal_entity_id from core.access_workload_company_bindings cb
          where cb.tenant_id=b.tenant_id and cb.workload_binding_id=b.binding_id and cb.status='active') as companies
      from core.access_workload_bindings b join core.principals p on p.tenant_id=b.tenant_id and p.principal_id=b.principal_id
      where b.tenant_id=${tenantId} and b.workload_key like 'party.registry.%' order by b.workload_key`,
  ]).pipe(
    Effect.map((rows) => `access: ${JSON.stringify(rows)}`),
    Effect.orElseSucceed(() => 'access: unreadable'),
  );
  const worker = yield* startProductWorker(
    workerArtifact,
    { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'AKROS_FULL_PATH_WORKER' },
    symmyKey,
  );
  const jobs = yield* Effect.forEach(
    documentedCustomerRequests,
    (customer) =>
      submit(customer, `AKROS-E2E-${history}-${customer.customerId}`).pipe(
        Effect.map((jobId) => ({ customer, jobId })),
      ),
    { concurrency: 1 },
  );
  // One request carrying several customers: one job, one request item per customer.
  const [batchLead] = batchedCustomerRequest;
  const batchJobId = yield* submit(batchLead, `AKROS-E2E-${history}-BATCH`, batchedCustomerRequest);
  const finishedJob = (jobId: string) =>
    observe(jobStatus(jobId), ({ status }) => finished(status), `The job ${jobId} did not finish`);
  const pricedJobs = yield* sendPricedCompany({
    earlierJobIds: [...jobs.map(({ jobId }) => jobId), batchJobId, ...stuckJobs.map(({ jobId }) => jobId)],
    finishedJob,
    headers,
    history,
    shellUrl: shell.baseUrl,
    submit,
  });
  const releasedJobs = [...liveJobs, ...pricedJobs];
  const priceSteps = yield* priceAssignmentSteps(admin);
  // The price class the admission read is the one the company's one assignment step names; an unknown one plans none.
  expect(priceSteps.map(({ code }) => code)).toEqual(pricedJobs.slice(0, 1).map(() => pricedCustomer.priceGroupCode));
  const unfinished: unknown[] = [];
  for (const { customer, jobId } of [...jobs, { customer: batchLead, jobId: batchJobId }, ...stuckJobs, ...liveJobs]) {
    const status = yield* observe(
      jobStatus(jobId),
      ({ status: phase }) => finished(phase),
      `The job of ${customer.customerId} did not finish`,
    ).pipe(
      Effect.tapError(() =>
        Effect.all([worker.diagnostic, diagnostics, accessDiagnostics]).pipe(
          Effect.flatMap((text) => Effect.logError(text)),
        ),
      ),
    );
    // Every step of every documented customer succeeded: the job finished with all of them accepted.
    unfinished.push(...notAllAccepted(customer.customerId, status));
  }
  yield* Effect.all([worker.diagnostic, diagnostics, accessDiagnostics]).pipe(
    Effect.flatMap((text) => Effect.logError(JSON.stringify(unfinished), text)),
    Effect.when(Effect.succeed(unfinished.length > 0)),
  );
  // The resumed delivery of the stuck job completed on its very next attempt, the 18th, instead of backing off again.
  for (const { jobId } of stuckJobs) {
    yield* expectResumedOnNextAttempt(admin, jobId);
  }
  // Every job, the batch and the resumed one included, finished with every step accepted: the refused steps are named.
  expect(JSON.stringify(unfinished)).toBe('[]');

  yield* expectPriceClasses(admin, pricedJobs, finishedJob).pipe(
    Effect.andThen(
      expectPriceClassReactions({
        admin,
        createLists: (codes) =>
          createPriceLists({
            codes,
            finishedJob,
            headers,
            idempotencyKey: 'AKROS-E2E-stable-more-price-lists',
            shellUrl: shell.baseUrl,
          }),
        finishedJob,
        headers,
        shellUrl: shell.baseUrl,
        submit,
      }),
    ),
    Effect.when(Effect.succeed(history === 'stable')),
  );

  const batch = yield* jobStatus(batchJobId);
  expect(batch.items ?? []).toHaveLength(batchedCustomerRequest.length);

  // The same request again with the same idempotency key is the same job: no second admission, no second customer.
  const replayed = yield* submit(batchLead, `AKROS-E2E-${history}-BATCH`, batchedCustomerRequest);
  expect(replayed).toBe(batchJobId);
  const replayedStatus = yield* jobStatus(replayed);
  expect(replayedStatus.status).toBe('completed_all');
  expect(replayedStatus.items ?? []).toHaveLength(batchedCustomerRequest.length);

  // The next incremental sync is a different job, even when it sends the same billing address again.
  const nextId = yield* submit(organizationWithContacts, `AKROS-E2E-${history}-NEXT-CUSTOMER-SYNC`);
  expect(jobs.map(({ jobId }) => jobId)).not.toContain(nextId);
  const next = yield* observe(
    jobStatus(nextId),
    ({ status }) => finished(status),
    'The repeated organization import did not finish',
  );
  const addresses = yield* client
    .get(`${shell.baseUrl}/api/symmy/v1/admin/customers?limit=50&fields=addresses`, { headers })
    .pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(SymmyCustomersResponseSchema)),
    );
  expectUnchangedOrganization(next, addresses);

  // Symmy reads every customer back, each a Party with its customer profile.
  const readback = yield* client.get(`${shell.baseUrl}/api/symmy/v1/admin/customers?limit=50`, { headers }).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(Schema.decodeUnknownEffect(SymmyCustomersResponseSchema)),
  );
  const read = new Set<string>(readback.customers.map(({ sourceRecordId }) => sourceRecordId));
  const imported = [
    ...documentedCustomerRequests,
    ...batchedCustomerRequest,
    ...stuckJobs.map((stuckJob) => stuckJob.customer),
    ...releasedJobs.map(({ customer }) => customer),
  ];
  for (const customer of imported) {
    expect({ customerId: customer.customerId, read: read.has(customer.customerId) }).toEqual({
      customerId: customer.customerId,
      read: true,
    });
  }
  // The replay created nothing: exactly one customer per imported customer id.
  expect(readback.count).toBe(imported.length);
  // Each is a Party with its customer profile, the stuck job's Party included: no Party is left without one.
  expect(new Set(readback.customers.map(({ partyRef }) => partyRef.resourceId)).size).toBe(readback.customers.length);
  // The customers of one request stay separate customers: each its own Party, none merged into a sibling.
  const batchParties = readback.customers.flatMap(({ partyRef, sourceRecordId }) =>
    batchedCustomerRequest.some(({ customerId }) => customerId === sourceRecordId) ? [partyRef.resourceId] : [],
  );
  expect(new Set(batchParties).size).toBe(batchedCustomerRequest.length);
  // Check the whole ledger after replay: omitted VAT must not produce even a NON_PAYER declaration.
  const vatStatuses = yield* admin`select t.source_record_id, t.status, t.source, t.issuer_id, t.source_namespace,
      t.route_id, t.legal_entity_id, t.revision,
      t.source_revision=b.source_revision and t.valid_from=(b.source_intent->>'effectiveAt')::timestamptz
        and t.counterparty_ref=p.counterparty_resource_id as matches_profile,
      e.job_id=${batchJobId} and e.effect#>>'{ref,operation,entrypointKey}'='commerce.tax.import-buyer-vat-status'
        and e.effect#>>'{intent,payload,sourceRecordId}'=t.source_record_id as matches_effect
    from tax.tax_buyer_vat_status_declarations t
    left join symmy_integration.job_effects e on e.effect_id::text=t.evidence_note_ref
    left join commerce_customer_context.customer_profile_source_bindings b
      on b.tenant_id=t.tenant_id and b.legal_entity_id=t.legal_entity_id and b.record_id=t.source_record_id
      and b.issuer=t.issuer_id and b.namespace=t.source_namespace
    left join commerce_customer_context.counterparty_purchasing_profiles p
      on p.tenant_id=b.tenant_id and p.counterparty_purchasing_profile_id=b.customer_profile_id
    where t.tenant_id=${tenantId} order by t.source_record_id`;
  const provenance = {
    issuer_id: symmyIssuer,
    legal_entity_id: legalEntityId,
    matches_effect: true,
    matches_profile: true,
    revision: 1,
    route_id: SYMMY_DEMO_CUSTOMERS_ROUTE,
    source: 'ERP_VIA_SYMMY',
    source_namespace: sourceNamespace,
  };
  expect(vatStatuses).toEqual([
    { ...provenance, source_record_id: 'AKROS-E2E-BATCH-ORG', status: 'VAT_PAYER' },
    { ...provenance, source_record_id: 'AKROS-E2E-BATCH-ORG-PHONE', status: 'NON_PAYER' },
  ]);
  expect(
    yield* admin`select b.record_id from commerce_customer_context.customer_profile_source_bindings b
      join commerce_customer_context.counterparty_purchasing_profiles p
        on p.tenant_id=b.tenant_id and p.counterparty_purchasing_profile_id=b.customer_profile_id
      where b.tenant_id=${tenantId} and (b.source_intent ? 'vatPayer' or p.vat_payer is not null
        or p.vat_payer_observed_at is not null)`,
  ).toEqual([]);
  // Every imported customer, persons included, is a current CUSTOMER Counterparty of the company, so the staff
  // customer list reads and paginates it.
  const staffListed = yield* admin`select c.party_id as party_id from party.counterparties c
    join party.counterparty_role_periods r
      on r.tenant_id = c.tenant_id and r.legal_entity_id = c.legal_entity_id and r.counterparty_id = c.counterparty_id
    where c.tenant_id=${tenantId} and c.legal_entity_id=${legalEntityId} and c.archived_at is null
      and r.role_type='CUSTOMER' and r.state='ACTIVE' and r.valid_from <= now()
      and (r.valid_to is null or r.valid_to > now())`;
  const staffListedPartyIds = new Set(staffListed.map(({ party_id }) => party_id));
  expect(staffListed).toHaveLength(imported.length);
  expect(readback.customers.filter(({ partyRef }) => !staffListedPartyIds.has(partyRef.resourceId))).toEqual([]);
  // What Symmy reads of each customer: the Party type, the name it sent, its contacts and an organisation's IČO and DIČ.
  const readOf = (customerId: string) => {
    const party = readback.customers.find(({ sourceRecordId }) => sourceRecordId === customerId)?.party;
    return party?.outcome === 'AVAILABLE'
      ? {
          businessName: party.businessName,
          contacts: party.contactPoints.map(({ normalizedValue, type }) => `${type}:${normalizedValue}`).toSorted(),
          firstName: party.firstName,
          identifiers: party.officialIdentifiers,
          lastName: party.lastName,
          partyType: party.partyType,
        }
      : { customerId, party: 'not read back' };
  };
  for (const customer of imported) {
    const expected =
      customer.kind === 'ORGANIZATION'
        ? { businessName: customer.businessName, firstName: null, lastName: null, partyType: 'ORGANIZATION' }
        : { businessName: null, firstName: customer.firstName, lastName: customer.lastName, partyType: 'PERSON' };
    expect(readOf(customer.customerId)).toMatchObject(expected);
  }
  expect(readOf('AKROS-E2E-ORG-ICO-DIC')).toMatchObject({
    businessName: 'AKROS-E2E TEST Organizace IČO DIČ',
    identifiers: [
      { normalizedValue: 'CZ12345679', type: 'CZ_DIC' },
      { normalizedValue: '12345679', type: 'ICO' },
    ],
  });
  // Count only complete stdout events through the readback after all imports, not interleaved diagnostic text.
  const partyReceiver = yield* Effect.fromNullishOr(receivers.find(({ appId }) => appId === 'party-registry'));
  const lookup = JSON.stringify({ type: 'fixture-vies-lookup' });
  const lookups = yield* Stream.fromQueue(partyReceiver.output).pipe(
    Stream.takeUntil((line) => Option.isSome(profileExportRead(line))),
    Stream.filter((line) => line === lookup),
    Stream.runCount,
    Effect.timeoutOrElse({
      duration: Duration.seconds(10),
      orElse: () => unavailable('Party Registry did not report the customer readback'),
    }),
  );
  // The import never waits for a public register: both lookups of the company are queued for the background.
  expect(lookups).toBe(0);
  expect(
    yield* admin`select vies->>'status' as status from party.party_official_identifiers
      where tenant_id=${tenantId} and identifier_type_key='CZ_DIC' and normalized_value='CZ12345679'`,
  ).toEqual([{ status: null }]);
  expect(
    yield* admin`select register, identifier, status, attempts from party.party_register_enrichment
      where tenant_id=${tenantId} and identifier in ('12345679', 'CZ12345679') order by register`,
  ).toEqual([
    { attempts: 0, identifier: '12345679', register: 'ARES', status: 'pending' },
    { attempts: 0, identifier: 'CZ12345679', register: 'VIES', status: 'pending' },
  ]);
  expect(readOf(nameOnlyOrganizationId)).toMatchObject({ contacts: [], identifiers: [] });
  expect(readOf('AKROS-E2E-ORG-CONTACTS')).toMatchObject({
    contacts: ['EMAIL:akros-e2e+symmy-3@example.com', 'PHONE:+420555000103'],
    identifiers: [],
  });
  expect(readOf('AKROS-E2E-PERSON-CONTACTS')).toMatchObject({
    contacts: ['EMAIL:akros-e2e+symmy-4@example.com'],
    identifiers: [],
  });
  // The dead job's customer was never imported.
  expect(read.has('AKROS-E2E-ORG-DEAD')).toBe(false);

  // After the v2 source-sync policy lapsed: the boot self-check, which asks every documented customer's questions
  // through the runtime's own rules (the source-sync policy's currency as Privacy decides it, every dated authority
  // record the import depends on), still finds the import ready and the authorization current.
  const later = yield* runCustomerBootstrap(connections).pipe(
    Effect.provideServiceEffect(Clock.Clock, clockAt(afterPolicyLapse)),
  );
  expect(later.privacyAuthority).toEqual({
    authorizationId: first.privacyAuthority.authorizationId,
    outcome: 'verified',
  });
  expect(later.readyForSourceSync).toBe(true);
  return yield* Effect.void;
});
