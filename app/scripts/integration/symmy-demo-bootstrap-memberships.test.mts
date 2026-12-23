/**
 * Symmy's documented public bodies through the full request path (Shell Symmy ingress, governed dispatch, owner job
 * admission, the Symmy worker and the owners) after the REAL AKROS customer authority bootstrap
 * (`scripts/demo/symmy-demo-customer-authority.mts`), on the AKROS tenant and company the bootstrap is pinned to:
 *
 * - a fresh database: the original Symmy enrollment only (the integration's customer group route);
 * - a database shaped like STABLE's history: the records the previous release's bootstrap wrote (the customers route
 *   before the Party name update, the internal membership source of the group's own namespace, the first generation
 *   of the customers route's Privacy authorization) and a group whose membership route the database materialized in
 *   the internal form, which refuses Symmy's documented membership body until the bootstrap ran.
 *
 * In both, the customers batch admits persons and an organization, and the group membership route admits a person-only,
 * an organization-only and a mixed batch, each in its own group (a failure names the member kind), into groups whose
 * route the bootstrap upgraded or the database materialized; every job completes all of its items, the memberships are
 * current in Commerce, and a replay of a batch answers the same completed job. A member is read under the customers route's Privacy authorization, signed as the native
 * Privacy receiver for the integration: the authorization the bootstrap records lists both.
 */
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { writeTestTenantScopes } from '@app/core-runtime/testing/tenant-access';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { SymmyRouteExecutionConfigurationSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { PgClient } from '@effect/sql-pg';
import { assert, expect, it } from 'effect-rstest';
import { Config, ConfigProvider, Duration, Effect, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../database/identity-enrollment.ts';
import { stageWorkloadBindingIds, stageWorkloadCompanyIds } from '../demo/register-stage-workloads.mts';
import {
  bootstrapSymmyDemoCustomerAuthority,
  buildSymmyDemoCustomerRoutes,
  readSymmyDemoCustomerEnvironment,
  SYMMY_DEMO_CUSTOMER_COMPANY,
  SYMMY_DEMO_CUSTOMER_TENANT,
  SYMMY_DEMO_CUSTOMERS_ROUTE,
  SYMMY_DEMO_GROUPS_ROUTE,
  SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
  SYMMY_DEMO_MEMBERSHIP_NAMESPACE,
  SymmyDemoCustomerAuthorityLive,
  SymmyDemoCustomerDiscoveryLive,
  symmyDemoMembershipRouteId,
} from '../demo/symmy-demo-customer-authority.mts';
import {
  ensureSymmyDemoPrivacyAuthority,
  symmyDemoCustomerPrivacyAuthority,
  symmyDemoIntakeGrant,
} from '../demo/symmy-demo-privacy-authority.mts';
import { SymmyRouteSettingsSchema } from '../../verticals/symmy-integration/shared/actions/manage-symmy-routes.ts';
import { symmyManagedRouteConfiguration } from '../../verticals/symmy-integration/src/ops/symmy-route-templates.ts';
import {
  collectFixtureDiagnostics,
  describeFixtureDiagnostics,
  encodeFixtureOwnerDiagnostics,
  fixtureDiagnosticTail,
} from './support/fixture-diagnostics.mts';
import { customerFixtureServices } from './support/symmy-c14-customer-assignment-fixture.mts';
import {
  bindCustomerFixtureProviderKey as bindProviderKey,
  customerFixtureUuid as uuid,
  seedCustomerFixtureProviderPrincipal as seedPrincipal,
} from './support/symmy-c14-customer-native-authority.mts';
import {
  SymmyC14ProductFixtureUnavailable,
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  nativePorts,
  productComposition,
  startProductOwner,
  startProductWorker,
} from './support/symmy-c14-product-runtime.mts';
import { recordSymmyRetentionPolicies } from './support/symmy-route-data-fixture.mts';

const tenantId = SYMMY_DEMO_CUSTOMER_TENANT;
const legalEntityId = SYMMY_DEMO_CUSTOMER_COMPANY;
const issuer = 'symmy-akros';
const namespace = 'akros-erp';
const revision = 'v1';
const symmyAppId = 'symmy-integration';
const commerceAppId = 'commerce-customer-context';
const appIds = ['party-registry', commerceAppId, 'privacy', symmyAppId] as const;
const ownerAppIds = appIds.filter((appId) => appId !== symmyAppId);
const prefixes = {
  [commerceAppId]: '/commerce-customer-context-api',
  'party-registry': '/party-registry-api',
  privacy: '/privacy-api',
  [symmyAppId]: '/symmy-integration-api',
} as const;
const executorKey = 'integration.symmy.execute-symmy-job';
/**
 * The native system workloads the Symmy executor holds in the AKROS company, as one enrolled system principal (the
 * customer conformance fixtures' executor): the owners' source writers and readers and the Privacy checks.
 */
const executorWorkloads = [
  executorKey,
  'party.registry.source-write',
  'commerce.customer-context.source-write',
] as const;
/** The native receivers the release enrolls, each its own system principal as on every environment. */
const receiverWorkloads = [
  'party.registry.source-read',
  'commerce.customer-context.source-profile-proof',
  'commerce.customer-context.organization-ico-facts.read',
  'privacy.core.source-processing-check',
  'privacy.core.organization-business-check',
  'privacy.core.organization-profile-ico-check',
  'integration.symmy.source-organization-facts.read',
  'pricing.price-group-catalog.source-read',
] as const;
/**
 * The native Commerce source reader the normal release enrolls (as on every environment, a system principal of its
 * own): the receiver of the reads the Shell makes for the integration, among them a member's current profile.
 */
const commerceReaderWorkload = 'commerce.customer-context.source-read';
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });

