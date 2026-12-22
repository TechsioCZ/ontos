import { RetailCustomerProfileRefSchema } from '@app/commerce-customer-context/resources/retail-customer-profile';
import { ensureApprovedTestCatalog } from './approved-test-catalog.mts';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import { AntiResurrectionProtectionSchema } from '@app/privacy/domain/anti-resurrection';
import { seedSourceProcessingNativeFixture } from '@app/privacy/testing/source-processing-native';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { SymmyEffectIdSchema } from '@app/shared-contracts/symmy';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import {
  SymmyInternalExecutionPlanSchema,
  SymmyRouteExecutionConfigurationSchema,
} from '@app/symmy-integration/symmy-internal-contracts';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { assert, expect } from 'effect-rstest';
import { Config, DateTime, Duration, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpBody, HttpClient } from 'effect/http';
import type { HttpClientResponse } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import {
  collectFixtureDiagnostics,
  describeFixtureDiagnostics,
  encodeFixtureOwnerDiagnostics,
  fixtureDiagnosticTail,
} from './fixture-diagnostics.mts';
import {
  bindCustomerFixtureProviderKey as bindProviderKey,
  customerFixtureUuid as uuid,
  seedCustomerFixtureProviderPrincipal as seedPrincipal,
} from './symmy-c14-customer-native-authority.mts';
import { customerOccurrenceId, customersBody } from './symmy-c14-customer-public.mts';
import { internalCustomerSource, symmyC14CustomerPlanData } from './symmy-c14-customer-plan.mts';
import {
  CustomerNativeProfileInvocationSchema,
  issueCustomerProfileFixtureRecovery,
} from './symmy-c14-customer-recovery.mts';
import { customerFixtureWorkloads, customerIntakeContext, customerWorkerKey } from './symmy-c14-customer-rules.mts';
import { recordSymmyRetentionPolicies } from './symmy-route-data-fixture.mts';
import {
  SymmyC14ProductFixtureUnavailable,
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  nativePorts,
  productComposition,
  startProductOwner,
  startProductWorker,
} from './symmy-c14-product-runtime.mts';
import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../database/identity-enrollment.ts';

export const customerFixtureServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);
const receiptSchema = Schema.Struct({
  jobId: SymmyJobStatusResponseSchema.members[0].fields.jobId,
  status: Schema.Literal('queued'),
});
const nativeInvocationIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('NativeActionInvocationId'),
  Schema.decodeTo(Schema.String),
);
const effectSchema = Schema.Struct({
  effect_id: Schema.toEncoded(SymmyEffectIdSchema),
  effect_key: Schema.String,
  owner_invocation_id: Schema.OptionFromNullOr(nativeInvocationIdSchema),
  owner_receipt: Schema.Unknown,
  state: Schema.String,
});
const partyReceiptSchema = Schema.Struct({ _tag: Schema.Literal('PartyCreated'), partyRef: PartyRefSchema });
const profileReceiptSchema = Schema.Struct({
  _tag: Schema.Literal('RetailProfileEnsured'),
  partyRef: PartyRefSchema,
  profileRef: RetailCustomerProfileRefSchema,
});
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });
const commerceApp = 'commerce-customer-context';
const priceGroupApp = 'price-group-catalog';
const priceGroupCreateAction = 'pricing.price-group-catalog.create-price-group';
const priceGroupModule = 'pricing.price-group-catalog';
const priceGroupReadWorkload = 'pricing.price-group-catalog.source-read';
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const symmyAppId = 'symmy-integration';
const commerceModuleId = 'commerce.customer-context';
const partyModuleId = 'party.registry';

// A loaded CI runner can need well over 30 s to settle the actual owner graph; the poll still ends the moment it does.
const SETTLE_POLL_ATTEMPTS = 2400;

export const observeCustomerFixtureUntil = <Value, Failure, Requirements>(
  observe: Effect.Effect<Value, Failure, Requirements>,
  ready: (value: Value) => boolean,
  stage = 'customer owner dependency graph',
) =>
  Effect.gen(function* observeCustomerJob() {
    for (let attempt = 0; attempt < SETTLE_POLL_ATTEMPTS; attempt += 1) {
      const value = yield* observe;
      if (ready(value)) {
        return value;
      }
      yield* Effect.sleep(Duration.millis(50));
    }
    return yield* unavailable(`The actual ${stage} did not settle`);
  });

const assignmentAction = 'commerce.customer-context.assign-customer-price-group';
export interface SymmyC14CustomerFixtureScopeInput {
  readonly admin: PgClient.PgClient;
  readonly legalEntityId: string;
  readonly principalId: string;
  readonly runtime: PgClient.PgClient;
  readonly tenantId: string;
}
export interface SymmyC14CustomerFixtureOptions<Failure = never, Requirements = never> {
  readonly allowedOwnerOperations?: readonly {
    readonly entrypointKey: string;
    readonly moduleId: string;
    readonly schemaVersion: string;
  }[];
  readonly includeErpMembership?: boolean;
  readonly includePriceGroup?: boolean;
  readonly initializeScopes: (input: SymmyC14CustomerFixtureScopeInput) => Effect.Effect<void, Failure, Requirements>;
  readonly recordId?: string;
  readonly verifyPausedIntake?: boolean;
  readonly workloads?: readonly string[];
}

/** The Privacy subject the route admitted for a source record, and the content its standing scope covers. */
export interface ProtectedIntakeSubject {
  readonly contentScopeRefs: readonly string[];
  readonly legalEntityId: string;
  readonly subjectId: string;
  readonly tenantId: string;
}

export const seedCustomerIntakeProtection = Effect.fn('SymmyC14CustomerFixture.seedIntakeProtection')(
  function* seedIntakeProtection(admin: PgClient.PgClient, protectedSubject: ProtectedIntakeSubject) {
    const protectedAt = DateTime.formatIso(yield* DateTime.now);
    const { legalEntityId, subjectId, tenantId } = protectedSubject;
    const protectionScope = {
      contentScopeRefs: protectedSubject.contentScopeRefs,
      evidenceRefs: ['INTERNAL_C14_ERASURE_CONTROL'],
      measure: 'DELETE' as const,
      resourceRefs: [subjectId],
      subjectRef: subjectId,
      tenantId,
    };
    const protection = yield* Schema.decodeUnknownEffect(AntiResurrectionProtectionSchema)({
      ...protectionScope,
      enforcementReceipt: {
        ...protectionScope,
        authorityRef: 'INTERNAL_C14_PRIVACY_OWNER',
        operations: ['IMPORT', 'REPLAY', 'PROJECTION_REBUILD', 'BACKUP_RECOVERY'],
        ownerModuleId: 'party.registry',
        receiptRef: 'INTERNAL_C14_ERASURE_ENFORCEMENT',
        taskId: 'INTERNAL_C14_ERASURE_TASK',
      },
      outcomeStatus: 'SUCCEEDED',
      ownerExecutionOutcomeRef: 'INTERNAL_C14_ERASURE_OUTCOME',
      protectedAt,
      protectionId: yield* uuid,
      sourceDecisionRef: 'INTERNAL_C14_ERASURE_DECISION',
      sourceDecisionRevision: 1,
    });
    const protectionRecord = yield* Schema.encodeEffect(Schema.fromJsonString(AntiResurrectionProtectionSchema))(
      protection,
    );
    yield* admin`insert into privacy.anti_resurrection_protections
      (tenant_id,legal_entity_id,protection_id,subject_ref,measure,protected_at,protection_record)
      values(${tenantId},${legalEntityId},${protection.protectionId},${protection.subjectRef},${protection.measure},
        ${protectedAt}::timestamptz,${protectionRecord}::jsonb)`;
  },
);

export const customerIntakeCounts = (admin: PgClient.PgClient, tenantId: string) => admin`select
  (select count(*)::integer from symmy_integration.import_jobs where tenant_id=${tenantId}) as jobs,
  (select count(*)::integer from symmy_integration.job_effects where tenant_id=${tenantId}) as effects,
  (select count(*)::integer from core.domain_events where tenant_id=${tenantId}
    and event_type='integration.symmy.job-admitted.v1') as events,
  (select count(*)::integer from core.outbox_messages where tenant_id=${tenantId}
    and producer_module_key='integration.symmy') as messages`;