/** Symmy's documented public bodies (`app/apps/shell-super-app/api/symmy/docs.ts`). */
const person = { customerId: 'ABRA-PERSON-1', firstName: 'Jana', kind: 'PERSON', lastName: 'Nováková' } as const;
const otherPerson = { customerId: 'ABRA-PERSON-2', firstName: 'Petr', kind: 'PERSON', lastName: 'Dvořák' } as const;
const organization = {
  businessName: 'Stavebniny Novák s.r.o.',
  customerId: 'ABRA-ORG-1',
  kind: 'ORGANIZATION',
} as const;
const group = (code: string, businessCode: string, name: string) => ({
  businessCode,
  code,
  description: `${name} zákazníci AKROS`,
  meaningKey: `akros.${code.toLowerCase()}-customers`,
  membershipCriteria: `Zákazníci, kterým AKROS ERP přiřadil skupinu ${businessCode}`,
  name,
  purpose: `${name} ceny a podmínky AKROS řízené z ERP`,
});
const retailGroup = group('MALOOBCHOD', 'MO', 'Maloobchod');
const wholesaleGroup = group('VELKOOBCHOD', 'VO', 'Velkoobchod');
const partnerGroup = group('PARTNERI', 'PA', 'Partneři');

const AcceptedSchema = Schema.Struct({
  jobId: Schema.String.pipe(Schema.brand('SymmyDemoJobId')),
  status: Schema.Literal('queued'),
});
/** A documented public request body: customers, customer groups or a group's members. */
interface SymmyPublicBody {
  readonly customerGroups?: readonly (typeof retailGroup)[];
  readonly customers?: readonly object[];
}
const membersBody = (...customerIds: readonly string[]): SymmyPublicBody => ({
  customers: customerIds.map((customerId) => ({ customerId })),
});
const JobSchema = Schema.Struct({ status: Schema.String });
/** A current Commerce membership of a member profile kind, managed by the ERP membership source. */
const managed = (profileKind: string) => ({ manager: SYMMY_DEMO_MEMBERSHIP_NAMESPACE, profileKind });
const terminal: ReadonlySet<string> = new Set([
  'completed_all',
  'completed_partial',
  'completed_none',
  'indeterminate',
]);

/** The records the previous release's bootstrap wrote: what STABLE holds before this release boots. */
const seedPreviousRelease = Effect.fn('SymmyDemoMemberships.seedPreviousRelease')(function* seedPreviousRelease(
  admin: PgClient.PgClient,
  identities: {
    readonly commerceReaderId: string;
    readonly executorId: string;
    readonly governanceId: string;
    readonly integrationId: string;
  },
) {
  const { commerceReaderId, executorId, governanceId, integrationId } = identities;
  for (const key of ['integration.symmy-admit', 'integration.symmy-poll', 'privacy.core.source-processing-intake']) {
    const ids = stageWorkloadBindingIds(tenantId, integrationId, key);
    const companyIds = stageWorkloadCompanyIds(tenantId, ids.bindingId, legalEntityId);
    yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
      values(${ids.bindingId},${ids.bindingIncarnation},${tenantId},${integrationId},${key},'active')`;
    yield* admin`insert into core.access_workload_company_bindings
      (company_binding_id,incarnation,tenant_id,workload_binding_id,legal_entity_id,status)
      values(${companyIds.companyBindingId},${companyIds.companyIncarnation},${tenantId},${ids.bindingId},
        ${legalEntityId},'active')`;
  }
  // The customers route as an earlier release enrolled it, before its organization plan needed the Party name update.
  const customers = (yield* buildSymmyDemoCustomerRoutes(integrationId, [])).find(
    ({ routeKey }) => routeKey === 'customersBatch',
  );
  assert.isDefined(customers);
  const current = yield* Schema.encodeEffect(SymmyRouteExecutionConfigurationSchema)(customers.configuration);
  const earlier = {
    ...current,
    items: current.items.map((item) => ({
      ...item,
      effects: item.effects.filter(({ operation }) => operation.entrypointKey !== 'party.registry.update-party'),
    })),
  };
  yield* admin`insert into symmy_integration.job_routes
    (tenant_id,legal_entity_id,principal_id,route_id,route_key,route_revision,mapping_version,
      fixture_ids,fixture_plan,lifecycle_policy,active)
    values(${tenantId},${legalEntityId},${integrationId},${SYMMY_DEMO_CUSTOMERS_ROUTE},'customersBatch',${revision},
      ${revision},array['INTERNAL_C14'],${admin.json(earlier)},${admin.json(customers.lifecyclePolicy ?? null)},true)`;
  // The owner source routes the previous bootstrap recorded; the membership source named the group's own namespace.
  yield* admin`insert into commerce_customer_context.customer_profile_source_routes
    (tenant_id,legal_entity_id,route_id,route_revision,mapping_revision,issuer,namespace,record_type,
      principal_id,active,source_reader_principal_ids)
    values(${tenantId},${legalEntityId},${SYMMY_DEMO_CUSTOMERS_ROUTE},${revision},${revision},${issuer},${namespace},
      'CUSTOMER',${executorId},true,ARRAY[${commerceReaderId}]::uuid[])`;
  yield* admin`insert into commerce_customer_context.saved_address_source_routes
    (tenant_id,legal_entity_id,route_ref,route_revision,mapping_revision,issuer,namespace,record_type,principal_id,active)
    values(${tenantId},${legalEntityId},${SYMMY_DEMO_CUSTOMERS_ROUTE},${revision},${revision},${issuer},${namespace},
      'CUSTOMER',${executorId},true)`;
  yield* admin`insert into commerce_customer_context.customer_group_definition_source_routes
    (tenant_id,legal_entity_id,route_id,route_revision,mapping_revision,issuer,namespace,
      principal_id,active,source_reader_principal_ids)
    values(${tenantId},${legalEntityId},${SYMMY_DEMO_GROUPS_SOURCE_ROUTE},${revision},${revision},${issuer},${namespace},
      ${executorId},true,ARRAY[${integrationId},${commerceReaderId}]::uuid[])`;
  yield* admin`insert into commerce_customer_context.customer_group_membership_source_routes
    (tenant_id,legal_entity_id,route_id,route_revision,issuer,source_namespace,principal_id,active,allow_complete)
    values(${tenantId},${legalEntityId},${SYMMY_DEMO_GROUPS_SOURCE_ROUTE},${revision},${issuer},${namespace},
      ${executorId},true,false)`;
  // The first generation of the customers route's Privacy authorization: the integration's customer intake alone,
  // listing the integration's key and no native receiver.
  const input = {
    commerceWriterPrincipalId: executorId,
    governancePrincipalId: governanceId,
    integrationPrincipalId: integrationId,
    legalEntityId,
    privacyReceiverPrincipalId: commerceReaderId,
    tenantId,
  };
  const spec = symmyDemoCustomerPrivacyAuthority({ ...input, issuer, namespace, routeId: SYMMY_DEMO_CUSTOMERS_ROUTE });
  const first = yield* ensureSymmyDemoPrivacyAuthority(
    input,
    {
      ...spec,
      generation: 'customers-v1',
      grants: [symmyDemoIntakeGrant],
      principals: [{ authMethod: 'api_key', principalId: integrationId }],
    },
    'apply',
  ).pipe(Effect.provideService(PgClient.PgClient, admin));
  expect(first.outcome).toBe('created');
});

const runWorld = Effect.fn('SymmyDemoMemberships.world')(function* runWorld(history: 'fresh' | 'stable') {
  const ports = yield* nativePorts(appIds);
  const { contracts, snapshot } = yield* productComposition(
    Object.fromEntries([...ports].map(([appId, port]) => [appId, `http://127.0.0.1:${port}/`])),
  );
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  const runtime = yield* PgClient.make({ url: Redacted.make(isolated.connections.runtime.connectionString) });
  const admin = yield* PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) });
  const shell = yield* makeApiKeyGatewayNativeFixture({
    additionalRelaySources: ownerAppIds.map((sourceAppId) => ({ sourceAppId })),
    ownedDatabase: isolated,
    productionGate: true,
    relaySource: { sourceAppId: symmyAppId },
    snapshotJson: yield* encodeProductComposition(snapshot),
  });

  // The AKROS tenant and company, its human owner and the Symmy integration, as every environment has them.
  yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
    values(${tenantId},'AKROS','akros','active','cs')`;
  yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
    values(${legalEntityId},${tenantId},'AKROS s.r.o.','CZ','AKROS_BOOTSTRAP_FIXTURE','active')`;
  const integration = yield* seedPrincipal(admin, tenantId, 'integration', shell.providerUserId);
  const executorId = yield* uuid;
  const governanceId = yield* uuid;
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
    values(${executorId},${tenantId},'system','active','AKROS Symmy executor',${executorKey}),
      (${governanceId},${tenantId},'human','active','AKROS owner',null)`;
  for (const module of snapshot.composition.modules) {
    yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state)
      values(${tenantId},${module.moduleId},'active') on conflict do nothing`;
  }
  yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state)
    values(${tenantId},'core.identity','active') on conflict do nothing`;
  yield* testCoreDatabase.pipe(
    Effect.provideService(PgClient.PgClient, runtime),
    Effect.flatMap((core) =>
      writeTestTenantScopes(core, { legalEntityIds: [legalEntityId], principalId: governanceId, tenantId }),
    ),
  );
  const [tenantScope] = yield* admin<{ scopeId: string }>`select scope_id as "scopeId" from core.access_scopes
    where tenant_id=${tenantId} and legal_entity_id is null limit 1`;
  assert.isDefined(tenantScope);
  yield* admin`insert into core.access_memberships
    (membership_id,tenant_id,scope_id,principal_id,recorded_by,kind,status,valid_from)
    values(${yield* uuid},${tenantId},${tenantScope.scopeId},${governanceId},${governanceId},'owner','active',
      clock_timestamp() - interval '1 minute')`;
  yield* provisionFixtureStaffSearch({
    principalId: executorId,
    runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    snapshot,
    tenantId,
  });
  const commerceReaderId = yield* uuid;
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
    values(${commerceReaderId},${tenantId},'system','active','AKROS Commerce source reader', ${commerceReaderWorkload})`;
  const receivers: (readonly [string, string])[] = [];
  for (const workload of receiverWorkloads) {
    const receiverId = yield* uuid;
    const displayName = `AKROS ${workload}`;
    yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
      values(${receiverId},${tenantId},'system','active',${displayName}, ${workload})`;
    receivers.push([receiverId, workload]);
  }
  const holdings = [
    ...executorWorkloads.map((workload) => [executorId, workload] as const),
    [commerceReaderId, commerceReaderWorkload] as const,
    ...receivers,
  ];
  for (const [holder, workload] of holdings) {
    const bindingId = yield* uuid;
    yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
      values(${bindingId},${yield* uuid},${tenantId},${holder},${workload},'active')`;
    yield* admin`insert into core.access_workload_company_bindings
      (company_binding_id,incarnation,tenant_id,workload_binding_id,legal_entity_id,status)
      values(${yield* uuid},${yield* uuid},${tenantId},${bindingId},${legalEntityId},'active')`;
  }
  // The integration's original customer group route: the Symmy enrollment every AKROS environment starts from.
  const groupsSettings = yield* Schema.decodeUnknownEffect(SymmyRouteSettingsSchema)({
    retentionDays: 30,
    source: { issuerId: issuer, sourceNamespace: namespace },
  });
  const groupsConfiguration = {
    ...symmyManagedRouteConfiguration(
      { legalEntityId, principalId: integration.principalId, tenantId },
      'customerGroupsBatch',
      groupsSettings,
    ),
    sourceRouteId: SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
  };
  const groupsPolicy = { policyId: 'akros-symmy-customer-groups', revision };
  yield* admin`insert into symmy_integration.job_routes
    (tenant_id,legal_entity_id,principal_id,route_id,route_key,route_revision,mapping_version,
      fixture_ids,fixture_plan,lifecycle_policy,active)
    values(${tenantId},${legalEntityId},${integration.principalId},${SYMMY_DEMO_GROUPS_ROUTE},'customerGroupsBatch',
      ${revision},${revision},array['INTERNAL_C14'],${admin.json(groupsConfiguration)},${admin.json(groupsPolicy)},true)`;
  yield* recordSymmyRetentionPolicies(admin, [
    {
      ...groupsPolicy,
      governanceLegalEntityId: legalEntityId,
      retentionMs: Duration.toMillis(Duration.days(30)),
      routeId: SYMMY_DEMO_GROUPS_ROUTE,
      targetLegalEntityId: legalEntityId,
      tenantId,
    },
  ]);
  if (history === 'stable') {
    yield* seedPreviousRelease(admin, {
      commerceReaderId,
      executorId,
      governanceId,
      integrationId: integration.principalId,
    });
  }

  // The App Host: discovery before the owners start (their environment), the boot stages after the migrations.
  const boot = ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
      DATABASE_URL: isolated.connections.runtime.connectionString,
      ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
    }),
  );
  const discovered = yield* readSymmyDemoCustomerEnvironment.pipe(
    Effect.provide(SymmyDemoCustomerDiscoveryLive),
    Effect.provide(boot),
  );
  const bootstrap = bootstrapSymmyDemoCustomerAuthority('apply').pipe(
    Effect.provide(SymmyDemoCustomerAuthorityLive),
    Effect.provide(boot),
  );

  const key = yield* shell.issueFixtureProviderKey(integration);
  yield* bindProviderKey(admin, integration, key.providerKeyId);
  yield* key.acknowledgeBinding;
  const moduleKeys = new Map<string, Redacted.Redacted>([[symmyAppId, (yield* shell.provisionRelaySource()).secret]]);
  for (const appId of ownerAppIds) {
    moduleKeys.set(appId, (yield* shell.provisionModuleSource(appId)).secret);
  }
  const ownerUrl = (variable: string) =>
    Config.Redacted(variable).pipe(
      Effect.map((configured) => {
        const url = new URL(Redacted.value(configured));
        url.pathname = `/${isolated.connections.runtime.database}`;
        url.hostname = isolated.connections.runtime.host;
        url.port = String(isolated.connections.runtime.port);
        return url.href;
      }),
    );
  const { ONTOS_COMMERCE_ERP_MEMBERSHIP_DECISION_KEY: decisionKey, ...sharedEnvironment } = discovered.environment;
  const environment = {
    ...sharedEnvironment,
    APP_ENV_PATH: '/dev/null',
    DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
    DATABASE_URL: isolated.connections.runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
    ONTOS_C14_TRACE_PROBLEMS: 'true',
    ONTOS_GATEWAY_ISSUER: shell.issuer,
    ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
    ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
    PARTY_REGISTRY_DATABASE_URL: yield* ownerUrl('PARTY_REGISTRY_DATABASE_URL'),
    PARTY_REGISTRY_WORKER_DATABASE_URL: yield* ownerUrl('PARTY_REGISTRY_WORKER_DATABASE_URL'),
    // Every AKROS environment is a stage deployment; Privacy admits the source sync policy only there.
    ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
  };
  const ownerDiagnostics = new Map<string, Effect.Effect<string>>();
  for (const appId of appIds) {
    const contract = contracts.find(({ deployment }) => deployment.appId === appId);
    const port = ports.get(appId);
    const moduleKey = moduleKeys.get(appId);
    if (contract === undefined || port === undefined || moduleKey === undefined) {
      return yield* unavailable(`The ${appId} owner contract, port or module key is missing`);
    }
    const receiver = yield* startProductOwner({
      artifacts: yield* buildProductOwner(contract),
      contract,
      // Only the Commerce receiver holds the key it signs its ERP membership decision with (App Host OWNED_KEYS).
      environment:
        appId === commerceAppId
          ? { ...environment, ONTOS_COMMERCE_ERP_MEMBERSHIP_DECISION_KEY: decisionKey }
          : environment,
      moduleKey,
      port,
      prefix: prefixes[appId],
    });
    ownerDiagnostics.set(appId, receiver.diagnostic);
  }
  const symmy = contracts.find(({ deployment }) => deployment.appId === symmyAppId);
  const symmyKey = moduleKeys.get(symmyAppId);
  if (symmy === undefined || symmyKey === undefined) {
    return yield* unavailable('The Symmy contract or module key is missing');
  }
  const worker = yield* startProductWorker(
    yield* buildProductWorker(symmy),
    { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: `AKROS_BOOTSTRAP_${history.toUpperCase()}` },
    symmyKey,
  );

  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(key.secret) };
  const diagnostics = Effect.gen(function* diagnostics() {
    const owners = yield* collectFixtureDiagnostics(ownerDiagnostics).pipe(
      Effect.flatMap(encodeFixtureOwnerDiagnostics),
    );
    const gateway = yield* describeFixtureDiagnostics(shell.gatewayDiagnostics());
    const effects = yield* admin`select e.effect_key as "effectKey", e.state, e.outcome->>'status' as outcome,
        e.effect #>> '{ref,operation,entrypointKey}' as operation
      from symmy_integration.job_effects e where e.tenant_id=${tenantId} order by e.job_id, e.effect_key`;
    return `effects: ${JSON.stringify(effects)}; worker: ${fixtureDiagnosticTail(yield* worker.diagnostic)}; gateway: ${gateway}; owners: ${owners}`;
  });
  const submit = (path: string, idempotencyKey: string, body: SymmyPublicBody) =>
    Effect.gen(function* submitPublicBody() {
      return yield* client.post(`${shell.baseUrl}/api/symmy/v1${path}`, {
        body: yield* HttpBody.json(body),
        headers: { ...headers, 'idempotency-key': idempotencyKey },
      });
    });
  /** Submits a durable job and reads `GET /jobs/{id}` until it ends; every item must have succeeded. */
  const completeJob = Effect.fn('SymmyDemoMemberships.completeJob')(function* completeJob(
    label: string,
    path: string,
    body: SymmyPublicBody,
    idempotencyLabel: string = label,
  ) {
    const response = yield* submit(path, `AKROS_${history.toUpperCase()}_${idempotencyLabel}`, body);
    if (response.status !== 202) {
      return yield* unavailable(
        `${history}: ${label} returned ${response.status}: ${fixtureDiagnosticTail(yield* response.text)}; ${yield* diagnostics}`,
      );
    }
    const accepted = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AcceptedSchema)));
    for (let attempt = 0; attempt < 2400; attempt += 1) {
      const read = yield* client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${accepted.jobId}`, { headers });
      const text = yield* read.text;
      const job = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(JobSchema))(text).pipe(
        Effect.mapError(() =>
          unavailable(`${history}: ${label} job read ${read.status}: ${fixtureDiagnosticTail(text)}`),
        ),
      );
      if (terminal.has(job.status)) {
        if (job.status !== 'completed_all') {
          return yield* unavailable(
            `${history}: ${label} ended ${job.status}: ${fixtureDiagnosticTail(text)}; ${yield* diagnostics}`,
          );
        }
        return accepted.jobId;
      }
      yield* Effect.sleep(Duration.millis(50));
    }
    return yield* unavailable(`${history}: ${label} job did not settle; ${yield* diagnostics}`);
  });
  const createGroups = Effect.fn('SymmyDemoMemberships.createGroups')(function* createGroups(
    label: string,
    groups: readonly (typeof retailGroup)[],
  ) {
    const response = yield* submit('/customer-groups/batch', `AKROS_${history.toUpperCase()}_${label}`, {
      customerGroups: groups,
    });
    const text = yield* response.text;
    if (response.status !== 200) {
      return yield* unavailable(
        `${history}: customer groups returned ${response.status}: ${fixtureDiagnosticTail(text)}; ${yield* diagnostics}`,
      );
    }
    expect(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(text)).toMatchObject({
      items: groups.map(({ code }) => ({ code, outcome: 'accepted' })),
    });
    return yield* Effect.void;
  });
  const membershipRoute = (code: string) =>
    admin<{
      fixtureIds: readonly string[];
      namespace: string;
      routeId: string;
    }>`select route_id as "routeId", fixture_ids as "fixtureIds",
        fixture_plan #>> '{items,0,source,sourceNamespace}' as namespace
      from symmy_integration.job_routes
      where tenant_id=${tenantId} and route_key='customerGroupCustomersBatch' and route_code=${code} and active`;

  if (history === 'stable') {
    // STABLE before this release's boot stages: a group created by Symmy gets the internal membership route, which
    // refuses Symmy's documented body (the reported 403).
    yield* createGroups('GROUP_BEFORE_BOOT', [retailGroup]);
    const [legacy] = yield* membershipRoute(retailGroup.code);
    expect(legacy).toMatchObject({ fixtureIds: ['INTERNAL_C14'], namespace });
    const refused = yield* submit(
      `/customer-groups/${retailGroup.code}/customers/batch`,
      'AKROS_STABLE_MEMBERS_BEFORE_BOOT',
      membersBody(person.customerId),
    );
    expect(refused.status).toBe(403);
  }

  // The release's boot stage: the real bootstrap, twice (a second boot only verifies).
  const first = yield* bootstrap;
  expect(first.membershipPrivacyAuthority.outcome).toBe('created');
  expect(first.privacyAuthority.outcome).toBe(history === 'stable' ? 'superseded' : 'created');
  const second = yield* bootstrap;
  expect(second.privacyAuthority.outcome).toBe('verified');
  expect(second.membershipPrivacyAuthority.outcome).toBe('verified');
  expect(
    yield* admin`select source_namespace as namespace from commerce_customer_context.customer_group_membership_source_routes
      where tenant_id=${tenantId} and legal_entity_id=${legalEntityId}`,
  ).toEqual([{ namespace: SYMMY_DEMO_MEMBERSHIP_NAMESPACE }]);
  expect(
    yield* admin`select source_namespace as namespace from privacy.source_processing_authorizations
      where tenant_id=${tenantId} and lifecycle='ACTIVE' order by source_namespace`,
  ).toEqual([{ namespace }, { namespace: SYMMY_DEMO_MEMBERSHIP_NAMESPACE }]);
  if (history === 'stable') {
    const [binding] = yield* admin<{ groupId: string }>`select customer_group_id as "groupId"
      from commerce_customer_context.customer_group_definition_source_bindings
      where tenant_id=${tenantId} and source_code=${retailGroup.code}`;
    assert.isDefined(binding);
    expect(yield* membershipRoute(retailGroup.code)).toEqual([
      {
        fixtureIds: ['ERP_MEMBERSHIP_V1'],
        namespace: SYMMY_DEMO_MEMBERSHIP_NAMESPACE,
        routeId: symmyDemoMembershipRouteId(binding.groupId),
      },
    ]);
  }

  // The customers route's authorization lists every identity the member read runs as: the integration's key and the
  // native Privacy receiver, which Privacy requires both of on one grant.
  const [privacyReceiver] = yield* admin<{ principalId: string }>`select b.principal_id as "principalId"
    from core.access_workload_bindings b where b.tenant_id=${tenantId}
      and b.workload_key='privacy.core.source-processing-check' and b.status='active'`;
  assert.isDefined(privacyReceiver);
  const [customersAuthorization] = yield* admin<{ principals: readonly unknown[] }>`select
      authorization_record->'principals' as principals from privacy.source_processing_authorizations
    where tenant_id=${tenantId} and lifecycle='ACTIVE' and source_route_ref=${SYMMY_DEMO_CUSTOMERS_ROUTE}`;
  expect(customersAuthorization?.principals).toEqual(
    expect.arrayContaining([
      { authMethod: 'api_key', principalId: integration.principalId },
      { authMethod: 'system', principalId: privacyReceiver.principalId },
    ]),
  );

  // Symmy's documented customers: persons and an organization.
  yield* completeJob('CUSTOMERS', '/customers/batch', { customers: [person, otherPerson, organization] });
  // The groups Symmy sends now get the ERP membership route at once.
  yield* createGroups(
    'GROUPS_AFTER_BOOT',
    history === 'stable' ? [wholesaleGroup, partnerGroup] : [retailGroup, wholesaleGroup, partnerGroup],
  );
  for (const code of [retailGroup.code, wholesaleGroup.code, partnerGroup.code]) {
    const [route] = yield* membershipRoute(code);
    expect(route).toMatchObject({ fixtureIds: ['ERP_MEMBERSHIP_V1'], namespace: SYMMY_DEMO_MEMBERSHIP_NAMESPACE });
  }
  /** The current Commerce memberships of one group: its member profile kinds, each managed by the ERP source. */
  const members = (code: string) =>
    admin<{ manager: string; profileKind: string }>`select p.profile_kind as "profileKind",
        m.management #>> '{manager,sourceNamespace}' as manager
      from commerce_customer_context.customer_group_memberships m
      join commerce_customer_context.customer_profiles p
        on p.tenant_id=m.tenant_id and p.customer_profile_id=m.customer_profile_id
      join commerce_customer_context.customer_group_definition_source_bindings b
        on b.tenant_id=m.tenant_id and b.customer_group_id=m.customer_group_id
      where m.tenant_id=${tenantId} and m.lifecycle='ACTIVE' and b.source_code=${code} order by p.profile_kind`;
  // Symmy's documented membership body, one member kind per batch so a refusal names the kind: persons only,
  const personPath = `/customer-groups/${wholesaleGroup.code}/customers/batch`;
  yield* completeJob('PERSON_MEMBERS', personPath, membersBody(otherPerson.customerId));
  expect(yield* members(wholesaleGroup.code)).toEqual([managed('RETAIL')]);
  // an organization only,
  const organizationPath = `/customer-groups/${retailGroup.code}/customers/batch`;
  yield* completeJob('ORGANIZATION_MEMBERS', organizationPath, membersBody(organization.customerId));
  expect(yield* members(retailGroup.code)).toEqual([managed('COUNTERPARTY')]);
  // and a person and an organization in one batch.
  const mixedPath = `/customer-groups/${partnerGroup.code}/customers/batch`;
  const mixedBody = membersBody(person.customerId, organization.customerId);
  const mixed = yield* completeJob('MIXED_MEMBERS', mixedPath, mixedBody);
  expect(yield* members(partnerGroup.code)).toEqual([managed('COUNTERPARTY'), managed('RETAIL')]);
  // A replay of each batch answers its completed job again and changes no membership.
  expect(yield* completeJob('MIXED_MEMBERS_REPLAY', mixedPath, mixedBody, 'MIXED_MEMBERS')).toBe(mixed);
  for (const [label, path, body] of [
    ['PERSON_MEMBERS', personPath, membersBody(otherPerson.customerId)],
    ['ORGANIZATION_MEMBERS', organizationPath, membersBody(organization.customerId)],
  ] as const) {
    yield* completeJob(`${label}_REPLAY`, path, body, label);
  }
  expect(yield* members(wholesaleGroup.code)).toEqual([managed('RETAIL')]);
  expect(yield* members(retailGroup.code)).toEqual([managed('COUNTERPARTY')]);
  expect(yield* members(partnerGroup.code)).toEqual([managed('COUNTERPARTY'), managed('RETAIL')]);
  yield* worker.child.kill();
  return yield* Effect.void;
});

it.live(
  'after the real bootstrap on a fresh database Symmy puts persons and organizations into customer groups',
  () => runWorld('fresh').pipe(Effect.scoped, Effect.provide(customerFixtureServices)),
  600_000,
);

it.live(
  'after the real bootstrap on a STABLE-shaped database Symmy puts persons and organizations into customer groups',
  () => runWorld('stable').pipe(Effect.scoped, Effect.provide(customerFixtureServices)),
  600_000,
);