/** The key whose derived occurrence the protected source of the paused intake check carries. */
export const pausedIntakeProtectedKey = 'INTERNAL_C14_PAUSED_INTAKE_PROTECTED';
const verifyPausedCustomerIntake = Effect.fn('SymmyC14CustomerFixture.verifyPausedIntake')(function* verify<
  Failure,
  Requirements,
>(input: {
  readonly admin: PgClient.PgClient;
  readonly deniedSource: SourceProcessingEligibilityRequest['source'];
  readonly legalEntityId: string;
  readonly plans: readonly { readonly request: SourceProcessingEligibilityRequest; readonly subjectId: string }[];
  readonly submit: (
    key: string,
    body: ReturnType<typeof customersBody>,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, Failure, Requirements>;
  readonly tenantId: string;
}) {
  const { admin, deniedSource, legalEntityId, plans, submit, tenantId } = input;
  if (deniedSource === null) {
    return yield* Effect.void;
  }
  const protectedPlan = plans.find(({ request }) => request.source?.recordId === deniedSource.recordId);
  if (protectedPlan === undefined) {
    return yield* unavailable('The admitted blocked source subject is missing');
  }
  yield* seedCustomerIntakeProtection(admin, {
    contentScopeRefs: ['INTERNAL_C14_CUSTOMER_RECORD'],
    legalEntityId,
    subjectId: protectedPlan.subjectId,
    tenantId,
  });
  const before = yield* customerIntakeCounts(admin, tenantId);
  yield* Effect.forEach(
    // A customer the route never saw before is admitted under the standing authorization; only protected material stops.
    [{ caseKey: 'PROTECTED', key: pausedIntakeProtectedKey, status: 403 }],
    Effect.fn('SymmyC14CustomerFixture.assertPausedIntakeDenial')(function* assertPausedIntakeDenial(testCase) {
      const result = yield* submit(
        testCase.key,
        customersBody({
          customerId: deniedSource.recordId,
          firstName: 'Internal',
          kind: 'PERSON',
          lastName: 'Customer',
        }),
      );
      expect(result.status).toBe(testCase.status);
      expect(yield* result.text).not.toContain(deniedSource.recordId);
    }),
    { concurrency: 1, discard: true },
  );
  expect(yield* customerIntakeCounts(admin, tenantId)).toEqual(before);
  return yield* Effect.logInfo(
    'INTERNAL_C14 paused worker kept protected and unresolved customer inputs out of durable storage',
  );
});

const customerFixtureConfiguration = (options: Omit<SymmyC14CustomerFixtureOptions, 'initializeScopes'>) => ({
  allowedOwnerOperations: [
    ...(options.includePriceGroup === true
      ? [{ entrypointKey: assignmentAction, moduleId: commerceModuleId, schemaVersion: '1' }]
      : []),
    ...(options.allowedOwnerOperations ?? []),
  ],
  appIds: [
    'party-registry',
    commerceApp,
    'privacy',
    ...(options.includePriceGroup === true ? ([priceGroupApp] as const) : []),
    symmyAppId,
  ] as const,
  expectedEffects: 3,
  includePriceGroup: options.includePriceGroup === true,
  workloads: [
    ...customerFixtureWorkloads,
    customerWorkerKey,
    ...(options.includePriceGroup === true ? ['pricing.price-group-catalog.source-write', priceGroupReadWorkload] : []),
    ...(options.workloads ?? []),
  ],
});

// Mirror the operator's one-way provisioning from the disposable database to the Commerce receiver only.
const ownerEnvironment = Effect.fn('SymmyC14CustomerFixture.ownerEnvironment')(function* ownerEnvironment(
  admin: PgClient.PgClient,
  appId: string,
  environment: Readonly<Record<string, string>>,
  erp = false,
) {
  if (appId !== commerceApp || erp !== true) {
    return environment;
  }
  const [row] = yield* admin<{
    key: string;
  }>`select trust.scope_mac('commerce.customer-context.erp-membership-decision.v1') as key`;
  if (row === undefined) {
    return yield* unavailable('The isolated Commerce decision key is missing');
  }
  return { ...environment, ONTOS_COMMERCE_ERP_MEMBERSHIP_DECISION_KEY: row.key };
});

export const makeSymmyC14CustomerFixture = <Failure, Requirements>(
  options: SymmyC14CustomerFixtureOptions<Failure, Requirements>,
) =>
  Effect.fn('SymmyC14CustomerFixture.bootstrap')(function* bootstrapCustomerFixture() {
    const configuration = customerFixtureConfiguration(options);
    const { appIds } = configuration;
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
    yield* ensureApprovedTestCatalog(admin, contracts, snapshot);
    const ownerAppIds = appIds.filter((appId) => appId !== symmyAppId);
    const shell = yield* makeApiKeyGatewayNativeFixture({
      additionalRelaySources: ownerAppIds.map((sourceAppId) => ({ sourceAppId })),
      ownedDatabase: isolated,
      productionGate: true,
      relaySource: { sourceAppId: symmyAppId },
      snapshotJson: yield* encodeProductComposition(snapshot),
    });
    const tenantId = yield* uuid;
    const tenantSlug = `internal-c14-${tenantId}`;
    const legalEntityId = yield* uuid;
    yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
          values(${tenantId},'INTERNAL_C14 actual customer fixture',${tenantSlug},'active','en')`;
    yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
          values(${legalEntityId},${tenantId},'INTERNAL_C14 selling legal entity','CZ','INTERNAL_C14_ONLY','active')`;
    const integration = yield* seedPrincipal(admin, tenantId, 'integration', shell.providerUserId);
    const systemId = yield* uuid;
    const governancePrincipalId = yield* uuid;
    yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
          values(${systemId},${tenantId},'system','active','INTERNAL_C14 enrolled customer worker',${customerWorkerKey}),
          (${governancePrincipalId},${tenantId},'human','active','INTERNAL_C14 explicit fixture governance',null)`;
    for (const module of snapshot.composition.modules) {
      yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${module.moduleId},'active')`;
    }
    if (options.includeErpMembership === true) {
      yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},'core.identity','active') on conflict do nothing`;
    }
    yield* options.initializeScopes({ admin, legalEntityId, principalId: governancePrincipalId, runtime, tenantId });
    yield* provisionFixtureStaffSearch({
      principalId: systemId,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
      snapshot,
      tenantId,
    });
    for (const principalId of [integration.principalId, systemId]) {
      for (const workload of configuration.workloads) {
        const bindingId = yield* uuid;
        const incarnation = yield* uuid;
        yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
              values(${bindingId},${incarnation},${tenantId},${principalId},${workload},'active')`;
        yield* admin`insert into core.access_workload_company_bindings(company_binding_id,incarnation,tenant_id,workload_binding_id,legal_entity_id,status)
              values(${yield* uuid},${yield* uuid},${tenantId},${bindingId},${legalEntityId},'active')`;
      }
    }
    const key = yield* shell.issueFixtureProviderKey(integration);
    yield* bindProviderKey(admin, integration, key.providerKeyId);
    yield* key.acknowledgeBinding;
    // Each owner's own module key, provisioned by the platform for its module principal as on every environment.
    const moduleKeys = new Map<string, Redacted.Redacted>([[symmyAppId, (yield* shell.provisionRelaySource()).secret]]);
    for (const appId of ownerAppIds) {
      moduleKeys.set(appId, (yield* shell.provisionModuleSource(appId)).secret);
    }

    const sourceRouteId = yield* uuid;
    const routeId = yield* uuid;
    const customerJobKey = 'INTERNAL_C14_CUSTOMER_JOB';
    // Governance describes the route; the actual Privacy admission Action must admit this first customer.
    const occurrenceId = customerOccurrenceId(customerJobKey, 'customer-0');
    const recordId = options.recordId ?? 'INTERNAL_C14_NAMED_PERSON';
    const observedAt = yield* DateTime.now;
    const customerPlan = symmyC14CustomerPlanData({
      legalEntityId,
      observedAt,
      occurrenceId,
      recordId,
      sourceRouteId,
      tenantId,
    });
    const priceGroupOccurrenceId = yield* uuid;
    const planFor = Effect.fn('SymmyC14CustomerFixture.plan')(function* planFor(priceGroupEffectiveFrom: DateTime.Utc) {
      return yield* Schema.decodeUnknownEffect(SymmyInternalExecutionPlanSchema)({
        items: [
          ...customerPlan.items,
          ...(configuration.includePriceGroup
            ? [
                {
                  effects: [
                    {
                      effectKey: 'price-group-create',
                      intent: {
                        _tag: 'PriceGroupCreate',
                        payload: {
                          businessCode: 'INTERNAL_C14_EXPLICIT_GROUP',
                          classificationPurpose: 'Explicit internal assignment fixture',
                          compatibilityContracts: [
                            { contractId: 'commerce.customer-price-group-assignment.v1', version: 1 },
                          ],
                          description: 'Actual native producer for the explicit Retail assignment',
                          displayName: 'Internal explicit group',
                          effectiveFrom: DateTime.formatIso(priceGroupEffectiveFrom),
                          effectiveTo: null,
                          expectedCatalogRevision: 0,
                          reason: 'INTERNAL_C14 genuine owner producer fixture',
                          sourceCorrelation: {
                            issuer: internalCustomerSource.issuerId,
                            mappingVersion: internalCustomerSource.mappingVersion,
                            namespace: internalCustomerSource.namespace,
                            recordKey: 'INTERNAL_C14_EXPLICIT_GROUP',
                            routeId: sourceRouteId,
                          },
                        },
                      },
                      operation: {
                        entrypointKey: priceGroupCreateAction,
                        moduleId: priceGroupModule,
                        schemaVersion: '1',
                      },
                    },
                  ],
                  itemKey: 'price-group',
                  source: {
                    entityKind: 'PRICE_GROUP',
                    issuerId: internalCustomerSource.issuerId,
                    sourceNamespace: internalCustomerSource.namespace,
                    sourceRecordId: 'INTERNAL_C14_EXPLICIT_GROUP',
                  },
                  sourceOccurrenceId: priceGroupOccurrenceId,
                },
              ]
            : []),
        ],
      });
    });
    const sourceIdentity = {
      issuer: internalCustomerSource.issuerId,
      namespace: internalCustomerSource.namespace,
      recordType: internalCustomerSource.recordType,
      routeRef: sourceRouteId,
    };
    const flatSource = { ...sourceIdentity, occurrenceId, recordId };
    const intakeContexts = [customerIntakeContext(integration.principalId, flatSource, null)];
    const deniedSource =
      options.verifyPausedIntake === true
        ? {
            ...flatSource,
            occurrenceId: customerOccurrenceId(pausedIntakeProtectedKey, 'customer-0'),
            recordId: 'INTERNAL_C14_BLOCKED_INTAKE_SOURCE',
          }
        : null;
    const privacyGovernance = {
      connections: isolated.connections,
      contractEvidenceRef: 'INTERNAL_C14_EXPLICIT_CONTRACT_FIXTURE',
      controllerRef: 'internal:customer-conformance',
      dataCategoryRefs: ['INTERNAL_C14_CUSTOMER_RECORD'],
      governancePrincipalId,
      legalEntityId,
      meaning:
        'Explicit internal fixture authorizes named source Party creation, evidence read, and Retail profile creation separately',
      tenantId,
    };
    const customerPrivacyContexts: Parameters<typeof seedSourceProcessingNativeFixture>[0]['contexts'] = [
      ...intakeContexts,
      {
        authMethod: 'api_key',
        principalId: integration.principalId,
        request: { consumerModuleId: partyModuleId, operation: 'EVIDENCE_READ', source: flatSource, target: null },
      },
      ...(['CREATE', 'EVIDENCE_READ'] as const).map(
        (operation) =>
          ({
            authMethod: 'system',
            principalId: systemId,
            request: { consumerModuleId: partyModuleId, operation, source: flatSource, target: null },
          }) satisfies Parameters<typeof seedSourceProcessingNativeFixture>[0]['contexts'][number],
      ),
      {
        authMethod: 'system',
        principalId: systemId,
        request: {
          consumerModuleId: commerceModuleId,
          operation: 'PROFILE_CREATE',
          partySourceReference: { occurrenceId, recordId, source: sourceIdentity },
          source: flatSource,
          target: null,
        },
        targetAdmission: 'CURRENT_SOURCE_PERSON',
      },
    ];
    const standingPrivacy = yield* seedSourceProcessingNativeFixture({
      ...privacyGovernance,
      contexts: customerPrivacyContexts,
      grants: [
        {
          allowTargetless: false,
          consumerModuleId: partyModuleId,
          operation: 'ONBOARD_COUNTERPARTY_CUSTOMER',
          targetKinds: ['PARTY'],
        },
      ],
    });
    expect(standingPrivacy.plans).toEqual([]);
    expect(standingPrivacy.subjectRefs).toEqual([]);
    // Only the erasure-denial control needs a pre-existing subject. Renewing this same route retains its prior
    // principals, grants and record kinds; no positive customer subject or admission is inserted by the fixture.
    const privacy =
      deniedSource === null
        ? standingPrivacy
        : yield* seedSourceProcessingNativeFixture({
            ...privacyGovernance,
            admitSources: true,
            contexts: [customerIntakeContext(integration.principalId, deniedSource, null)],
          });
    yield* admin`insert into commerce_customer_context.customer_profile_source_routes(tenant_id,legal_entity_id,route_id,route_revision,principal_id,issuer,namespace,record_type,mapping_revision,active)
          values(${tenantId},${legalEntityId},${sourceRouteId},${internalCustomerSource.routeRevision},${systemId},${sourceIdentity.issuer},${sourceIdentity.namespace},${sourceIdentity.recordType},${internalCustomerSource.mappingVersion},true)`;
    const encodedPlan = yield* Schema.encodeEffect(SymmyInternalExecutionPlanSchema)(yield* planFor(observedAt));
    const configuredPlan = yield* Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)({
      ...encodedPlan,
      items: encodedPlan.items.map((item) => ({
        ...item,
        effects: [
          ...item.effects,
          ...configuration.allowedOwnerOperations.map((operation, index) => ({
            effectKey: `permitted-operation-${index}`,
            operation,
          })),
        ],
      })),
      sourceRouteId,
    });
    const lifecyclePolicy = { policyId: 'INTERNAL_C14_CUSTOMER_RETENTION', revision: 'v1' };
    yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,legal_entity_id,principal_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision,lifecycle_policy)
          values(${routeId},${tenantId},${legalEntityId},${integration.principalId},true,array['INTERNAL_C14'],${yield* Schema.encodeEffect(Schema.fromJsonString(SymmyRouteExecutionConfigurationSchema))(configuredPlan)}::jsonb,${internalCustomerSource.mappingVersion},'customersBatch',${internalCustomerSource.routeRevision},${yield* json(lifecyclePolicy)}::jsonb)`;
    yield* recordSymmyRetentionPolicies(admin, [
      {
        ...lifecyclePolicy,
        governanceLegalEntityId: legalEntityId,
        retentionMs: Duration.toMillis(Duration.minutes(1)),
        routeId,
        targetLegalEntityId: legalEntityId,
        tenantId,
      },
    ]);
    const partyUrl = new URL(Redacted.value(yield* Config.Redacted('PARTY_REGISTRY_DATABASE_URL')));
    partyUrl.pathname = `/${isolated.connections.runtime.database}`;
    partyUrl.hostname = isolated.connections.runtime.host;
    partyUrl.port = String(isolated.connections.runtime.port);
    const partyWorkerUrl = new URL(Redacted.value(yield* Config.Redacted('PARTY_REGISTRY_WORKER_DATABASE_URL')));
    partyWorkerUrl.pathname = `/${isolated.connections.runtime.database}`;
    partyWorkerUrl.hostname = isolated.connections.runtime.host;
    partyWorkerUrl.port = String(isolated.connections.runtime.port);
    const environment = {
      APP_ENV_PATH: '/dev/null',
      DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
      DATABASE_URL: isolated.connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
      ONTOS_C14_TRACE_PROBLEMS: 'true',
      ONTOS_GATEWAY_ISSUER: shell.issuer,
      ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
      ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: yield* json([
        { ...sourceIdentity, authMethod: 'system', principalId: systemId, tenantId },
        { ...sourceIdentity, authMethod: 'api_key', principalId: integration.principalId, tenantId },
      ]),
      ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
      PARTY_REGISTRY_DATABASE_URL: partyUrl.href,
      PARTY_REGISTRY_WORKER_DATABASE_URL: partyWorkerUrl.href,
    };
    const prefixes = {
      [commerceApp]: '/commerce-customer-context-api',
      'party-registry': '/party-registry-api',
      [priceGroupApp]: '/price-group-catalog-api',
      privacy: '/privacy-api',
      'symmy-integration': '/symmy-integration-api',
    } as const;
    const ownerDiagnostics = new Map<string, Effect.Effect<string>>();
    const ownerRuntimes = new Map<
      string,
      {
        artifacts: Effect.Success<ReturnType<typeof buildProductOwner>>;
        contract: (typeof contracts)[number];
        moduleKey: Redacted.Redacted;
        port: number;
        receiver: Effect.Success<ReturnType<typeof startProductOwner>>;
      }
    >();
    for (const appId of appIds) {
      const contract = contracts.find(({ deployment }) => deployment.appId === appId);
      const port = ports.get(appId);
      const moduleKey = moduleKeys.get(appId);
      assert.isOk(contract);
      assert.isTrue(port !== undefined);
      if (port === undefined) {
        return yield* unavailable('The bounded receiver port is missing');
      }
      if (moduleKey === undefined) {
        return yield* unavailable('The actual independent module credential is missing');
      }
      const artifacts = yield* buildProductOwner(contract);
      const receiver = yield* startProductOwner({
        artifacts,
        contract,
        environment: yield* ownerEnvironment(admin, appId, environment, options.includeErpMembership),
        moduleKey,
        port,
        prefix: prefixes[appId],
      });
      ownerDiagnostics.set(appId, receiver.diagnostic);
      ownerRuntimes.set(appId, { artifacts, contract, moduleKey, port, receiver });
    }
    const symmy = contracts.find(({ deployment }) => deployment.appId === symmyAppId);
    const moduleKey = moduleKeys.get(symmyAppId);
    assert.isOk(symmy);
    if (moduleKey === undefined) {
      return yield* unavailable('The actual independent module credential is missing');
    }
    const workerArtifact = yield* buildProductWorker(symmy);
    const priceGroupEffectiveFrom = DateTime.add(yield* DateTime.now, { seconds: 45 });
    const customerBody = customersBody({
      customerId: recordId,
      firstName: 'Internal',
      kind: 'PERSON',
      lastName: 'Customer',
    });
    const client = yield* HttpClient.HttpClient;
    const headers = { 'idempotency-key': customerJobKey, 'x-api-key': Redacted.value(key.secret) };
    const submitResponse = (idempotencyKey: string, body: ReturnType<typeof customersBody> = customerBody) =>
      Effect.gen(function* submitCustomer() {
        return yield* client.post(`${shell.baseUrl}/api/symmy/v1/customers/batch`, {
          body: yield* HttpBody.json(body),
          headers: { ...headers, 'idempotency-key': idempotencyKey },
        });
      });
    const submitFor = (idempotencyKey: string, body: ReturnType<typeof customersBody> = customerBody) =>
      Effect.gen(function* submitCustomer() {
        const response = yield* submitResponse(idempotencyKey, body);
        if (response.status !== 202) {
          const problem = fixtureDiagnosticTail(yield* response.text);
          const owners = yield* collectFixtureDiagnostics(ownerDiagnostics).pipe(
            Effect.flatMap(encodeFixtureOwnerDiagnostics),
          );
          const gateway = yield* describeFixtureDiagnostics(shell.gatewayDiagnostics());
          return yield* unavailable(
            `Actual customer admission returned ${response.status}: ${problem}; owners: ${owners}; gateway: ${gateway}`,
          );
        }
        return yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
      });
    const submit = submitFor(customerJobKey);
    const accepted = yield* submit;
    expect(yield* submit).toEqual(accepted);
    yield* verifyPausedCustomerIntake({
      admin,
      deniedSource,
      legalEntityId,
      plans: privacy.plans,
      submit: submitResponse,
      tenantId,
    });
    const worker = yield* startProductWorker(
      workerArtifact,
      { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_CUSTOMER_NATIVE_WORKER' },
      moduleKey,
    );
    const ledger =
      admin`select effect_id,effect_key,owner_invocation_id,owner_receipt,state from symmy_integration.job_effects where job_id=${accepted.jobId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(effectSchema))),
      );
    const dependencyDiagnostics = Effect.all(
      [
        worker.diagnostic.pipe(Effect.flatMap(Effect.logError)),
        shell.gatewayDiagnostics().pipe(Effect.flatMap(Effect.logError)),
        ...[...ownerDiagnostics].map(([appId, diagnostic]) =>
          diagnostic.pipe(Effect.flatMap((message) => Effect.logError({ appId, message }))),
        ),
        admin`select effect_key,state,outcome->>'status' as outcome_status from symmy_integration.job_effects where job_id=${accepted.jobId}`.pipe(
          Effect.flatMap(Effect.logError),
        ),
        admin`select
                (select count(*)::integer from party.parties where tenant_id=${tenantId}) as parties,
                (select count(*)::integer from commerce_customer_context.customer_profiles where tenant_id=${tenantId}) as profiles`.pipe(
          Effect.flatMap(Effect.logError),
        ),
        admin`select action_key,status,count(*)::integer as count from core.action_invocations
                where tenant_id=${tenantId} and action_key in ('party.registry.create-party','party.registry.counterparty-customer-onboard','commerce.customer-context.ensure-retail-customer-profile')
                group by action_key,status`.pipe(Effect.flatMap(Effect.logError)),
      ],
      { concurrency: 1 },
    );
    const completed = yield* observeCustomerFixtureUntil(
      ledger.pipe(
        Effect.flatMap((rows) =>
          rows.some(({ state }) => state === 'indeterminate')
            ? Effect.fail(unavailable('An actual customer owner response was uncertain during the positive proof'))
            : Effect.succeed(rows),
        ),
      ),
      (rows) => rows.length === configuration.expectedEffects && rows.every(({ state }) => state === 'settled'),
    ).pipe(Effect.tapError(() => dependencyDiagnostics));
    expect(completed.map(({ effect_key }) => effect_key)).toContain('party-create');
    const partyEffect = completed.find(({ effect_key }) => effect_key === 'party-create');
    const onboardEffect = completed.find(({ effect_key }) => effect_key === 'counterparty-onboard');
    const profileEffect = completed.find(({ effect_key }) => effect_key === 'retail-profile');
    assert.isOk(partyEffect);
    assert.isOk(onboardEffect);
    assert.isOk(profileEffect);
    const partyReceipt = yield* Schema.decodeUnknownEffect(partyReceiptSchema)(partyEffect.owner_receipt);
    const profileReceipt = yield* Schema.decodeUnknownEffect(profileReceiptSchema)(profileEffect.owner_receipt);
    expect(profileReceipt.partyRef).toEqual(partyReceipt.partyRef);
    expect(profileReceipt.profileRef.tenantId).toBe(tenantId);
    const partyInvocationId = Option.getOrUndefined(partyEffect.owner_invocation_id);
    const onboardInvocationId = Option.getOrUndefined(onboardEffect.owner_invocation_id);
    const profileInvocationId = Option.getOrUndefined(profileEffect.owner_invocation_id);
    if (partyInvocationId === undefined || onboardInvocationId === undefined || profileInvocationId === undefined) {
      return yield* unavailable('Settled customer effects must retain their actual Core native invocation identities');
    }
    const [nativeExecutions] = yield* admin<{
      count: number;
    }>`select count(*)::integer as count from core.action_invocations
          where tenant_id=${tenantId} and principal_id=${systemId} and legal_entity_id=${legalEntityId} and status='succeeded'
          and ((action_invocation_id=${partyInvocationId} and action_key='party.registry.create-party')
            or (action_invocation_id=${onboardInvocationId} and action_key='party.registry.counterparty-customer-onboard')
            or (action_invocation_id=${profileInvocationId} and action_key='commerce.customer-context.ensure-retail-customer-profile'))`;
    expect(nativeExecutions?.count).toBe(3);
    const [counts] = yield* admin<{ linked: number; parties: number; profiles: number }>`select
          (select count(*)::integer from party.parties where tenant_id=${tenantId}) as parties,
          (select count(*)::integer from commerce_customer_context.customer_profiles where tenant_id=${tenantId}) as profiles,
          (select count(*)::integer from commerce_customer_context.retail_customer_profiles p join party.parties a on a.party_id::text=p.party_resource_id and a.tenant_id=p.tenant_id where p.tenant_id=${tenantId} and a.current_type='PERSON' and a.first_name='Internal' and a.last_name='Customer') as linked`;
    expect(counts).toEqual({ linked: 1, parties: 1, profiles: 1 });
    expect(yield* submit).toEqual(accepted);
    const [writes] = yield* admin<{ onboard: number; party: number; profile: number }>`select
          count(*) filter(where action_key='party.registry.create-party' and status='succeeded')::integer as party,
          count(*) filter(where action_key='party.registry.counterparty-customer-onboard' and status='succeeded')::integer as onboard,
          count(*) filter(where action_key='commerce.customer-context.ensure-retail-customer-profile' and status='succeeded')::integer as profile
          from core.action_invocations where tenant_id=${tenantId}`;
    expect(writes).toEqual({ onboard: 1, party: 1, profile: 1 });
    yield* Effect.logInfo(
      'INTERNAL_C14 actual named Party and dependent Retail profile settled with exact native Core identities',
    );
    const nativeProfileRows =
      yield* admin`select a.action_invocation_id as "actionInvocationId",a.action_key as "actionKey",
          a.auth_context_ref as "authContextRef",a.idempotency_key as "idempotencyKey",a.principal_id as "principalId",a.request_hash as "requestHash"
          from core.action_invocations a join symmy_integration.job_effects e on e.tenant_id=a.tenant_id
          and e.owner_invocation_id=a.action_invocation_id and e.owner_executor_principal_id=a.principal_id
          and e.owner_auth_context_ref=a.auth_context_ref and e.owner_request_hash=a.request_hash and e.effect_id::text=a.idempotency_key
          where a.tenant_id=${tenantId} and e.effect_id=${profileEffect.effect_id} and a.legal_entity_id=${legalEntityId} and a.status='succeeded'`;
    expect(nativeProfileRows).toHaveLength(1);
    const nativeProfile = yield* Schema.decodeUnknownEffect(CustomerNativeProfileInvocationSchema)(
      nativeProfileRows.at(0),
    );
    const runPrefix = `job:${customerWorkerKey}:run:`;
    if (!nativeProfile.authContextRef.startsWith(runPrefix)) {
      return yield* unavailable('The native Profile invocation must identify its actual original worker delivery');
    }
    const deliveryId = yield* Schema.decodeUnknownEffect(Schema.String.check(Schema.isUUID()))(
      nativeProfile.authContextRef.slice(runPrefix.length),
    );
    yield* observeCustomerFixtureUntil(
      admin<{ status: string }>`select status from core.outbox_deliveries where outbox_delivery_id=${deliveryId}`,
      (rows) => rows.some(({ status }) => status === 'done'),
    );
    yield* worker.child.kill();
    yield* worker.child.exitCode;
    const [profileRecoveryRequirement] = yield* Schema.decodeUnknownEffect(
      Schema.Tuple([Schema.Struct({ key: Schema.String })]),
    )(
      (symmy.manifest.requirements?.operations ?? []).filter(
        (requirement) =>
          requirement.entrypointKey === customerWorkerKey &&
          requirement.provider.moduleId === commerceModuleId &&
          requirement.provider.entrypointKey === 'commerce.customer-context.api.customer-profile-source' &&
          requirement.provider.schemaVersion === '1',
      ),
    );
    yield* Effect.logInfo('INTERNAL_C14 issuing genuine profile prerequisite receipt');
    const proofTransport = yield* issueCustomerProfileFixtureRecovery({
      compositionRevision: snapshot.composition.revision,
      deliveryId,
      expectedReadPrincipalId: systemId,
      legalEntityId,
      moduleApiKey: moduleKey,
      nativeAction: nativeProfile,
      operationRequirementKey: profileRecoveryRequirement.key,
      request: {
        effectId: profileEffect.effect_id,
        issuer: sourceIdentity.issuer,
        mappingRevision: internalCustomerSource.mappingVersion,
        mode: 'MINIMAL_RECEIPT',
        namespace: sourceIdentity.namespace,
        recordType: sourceIdentity.recordType,
        route: { id: sourceRouteId, revision: internalCustomerSource.routeRevision },
      },
      shellGatewayBaseUrl: environment.ONTOS_SHELL_GATEWAY_BASE_URL,
      tenantId,
    });
    yield* Effect.logInfo('INTERNAL_C14 genuine profile prerequisite receipt issued');
    return {
      admin,
      completed,
      contracts,
      customerPrivacyContexts,
      environment,
      flatSource,
      governancePrincipalId,
      integration,
      isolated,
      legalEntityId,
      moduleKey,
      moduleKeys,
      occurrenceId,
      ownerDiagnostics,
      ownerRuntimes,
      partyReceipt,
      priceGroupEffectiveFrom,
      privacy,
      profileReceipt,
      proofTransport,
      providerKey: key,
      recordId,
      routeId,
      shell,
      snapshot,
      sourceIdentity,
      sourceRouteId,
      submitFor,
      submitResponse,
      symmy,
      systemId,
      tenantId,
      workerArtifact,
    };
  })();
