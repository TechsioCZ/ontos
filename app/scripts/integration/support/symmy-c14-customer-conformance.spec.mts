import {
  CustomerProfileSourceItemSchema,
  CustomerProfileSourceResponseSchema,
} from '@app/commerce-customer-context/api/customer-profile-source';
import {
  EnsureRetailCustomerProfileActionAuthenticationProblemSchema,
  EnsureRetailCustomerProfileActionForbiddenProblemSchema,
} from '@app/commerce-customer-context/api/ensure-retail-customer-profile-action';
import { executeEnsureRetailCustomerProfileWithAuthorization } from '@app/commerce-customer-context/api/ensure-retail-customer-profile-action/client';
import { RetailCustomerProfileRefSchema } from '@app/commerce-customer-context/resources/retail-customer-profile';
import { enrollCustomerProfileSourceReaderNativeFixture } from '@app/commerce-customer-context/testing/customer-profile-source-reader';
import { ensureApprovedTestCatalog } from './approved-test-catalog.mts';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { CreatePartiesBulkResultSchema } from '@app/party-registry/actions/create-parties-bulk';
import { SourceProfileExportResponseSchema } from '@app/party-registry/apis/source-profile-export';
import { PartyRefSchema } from '@app/party-registry/resources/party';
import { executeCustomerProfileSourceWithAuthorization } from '@app/commerce-customer-context/api/customer-profile-source/client';
import { seedSourceProcessingNativeFixture } from '@app/privacy/testing/source-processing-native';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { SymmyEffectIdSchema } from '@app/shared-contracts/symmy';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';
import { SymmyRouteExecutionConfigurationSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { assert, expect } from 'effect-rstest';
import { Clock, Config, Duration, Effect, FileSystem, Layer, Option, Redacted, Ref, Schema } from 'effect';
import { FetchHttpClient, HttpBody, HttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { ingressProblems, SymmyFixtureJobStatusSchema } from '../../../apps/shell-super-app/api/symmy/contract.ts';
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
import { internalCustomerSource } from './symmy-c14-customer-plan.mts';
import {
  issueCustomerProfileFixtureRecovery,
  readCustomerProfileCall,
  recordPreviousReleaseEnsure,
} from './symmy-c14-customer-recovery.mts';
import { measurePartyReceiptCorrelation, verifySourceLedgerPlans } from './symmy-c14-privacy-ledger-plans.mts';
import {
  customerItemSource,
  customerOccurrenceId,
  customersBody,
  reportedPerson,
  reportedOrganization,
} from './symmy-c14-customer-public.mts';
import {
  customerIntakeContext,
  customerRouteConfiguration,
  organizationOperations,
  customerWorkerKey,
} from './symmy-c14-customer-rules.mts';
import {
  activeWorkloads,
  bindFixtureRoutes,
  bindFixtureWorkloads,
  symmyRouteIdentityWorkloads,
  validateFixtureRoute,
} from './symmy-c14-route-identities.mts';
import {
  SymmyC14ProductFixtureUnavailable,
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  logOwnerDiagnostics,
  nativePorts,
  productComposition,
  startProductOwner,
  startProductWorker,
} from './symmy-c14-product-runtime.mts';
import { recordSymmyRetentionPolicies } from './symmy-route-data-fixture.mts';
import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../database/identity-enrollment.ts';

const services = NodeChildProcessSpawner.layer.pipe(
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
const ledgerEffectSchema = Schema.Struct({ ...effectSchema.fields, version: Schema.Int });
const partyReceiptSchema = Schema.Struct({ _tag: Schema.Literal('PartyCreated'), partyRef: PartyRefSchema });
const profileReceiptSchema = Schema.Struct({
  _tag: Schema.Literal('RetailProfileEnsured'),
  partyRef: PartyRefSchema,
  profileRef: RetailCustomerProfileRefSchema,
});
const sourceRecordIdSchema = Schema.String.pipe(Schema.brand('SourceRecordId'));
const customerReadbackSchema = Schema.Struct({
  count: Schema.Int,
  customers: Schema.Array(
    Schema.Struct({
      id: Schema.String.check(Schema.isPattern(/^~c14r1\.[a-zA-Z0-9_-]{43}$/u)),
      party: Schema.optionalKey(SourceProfileExportResponseSchema.members[1]),
      partyRef: PartyRefSchema,
      profile: CustomerProfileSourceItemSchema.fields.profile,
      sourceRecordId: sourceRecordIdSchema,
    }),
  ),
  limit: Schema.Int,
  offset: Schema.Int,
});
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const customerItemKey = 'customer-0';
const privacyApiPrefix = '/privacy-api';
const partyCreateEffectKey = 'party-create';
const symmyAppId = 'symmy-integration';
const commerceModuleId = 'commerce.customer-context';
const partyModuleId = 'party.registry';
const customerController = 'internal:customer-conformance';
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });

const observeUntil = <Value, Failure, Requirements>(
  observe: Effect.Effect<Value, Failure, Requirements>,
  ready: (value: Value) => boolean,
  attempts = 600,
) =>
  Effect.gen(function* observeCustomerJob() {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const value = yield* observe;
      if (ready(value)) {
        return value;
      }
      yield* Effect.sleep(Duration.millis(50));
    }
    return yield* unavailable('The actual customer owner dependency graph did not settle');
  });

/** Bounded identity facts from this disposable native database; no source values, credentials or payloads are logged. */
const logCustomerJobIdentity = (admin: PgClient.PgClient, jobId: string) =>
  admin`select
  e.effect_key,e.state,e.version,e.owner_receipt->>'_tag' as receipt_kind,a.status as native_status,
  e.owner_request_hash=a.request_hash as request_hash_matches,
  e.owner_auth_context_ref=a.auth_context_ref as auth_context_matches,
  e.owner_executor_principal_id=a.principal_id as principal_matches,
  a.legal_entity_id is not distinct from j.legal_entity_id as legal_entity_matches,
  (select x.target_resource_type from core.audit_events x where x.action_invocation_id=a.action_invocation_id
    and x.event_type='action.succeeded' limit 1) as native_target_kind
  from symmy_integration.job_effects e join symmy_integration.import_jobs j on j.job_id=e.job_id
  left join core.action_invocations a on a.tenant_id=e.tenant_id
    and a.idempotency_key=coalesce(e.owner_call->>'idempotencyKey',e.effect_id::text) where e.job_id=${jobId}`.pipe(
    Effect.flatMap(Effect.logError),
  );

interface OwnerRuntime {
  readonly artifacts: Effect.Success<ReturnType<typeof buildProductOwner>>;
  readonly contract: Effect.Success<ReturnType<typeof productComposition>>['contracts'][number];
  readonly moduleKey: Redacted.Redacted;
  readonly port: number;
  readonly receiver: Effect.Success<ReturnType<typeof startProductOwner>>;
}
type OwnerPrefix = Parameters<typeof startProductOwner>[0]['prefix'];
interface StartOwnerInput {
  readonly appId: string;
  readonly contracts: Effect.Success<ReturnType<typeof productComposition>>['contracts'];
  readonly environment: Readonly<Record<string, string>>;
  readonly moduleKeys: ReadonlyMap<string, Redacted.Redacted>;
  readonly ownerDiagnostics: Map<string, Effect.Effect<string>>;
  /** Transport faults one receiver injects, by application. */
  readonly ownerFaults: Readonly<Partial<Record<string, Readonly<Record<string, string>>>>>;
  readonly ownerRuntimes: Map<string, OwnerRuntime>;
  readonly ports: ReadonlyMap<string, number>;
  readonly prefixes: Readonly<Record<string, OwnerPrefix>>;
}

/** Builds and starts one actual owner receiver with its own independent module credential. */
const startOwner = Effect.fn('SymmyC14Customer.startOwner')(function* startOwner(input: StartOwnerInput) {
  const { appId, contracts, environment, moduleKeys, ownerDiagnostics, ownerFaults, ownerRuntimes, ports, prefixes } =
    input;
  const contract = contracts.find(({ deployment }) => deployment.appId === appId);
  const port = ports.get(appId);
  const moduleKey = moduleKeys.get(appId);
  const prefix = prefixes[appId];
  if (contract === undefined || port === undefined || prefix === undefined) {
    return yield* unavailable('The bounded receiver contract, port or prefix is missing');
  }
  if (moduleKey === undefined) {
    return yield* unavailable('The actual independent module credential is missing');
  }
  const artifacts = yield* buildProductOwner(contract);
  const receiver = yield* startProductOwner({
    artifacts,
    contract,
    environment: { ...environment, ...ownerFaults[appId] },
    moduleKey,
    port,
    prefix,
  });
  ownerDiagnostics.set(appId, receiver.diagnostic);
  ownerRuntimes.set(appId, { artifacts, contract, moduleKey, port, receiver });
  return yield* Effect.void;
});

/**
 * The recovered create-party settled to the Party Core saved with its call's one commit, and Party decided once:
 * the worker sent the same call under the same key again, was answered the saved reply and ran nothing again.
 */
const expectSavedPartyReply = Effect.fn('SymmyC14Customer.expectSavedPartyReply')(function* expectSavedPartyReply(
  admin: PgClient.PgClient,
  input: {
    readonly partyInvocationId: string;
    readonly partyRef: typeof PartyRefSchema.Type;
    readonly tenantId: string;
  },
) {
  const { partyInvocationId, tenantId } = input;
  const [savedReply] = yield* admin<{ reply: unknown }>`select committed_reply_json as reply
    from core.action_invocations where tenant_id=${tenantId} and action_invocation_id=${partyInvocationId}
    and action_key='party.registry.create-parties-bulk' and status='succeeded'`;
  const { encoded } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ encoded: CreatePartiesBulkResultSchema, kind: Schema.Literal('result') }),
  )(savedReply?.reply);
  const [answer] = encoded.items;
  expect(encoded.items).toHaveLength(1);
  if (answer?.outcome !== 'COMPLETED' || answer.result.outcome !== 'CREATED') {
    return yield* unavailable('The lost create-party must have committed a new Party');
  }
  expect(input.partyRef).toEqual(answer.result.partyRef);
  const decisions = yield* admin<{
    matchDecisionId: string;
    partyId: string | null;
  }>`select match_decision_id::text as "matchDecisionId",
    party_id::text as "partyId" from party.party_match_decisions where tenant_id=${tenantId}`;
  expect(decisions).toEqual([
    {
      matchDecisionId: answer.result.decisionRef.resourceId,
      partyId: answer.result.partyRef.resourceId,
    },
  ]);
  return yield* Effect.void;
});

interface ReadbackInput {
  readonly admin: PgClient.PgClient;
  readonly client: HttpClient.HttpClient;
  readonly headers: Readonly<Record<string, string>>;
  readonly ownerDiagnostics: ReadonlyMap<string, Effect.Effect<string>>;
  readonly partyRef: typeof PartyRefSchema.Type;
  readonly profileResourceId: string;
  readonly readRoute: typeof SymmyRouteExecutionConfigurationSchema.Type;
  readonly readRouteId: string;
  readonly recordId: string;
  readonly shell: Effect.Success<ReturnType<typeof makeApiKeyGatewayNativeFixture>>;
  readonly tenantId: string;
}

/** The customers GET exports the current owners under the reader authority, and refuses every wrong enrollment. */
const readCustomers = Effect.fn('SymmyC14Customer.readCustomers')(function* readCustomers(
  input: ReadbackInput,
  controls: boolean,
) {
  const { admin, client, headers, ownerDiagnostics, partyRef, profileResourceId, readRoute, readRouteId } = input;
  const { recordId, shell, tenantId } = input;
  const readbackUrl = `${shell.baseUrl}/api/symmy/v1/admin/customers`;
  const customerReadbackResponse = yield* client
    .get(readbackUrl, { headers })
    .pipe(
      Effect.tap((response) =>
        response.status === 200
          ? Effect.void
          : Effect.all([
              shell.gatewayDiagnostics().pipe(Effect.flatMap(Effect.logError)),
              shell.issuerDiagnostics().pipe(Effect.flatMap(Effect.logError)),
              ...[...ownerDiagnostics].map(([appId, diagnostic]) =>
                diagnostic.pipe(Effect.flatMap((message) => Effect.logError({ appId, message }))),
              ),
            ]),
      ),
    );
  expect(customerReadbackResponse.status).toBe(200);
  const readback = yield* customerReadbackResponse.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(customerReadbackSchema)),
  );
  expect(readback).toMatchObject({ count: 1, limit: 50, offset: 0 });
  expect(readback.customers).toHaveLength(1);
  const exportedCustomer = readback.customers.at(0);
  assert.isOk(exportedCustomer);
  expect(exportedCustomer.sourceRecordId).toBe(recordId);
  expect(exportedCustomer.id).not.toBe(recordId);
  expect(exportedCustomer.partyRef).toEqual(partyRef);
  expect(exportedCustomer.profile.profileRef.resourceId).toBe(profileResourceId);
  assert.isOk(exportedCustomer.party);
  expect(exportedCustomer.party.firstName).toBe('Internal');
  expect(exportedCustomer.party.lastName).toBe('Customer');
  if (controls) {
    const readPage = (query: string) =>
      client.get(`${readbackUrl}${query}`, { headers }).pipe(
        Effect.flatMap((response) => response.json),
        Effect.flatMap(Schema.decodeUnknownEffect(customerReadbackSchema)),
      );
    // The owner pages by offset and counts its customers: past the last one the page is empty, the count is not.
    expect(yield* readPage('?limit=1&offset=0')).toMatchObject({ count: 1, limit: 1, offset: 0 });
    expect(yield* readPage('?offset=1')).toMatchObject({ count: 1, customers: [], offset: 1 });
    // An unselected part is not read: no Party export, so no `party`.
    const withoutParty = yield* readPage('?fields=partyRef');
    expect(withoutParty.customers.map(({ sourceRecordId }) => sourceRecordId)).toEqual([recordId]);
    expect(withoutParty.customers[0]).not.toHaveProperty('party');
    for (const rejectedQuery of [
      `?afterRecordId=${recordId}`,
      `?code=${recordId}`,
      '?contractVersion=INTERNAL_C14',
      '?fields=bogus',
    ]) {
      expect((yield* client.get(`${readbackUrl}${rejectedQuery}`, { headers })).status, rejectedQuery).toBe(400);
    }
    yield* Effect.logInfo(
      'INTERNAL_C14 customer GET exported current protected owners under explicit reader authority',
    );
    const wrongReadRoutes = yield* Effect.forEach(
      [
        { ...readRoute, sourceRouteId: yield* uuid },
        {
          ...readRoute,
          items: readRoute.items.map((item) => ({
            ...item,
            source: { ...item.source, issuerId: 'INTERNAL_C14_UNENROLLED_ISSUER' },
          })),
        },
        {
          ...readRoute,
          items: readRoute.items.map((item) => ({
            ...item,
            source: { ...item.source, sourceNamespace: 'INTERNAL_C14_UNENROLLED_NAMESPACE' },
          })),
        },
      ],
      (wrongRoute) => Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)(wrongRoute),
    );
    yield* Effect.forEach(
      wrongReadRoutes,
      (wrongRoute) =>
        Effect.gen(function* rejectWrongCustomerProjectionAuthority() {
          yield* admin`update symmy_integration.job_routes set fixture_plan=${yield* Schema.encodeEffect(Schema.fromJsonString(SymmyRouteExecutionConfigurationSchema))(wrongRoute)}::jsonb
          where tenant_id=${tenantId} and route_id=${readRouteId}`;
          const rejected = yield* client.get(readbackUrl, { headers });
          expect(rejected.status).toBe(403);
          const rejectedBody = yield* rejected.text;
          expect(rejectedBody.includes('Internal')).toBe(false);
          expect(rejectedBody.includes('"Customer"')).toBe(false);
        }),
      { discard: true },
    );
    yield* admin`update symmy_integration.job_routes set fixture_plan=${yield* Schema.encodeEffect(Schema.fromJsonString(SymmyRouteExecutionConfigurationSchema))(readRoute)}::jsonb
    where tenant_id=${tenantId} and route_id=${readRouteId}`;
    // The restored enrollment must export the same customer, not merely accept the configuration write.
    const restored = yield* client.get(readbackUrl, { headers });
    expect(restored.status).toBe(200);
    expect(yield* restored.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(customerReadbackSchema)))).toEqual(
      readback,
    );
  }
  return { party: exportedCustomer.party, sourceRecordId: exportedCustomer.sourceRecordId };
});

interface SearchInput {
  readonly client: HttpClient.HttpClient;
  readonly headers: Readonly<Record<string, string>>;
  readonly recordId: string;
  readonly secondRecordId: string;
  readonly shell: Effect.Success<ReturnType<typeof makeApiKeyGatewayNativeFixture>>;
}
type CustomerReadback = typeof customerReadbackSchema.Type;

const readCustomerPage = Effect.fn('SymmyC14Customer.readCustomerPage')(function* readCustomerPage(
  input: Pick<SearchInput, 'client' | 'headers' | 'shell'>,
  query: string,
) {
  const response = yield* input.client.get(`${input.shell.baseUrl}/api/symmy/v1/admin/customers${query}`, {
    headers: input.headers,
  });
  if (response.status !== 200) {
    const problem = yield* response.text;
    yield* input.shell.gatewayDiagnostics().pipe(Effect.flatMap(Effect.logError));
    return yield* Effect.fail(unavailable(`The customers read answered ${response.status} for ${query}: ${problem}`));
  }
  const body: CustomerReadback = yield* response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(customerReadbackSchema)),
  );
  return body;
});

interface PublicCustomersInput {
  readonly admin: PgClient.PgClient;
  readonly client: HttpClient.HttpClient;
  readonly headers: Readonly<Record<string, string>>;
  readonly legalEntityId: string;
  readonly owners: ReadonlyMap<string, OwnerRuntime>;
  readonly principalId: string;
  readonly shell: Effect.Success<ReturnType<typeof makeApiKeyGatewayNativeFixture>>;
  readonly systemId: string;
  readonly tenantId: string;
}

const postCustomers = (
  input: Pick<PublicCustomersInput, 'client' | 'shell' | 'headers'>,
  idempotencyKey: string,
  body: ReturnType<typeof customersBody>,
) =>
  HttpBody.json(body).pipe(
    Effect.flatMap((encoded) =>
      input.client.post(`${input.shell.baseUrl}/api/symmy/v1/customers/batch`, {
        body: encoded,
        headers: { ...input.headers, 'idempotency-key': idempotencyKey },
      }),
    ),
  );

/** Counts of durable jobs, messages, admissions, parties and profiles in this isolated Tenant. */
const customerImportRows = ({ admin, tenantId }: PublicCustomersInput) =>
  admin<{
    admissions: number;
    jobs: number;
    messages: number;
    parties: number;
    profiles: number;
  }>`select
    (select count(*)::integer from symmy_integration.import_jobs where tenant_id=${tenantId}) as jobs,
    (select count(*)::integer from core.outbox_messages where tenant_id=${tenantId}) as messages,
    (select count(*)::integer from privacy.source_processing_admissions where tenant_id=${tenantId}) as admissions,
    (select count(*)::integer from party.parties where tenant_id=${tenantId}) as parties,
    (select count(*)::integer from commerce_customer_context.customer_profiles where tenant_id=${tenantId}) as profiles`;

// Match the action warning as one object, not the store's separate missing-operations warning.
// Only counts leave the full transcript; the redacted diagnostic tail can evict earlier events.
const admissionRefusals = (text: string) => {
  const events = text.matchAll(
    /\{\s*boundary:\s*'symmy-job-admission',\s*code:\s*'route_denied',\s*refusal:\s*'(?<reason>[a-z_]+)'\s*\}/gu,
  );
  let total = 0;
  let missingOperation = 0;
  for (const event of events) {
    total += 1;
    if (event.groups?.['reason'] === 'route_operation_not_enrolled') {
      missingOperation += 1;
    }
  }
  return { missingOperation, total };
};

// Count only the finite markers emitted by the actual owner transports. Never print their transcript.
const commerceApp = 'commerce-customer-context';
const customerCalls = (owners: ReadonlyMap<string, OwnerRuntime>) => {
  const count = (owner: string, type: string) =>
    (owners.get(owner)?.receiver.transcript ?? Effect.succeed('')).pipe(
      Effect.map((text) => text.split('\n').filter((line) => line === JSON.stringify({ type })).length),
    );
  return Effect.all({
    absent: count(commerceApp, 'ABSENT'),
    admission: count(symmyAppId, 'customer-admission'),
    checks: count('privacy', 'customer-eligibility'),
    denied: count(commerceApp, 'CustomerProfileSourceForbiddenProblem'),
    refusals: (owners.get(symmyAppId)?.receiver.transcript ?? Effect.succeed('')).pipe(Effect.map(admissionRefusals)),
    subjects: count('privacy', 'subject-admission'),
  });
};

const verifyMissingProfileReader = Effect.fn('SymmyC14Customer.verifyMissingProfileReader')(function* missingReader(
  input: PublicCustomersInput,
  sourceRouteId: string,
) {
  // GET runs as the native source-read receiver, not the connector. A writer may also read, so start with
  // the previous writer still on the route and no explicit reader. Change only the writer for the control.
  const { admin, legalEntityId, systemId, tenantId } = input;
  const before = yield* customerImportRows(input);
  const page = input.client.get(`${input.shell.baseUrl}/api/symmy/v1/admin/customers?limit=1`, {
    headers: input.headers,
  });
  expect((yield* page).status).toBe(403);
  yield* admin`update commerce_customer_context.customer_profile_source_routes set principal_id=${systemId}
    where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${sourceRouteId}`;
  expect((yield* page).status).toBe(200);
  expect(yield* customerImportRows(input)).toEqual(before);
});

const verifyReadOnlyKey = Effect.fn('SymmyC14Customer.verifyReadOnlyKey')(function* verifyReadOnlyKey(
  input: PublicCustomersInput & { readonly receivers: readonly string[]; readonly workloads: readonly string[] },
) {
  const { admin, client, headers, principalId, shell, tenantId } = input;
  const read = client.get(`${shell.baseUrl}/api/symmy/v1/admin/customers?limit=1`, { headers });
  const before = yield* read;
  expect(before.status).toBe(200);
  const exported = yield* before.json;
  const revoke = (workloads: readonly string[], holder = principalId) =>
    admin<{
      binding_id: string;
      incarnation: string;
    }>`update core.access_workload_bindings set status='revoked',revoked_at=clock_timestamp()
      where tenant_id=${tenantId} and principal_id=${holder} and status='active' and ${admin.in('workload_key', workloads)}
      returning binding_id,incarnation`;
  const readOnly = new Set(input.workloads);
  expect([...readOnly]).toEqual(['integration.symmy-poll']);
  expect(input.receivers.toSorted()).toEqual(
    [
      'commerce.customer-context.source-read',
      'commerce.customer-context.source-profile-proof',
      'commerce.customer-context.organization-ico-facts.read',
      'party.registry.source-read',
      'privacy.core.source-processing-check',
      'privacy.core.organization-business-check',
    ].toSorted(),
  );
  const held = yield* activeWorkloads(admin, tenantId, principalId);
  const importOnly = held.filter((workload) => !readOnly.has(workload));
  expect(importOnly).toContain('integration.symmy-admit');
  const revoked = [...(yield* revoke(importOnly))];
  const expectReadOnly = activeWorkloads(admin, tenantId, principalId).pipe(
    Effect.map((keys) => expect(keys).toEqual([...readOnly].toSorted())),
  );
  yield* expectReadOnly;
  const readBack = yield* read;
  expect(readBack.status).toBe(200);
  expect(yield* readBack.json).toEqual(exported);

  const stored = yield* customerImportRows(input);
  const refusedBefore = yield* customerCalls(input.owners);
  for (const [name, customer] of [
    ['PERSON', reportedPerson],
    ['ORGANIZATION', reportedOrganization],
  ] as const) {
    const refused = yield* postCustomers(input, `INTERNAL_C14_READ_ONLY_${name}`, customersBody(customer));
    expect(refused.status, name).toBe(403);
    expect(yield* refused.json, name).toMatchObject({
      detail: 'The authenticated principal cannot use the requested gateway context.',
    });
    // The Shell's route context refuses both kinds first, so neither reaches the Symmy job admission.
    expect(yield* customerCalls(input.owners), name).toEqual(refusedBefore);
  }
  expect(yield* customerImportRows(input)).toEqual(stored);

  // A historical revocation beside the active enrollment must stay final through every omission.
  const historical = 'party.registry.source-read';
  revoked.push(...(yield* revoke([historical], input.systemId)));
  yield* bindFixtureWorkloads(admin, {
    legalEntityId: input.legalEntityId,
    principalId: input.systemId,
    tenantId,
    workloads: [historical],
  });
  for (const workload of [
    historical,
    'privacy.core.source-processing-check',
    'commerce.customer-context.source-profile-proof',
  ]) {
    expect(input.receivers, workload).toContain(workload);
    const removed = yield* revoke([workload], input.systemId);
    expect(removed).toHaveLength(1);
    revoked.push(...removed);
    expect((yield* read).status, workload).toBe(503);
    yield* bindFixtureWorkloads(admin, {
      legalEntityId: input.legalEntityId,
      principalId: input.systemId,
      tenantId,
      workloads: [workload],
    });
    yield* expectReadOnly;
  }
  expect((yield* read).status).toBe(200);
  expect(revoked).toHaveLength(importOnly.length + 4);
  const history = yield* admin`select binding_id,incarnation from core.access_workload_bindings
    where tenant_id=${tenantId} and principal_id in (${principalId},${input.systemId}) and status='revoked' and revoked_at is not null`;
  expect(history).toEqual(expect.arrayContaining(revoked));
});

/**
 * The two reported bodies on the standing customers route, with nothing prepared for either customer. The route
 * enrolls the PERSON plan alone, so the organization is refused while its plan is built, before
 * Privacy preparation or owner writes. The person is imported.
 */
const verifyReportedImports = Effect.fn('SymmyC14Customer.verifyReportedImports')(function* verifyReportedImports(
  input: PublicCustomersInput & {
    readonly environment: Readonly<Record<string, string>>;
    readonly moduleKey: Redacted.Redacted;
    readonly workerArtifact: Parameters<typeof startProductWorker>[0];
  },
) {
  const { client, environment, headers, shell } = input;
  const stored = yield* customerImportRows(input);
  const prior = yield* customerCalls(input.owners);
  const organizationKey = 'INTERNAL_C14_REPORTED_ORGANIZATION';
  const organizationBody = customersBody(reportedOrganization);
  const refused = yield* postCustomers(input, organizationKey, organizationBody);
  expect(refused.status).toBe(403);
  const insufficient = yield* observeUntil(
    customerCalls(input.owners),
    ({ admission, refusals }) => admission > prior.admission && refusals.total > prior.refusals.total,
    40,
  );
  expect(insufficient).toEqual({
    ...prior,
    admission: prior.admission + 1,
    refusals: { missingOperation: prior.refusals.missingOperation + 1, total: prior.refusals.total + 1 },
  });
  expect(yield* customerImportRows(input)).toEqual(stored);

  const personKey = 'INTERNAL_C14_REPORTED_PERSON';
  const accepted = yield* postCustomers(input, personKey, customersBody(reportedPerson));
  expect(accepted.status).toBe(202);
  const receipt = yield* accepted.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)));
  const person = yield* observeUntil(customerCalls(input.owners), ({ checks }) => checks > insufficient.checks, 40);
  expect(person.absent).toBe(insufficient.absent);
  expect(person.subjects).toBeGreaterThan(insufficient.subjects);
  const worker = yield* startProductWorker(
    input.workerArtifact,
    {
      ...environment,
      ONTOS_C14_WORKER_CLAIM_OWNER: personKey,
    },
    input.moduleKey,
  );
  const jobStatus = (jobId: string) =>
    client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${jobId}`, { headers }).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ status: Schema.String }))),
    );
  yield* observeUntil(jobStatus(receipt.jobId), ({ status }) => status === 'completed_all').pipe(
    Effect.tapError(() => worker.diagnostic.pipe(Effect.flatMap(Effect.logError))),
  );
  const imported = yield* customerImportRows(input);
  expect(imported).toMatchObject([{ jobs: (stored[0]?.jobs ?? 0) + 1, parties: 2, profiles: 2 }]);
  const replayed = yield* postCustomers(input, personKey, customersBody(reportedPerson));
  expect(replayed.status).toBe(202);
  expect(yield* replayed.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(receiptSchema)))).toEqual(receipt);
  expect(yield* customerImportRows(input)).toEqual(imported);
  const readBack = yield* readCustomerPage({ client, headers, shell }, '?q=testova');
  expect(readBack).toMatchObject({
    count: 1,
    customers: [
      {
        party: { firstName: reportedPerson.firstName, lastName: reportedPerson.lastName },
        sourceRecordId: reportedPerson.customerId,
      },
    ],
  });

  yield* worker.child.kill();
  yield* worker.child.exitCode;
});

const logCustomerPageFailure = Effect.fn('SymmyC14Customer.logPageFailure')(function* logPageFailure({
  pass,
  response,
  shell,
  started,
}: {
  readonly pass: string;
  readonly response: Effect.Success<ReturnType<HttpClient.HttpClient['get']>>;
  readonly shell: SearchInput['shell'];
  readonly started: bigint;
}) {
  if (response.status === 200) {
    return yield* Effect.void;
  }
  const elapsedSeconds = Number((yield* Clock.monotonicTimeNanos) - started) / 1e9;
  const problem = yield* response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Union(ingressProblems))),
    Effect.match({
      onFailure: () => 'unclassified',
      onSuccess: (body) => body._tag,
    }),
  );
  yield* Effect.logError({
    elapsedSeconds,
    event: 'standing-source-full-page-failed',
    items: 50,
    pass,
    problem,
    status: response.status,
  });
  // These fixture diagnostics contain only bounded, schema-checked outcome metadata, never customer bodies.
  yield* shell.requestDiagnostics().pipe(Effect.flatMap((requests) => Effect.logError({ requests })));
  yield* shell.gatewayDiagnostics().pipe(Effect.flatMap((gateway) => Effect.logError({ gateway })));
  yield* shell.issuerDiagnostics().pipe(Effect.flatMap((issuer) => Effect.logError({ issuer })));
  yield* shell.releaseDiagnostics().pipe(Effect.flatMap((release) => Effect.logError({ release })));
  return yield* Effect.void;
});

const sourceKeysOf = (page: CustomerReadback) => page.customers.map(({ sourceRecordId }) => sourceRecordId);

/** Paging and search over two customers: the filter runs before count, offset and limit, in source record order. */
const searchTwoCustomers = Effect.fn('SymmyC14Customer.searchTwoCustomers')(function* searchTwoCustomers(
  input: SearchInput,
) {
  const { client, headers, recordId, secondRecordId, shell } = input;
  // These reads assert keys and counts only, so they ask for the key alone: the Party, name and IČO owner reads per
  // customer would add several owner calls to each request and push a loaded runner past the fixture's deadline.
  const read = (query: string) => readCustomerPage(input, `${query}${query === '' ? '?' : '&'}fields=sourceRecordId`);
  const all = yield* read('');
  expect(all).toMatchObject({ count: 2, limit: 50, offset: 0 });
  expect(sourceKeysOf(all)).toEqual([recordId, secondRecordId]);
  const second = yield* read('?limit=1&offset=1');
  expect(second).toMatchObject({ count: 2, limit: 1, offset: 1 });
  expect(sourceKeysOf(second)).toEqual([secondRecordId]);
  expect(yield* read('?offset=2')).toMatchObject({ count: 2, customers: [], offset: 2 });
  // The search matches the customer key and the Party names and contacts, case-insensitively, term by term.
  const cases: readonly (readonly [string, readonly string[]])[] = [
    ['hopper', [secondRecordId]],
    ['GRACE%20hopper', [secondRecordId]],
    ['Internal%20Customer', [recordId]],
    ['second_person', [secondRecordId]],
    ['internal', [recordId, secondRecordId]],
    ['internal%20hopper', [secondRecordId]],
    ['hopper%20customer', []],
    ['grace.hopper@example', [secondRecordId]],
    ['EXAMPLE.test', [secondRecordId]],
    ['_', [recordId, secondRecordId]],
    ['%25', []],
    ['a%25a', []],
    ['nothing-like-this', []],
  ];
  // Each search has its own request and assertions; no policy or business state changes between them.
  yield* Effect.forEach(
    cases,
    ([q, expected]) =>
      Effect.gen(function* verifySearch() {
        const found = yield* read(`?q=${q}`);
        expect(sourceKeysOf(found), q).toEqual(expected);
        expect(found.count, q).toBe(expected.length);
      }),
    { concurrency: 3, discard: true },
  );
  const pagedMatches = yield* read('?q=internal&limit=1&offset=1');
  expect(pagedMatches).toMatchObject({ count: 2, limit: 1, offset: 1 });
  expect(sourceKeysOf(pagedMatches)).toEqual([secondRecordId]);
  expect(yield* read('?q=internal&offset=2')).toMatchObject({ count: 2, customers: [] });
  const onlyParty = yield* readCustomerPage(input, '?q=hopper&fields=partyRef');
  expect(onlyParty.customers[0]).not.toHaveProperty('party');
  // A search with more terms than the owners take is refused whole, never searched partly.
  const manyTerms = Array.from({ length: 11 }, (_unused, index) => `t${index}`).join('%20');
  const tooMany = yield* client.get(`${shell.baseUrl}/api/symmy/v1/admin/customers?q=${manyTerms}`, { headers });
  expect(tooMany.status).toBe(422);
  expect(yield* tooMany.json).toMatchObject({ reason: 'search_too_broad' });
});

export const runCustomerConformance = Effect.fn('runCustomerConformance')(
  function* actualCustomerConformance(scenario: 'readback' | 'roundtrip') {
    const ownerAppIds = ['party-registry', commerceApp, 'privacy'] as const;
    const appIds = [...ownerAppIds, symmyAppId] as const;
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
    const admin = yield* PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) });
    yield* ensureApprovedTestCatalog(admin, contracts, snapshot);
    const shell = yield* makeApiKeyGatewayNativeFixture({
      additionalRelaySources: ownerAppIds.map((sourceAppId) => ({ sourceAppId })),
      ownedDatabase: isolated,
      productionGate: true,
      relaySource: { sourceAppId: symmyAppId },
      // A search composes three owner reads, each behind its own gateway assertion.
      requestDeadlineSeconds: 60,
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
    yield* provisionFixtureStaffSearch({
      principalId: systemId,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
      snapshot,
      tenantId,
    });
    const accessScope = yield* uuid;
    yield* admin`insert into core.access_scopes(scope_id,tenant_id,tenant_context_id) values(${accessScope},${tenantId},${tenantId})`;
    yield* admin`insert into core.access_scope_fences(scope_id,tenant_id,state,revision) values(${accessScope},${tenantId},'Ready',1)`;
    const companyScope = yield* uuid;
    yield* admin`insert into core.access_scopes(scope_id,tenant_id,legal_entity_id) values(${companyScope},${tenantId},${legalEntityId})`;
    yield* admin`insert into core.access_scope_fences(scope_id,tenant_id,state,revision) values(${companyScope},${tenantId},'Ready',1)`;
    const key = yield* shell.issueFixtureProviderKey(integration);
    yield* bindProviderKey(admin, integration, key.providerKeyId);
    yield* key.acknowledgeBinding;
    // Each owner's own module key, provisioned by the platform for its module principal as on every environment.
    const relay = yield* shell.provisionRelaySource();
    assert.isTrue(relay.principalId !== integration.issuerPrincipalId);
    assert.isTrue(relay.providerKeyId !== key.providerKeyId);
    const moduleKeys = new Map<string, Redacted.Redacted>([[symmyAppId, relay.secret]]);
    for (const appId of ownerAppIds) {
      moduleKeys.set(appId, (yield* shell.provisionModuleSource(appId)).secret);
    }

    const sourceRouteId = yield* uuid;
    const routeId = yield* uuid;
    // The one route grant covers subsequent customers and occurrences; do not create any subjects here.
    const occurrenceId = customerOccurrenceId('INTERNAL_C14_CUSTOMER_JOB', customerItemKey);
    const recordId = 'INTERNAL_C14_NAMED_PERSON';
    const sourceIdentity = {
      issuer: internalCustomerSource.issuerId,
      namespace: internalCustomerSource.namespace,
      recordType: internalCustomerSource.recordType,
      routeRef: sourceRouteId,
    };
    const flatSource = { ...sourceIdentity, occurrenceId, recordId };
    yield* seedSourceProcessingNativeFixture({
      connections: isolated.connections,
      contexts: [
        customerIntakeContext(integration.principalId, flatSource, null),
        ...(['CREATE', 'EVIDENCE_READ'] as const).map(
          (operation) =>
            ({
              authMethod: 'system',
              principalId: systemId,
              request: { consumerModuleId: partyModuleId, operation, source: flatSource, target: null },
            }) satisfies Parameters<typeof seedSourceProcessingNativeFixture>[0]['contexts'][number],
        ),
        {
          authMethod: 'api_key',
          principalId: integration.principalId,
          request: {
            consumerModuleId: partyModuleId,
            operation: 'EVIDENCE_READ',
            source: flatSource,
            target: null,
          },
        },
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
      ],
      contractEvidenceRef: 'INTERNAL_C14_EXPLICIT_CONTRACT_FIXTURE',
      controllerRef: customerController,
      dataCategoryRefs: ['INTERNAL_C14_CUSTOMER_RECORD'],
      governancePrincipalId,
      grants: [
        ...['CREATE', 'EVIDENCE_READ', 'ADD_CONTACT_POINT', 'PROFILE_EXPORT'].map(
          (operation) =>
            ({
              allowTargetless: false,
              consumerModuleId: partyModuleId,
              operation,
              targetKinds: ['PARTY'],
            }) as const,
        ),
        {
          allowTargetless: false,
          consumerModuleId: partyModuleId,
          operation: 'ONBOARD_COUNTERPARTY_CUSTOMER',
          targetKinds: ['PARTY'],
        },
        ...['customer-profile-source.write', 'customer-profile-source.read'].map(
          (operation) =>
            ({
              allowTargetless: false,
              consumerModuleId: commerceModuleId,
              operation,
              targetKinds: ['RETAIL_CUSTOMER_PROFILE'],
            }) as const,
        ),
      ],
      legalEntityId,
      meaning:
        'Explicit internal fixture authorizes named source Party creation, evidence read, and Retail profile creation separately',
      tenantId,
    });
    const contact = { entrypointKey: 'party.registry.add-contact-point', moduleId: partyModuleId, schemaVersion: '1' };
    const configuredPlan = yield* customerRouteConfiguration(sourceIdentity, recordId, [contact]);
    const dual = yield* customerRouteConfiguration(sourceIdentity, recordId, [contact, ...organizationOperations]);
    const lifecyclePolicy = { policyId: 'INTERNAL_C14_CUSTOMER_RETENTION', revision: 'v1' };
    const readRoute = yield* Schema.decodeUnknownEffect(SymmyRouteExecutionConfigurationSchema)({
      items: [
        {
          effects: [
            {
              effectKey: 'customer-source-read',
              operation: {
                entrypointKey: 'commerce.customer-context.api.customer-profile-source-page',
                moduleId: commerceModuleId,
                schemaVersion: '1',
              },
            },
            {
              effectKey: 'customer-source-parties',
              operation: {
                entrypointKey: 'commerce.customer-context.api.customer-profile-source-parties',
                moduleId: commerceModuleId,
                schemaVersion: '1',
              },
            },
            {
              effectKey: 'customer-party-search',
              operation: {
                entrypointKey: 'party.registry.api.source-party-search',
                moduleId: partyModuleId,
                schemaVersion: '1',
              },
            },
            {
              effectKey: 'customer-party-export',
              operation: {
                entrypointKey: 'party.registry.api.source-profile-export',
                moduleId: partyModuleId,
                schemaVersion: '1',
              },
            },
          ],
          itemKey: 'customer-source-read',
          source: {
            entityKind: sourceIdentity.recordType,
            issuerId: sourceIdentity.issuer,
            sourceNamespace: sourceIdentity.namespace,
            sourceRecordId: recordId,
          },
        },
      ],
      sourceRouteId,
    });
    const readRouteId = yield* uuid;
    const reference = {
      legalEntityId,
      mappingVersion: internalCustomerSource.mappingVersion,
      principalId: integration.principalId,
      routeRevision: internalCustomerSource.routeRevision,
      tenantId,
    };
    const write = { ...reference, lifecyclePolicy, routeId, routeKey: 'customersBatch' };
    const both = yield* validateFixtureRoute({ ...write, configuration: dual });
    const person = yield* validateFixtureRoute({ ...write, configuration: configuredPlan });
    const pageRoute = yield* validateFixtureRoute({
      ...reference,
      configuration: readRoute,
      routeId: readRouteId,
      routeKey: 'adminCustomers',
    });
    const fixture = { admin, contracts, integration, legalEntityId, systemId, tenantId };
    yield* bindFixtureRoutes(fixture, [both, pageRoute]);
    // The person route needs no organization write but uses the same connector identity.
    expect((yield* symmyRouteIdentityWorkloads(contracts, [person, pageRoute])).integration).toEqual(
      (yield* symmyRouteIdentityWorkloads(contracts, [both, pageRoute])).integration,
    );
    const previousWriterId = yield* uuid;
    yield* admin`insert into commerce_customer_context.customer_profile_source_routes(tenant_id,legal_entity_id,route_id,route_revision,principal_id,issuer,namespace,record_type,mapping_revision,active)
          values(${tenantId},${legalEntityId},${sourceRouteId},${internalCustomerSource.routeRevision},${previousWriterId},${sourceIdentity.issuer},${sourceIdentity.namespace},${sourceIdentity.recordType},${internalCustomerSource.mappingVersion},true)`;
    // The Shell compares the saved addresses of an existing customer through the source's saved address route.
    yield* admin`insert into commerce_customer_context.saved_address_source_routes
          (tenant_id,legal_entity_id,route_ref,route_revision,principal_id,issuer,namespace,record_type,mapping_revision,active)
          values(${tenantId},${legalEntityId},${sourceRouteId},${internalCustomerSource.routeRevision},${systemId},
          ${sourceIdentity.issuer},${sourceIdentity.namespace},${sourceIdentity.recordType},${internalCustomerSource.mappingVersion},true)`;
    const readerEnrollment = {
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      authority: {
        issuer: sourceIdentity.issuer,
        mappingRevision: internalCustomerSource.mappingVersion,
        namespace: sourceIdentity.namespace,
        recordType: sourceIdentity.recordType,
        route: { id: sourceRouteId, revision: internalCustomerSource.routeRevision },
      },
      legalEntityId,
      operatorPrincipalId: integration.issuerPrincipalId,
      operatorProviderUserId: shell.providerUserId,
      ownedDatabase: isolated,
      readerPrincipalId: integration.principalId,
      tenantId,
    } satisfies Parameters<typeof enrollCustomerProfileSourceReaderNativeFixture>[0];
    yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,legal_entity_id,principal_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision,lifecycle_policy)
          values(${routeId},${tenantId},${legalEntityId},${integration.principalId},true,array['INTERNAL_C14'],${yield* Schema.encodeEffect(Schema.fromJsonString(SymmyRouteExecutionConfigurationSchema))(dual)}::jsonb,${internalCustomerSource.mappingVersion},'customersBatch',${internalCustomerSource.routeRevision},${yield* json(lifecyclePolicy)}::jsonb)`;
    yield* admin`insert into symmy_integration.job_routes(route_id,tenant_id,legal_entity_id,principal_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision)
          values(${readRouteId},${tenantId},${legalEntityId},${integration.principalId},true,array['INTERNAL_C14'],${yield* Schema.encodeEffect(Schema.fromJsonString(SymmyRouteExecutionConfigurationSchema))(readRoute)}::jsonb,${internalCustomerSource.mappingVersion},'adminCustomers',${internalCustomerSource.routeRevision})`;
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
      privacy: privacyApiPrefix,
      'symmy-integration': '/symmy-integration-api',
    } as const;
    const ownerDiagnostics = new Map<string, Effect.Effect<string>>();
    const ownerRuntimes = new Map<string, OwnerRuntime>();
    const symmy = contracts.find(({ deployment }) => deployment.appId === symmyAppId);
    const moduleKey = moduleKeys.get(symmyAppId);
    assert.isOk(symmy);
    if (moduleKey === undefined) {
      return yield* unavailable('The actual independent module credential is missing');
    }
    // The Party owner commits the first job's create-party and loses its response. Its receipt read stays down
    // through that recovery, so the worker must use the persisted key and Core's saved reply. Release the fault
    // once this is proved: later, unfaulted contact receipts use the same owner read endpoint.
    const fs = yield* FileSystem.FileSystem;
    const faultMarker = `${yield* fs.makeTempDirectoryScoped({ prefix: 'INTERNAL_C14_CUSTOMER_' })}/drop-party-response`;
    yield* fs.writeFileString(faultMarker, 'INTERNAL_C14 transport fault after native Party commit');
    const partyFault = {
      ONTOS_C14_RESPONSE_LOSS_MARKER: faultMarker,
      ONTOS_C14_RESPONSE_LOSS_OPERATION: 'party-create',
    };
    // Each receiver owns a distinct map key, port and artifact; readiness makes no peer requests.
    const [, workerArtifact] = yield* Effect.all(
      [
        Effect.forEach(
          appIds,
          (appId) =>
            startOwner({
              appId,
              contracts,
              environment,
              moduleKeys,
              ownerDiagnostics,
              ownerFaults: { 'party-registry': partyFault },
              ownerRuntimes,
              ports,
              prefixes,
            }),
          { concurrency: 3, discard: true },
        ),
        buildProductWorker(symmy),
      ],
      { concurrency: 2 },
    );
    const client = yield* HttpClient.HttpClient;
    yield* Effect.logInfo({ phase: 'customer-fixture-ready' });
    const headers = { 'idempotency-key': 'INTERNAL_C14_CUSTOMER_JOB', 'x-api-key': Redacted.value(key.secret) };
    const publicInput = {
      admin,
      client,
      headers,
      legalEntityId,
      owners: ownerRuntimes,
      principalId: integration.principalId,
      shell,
      systemId,
      tenantId,
    };
    expect(
      yield* admin`select principal_id,source_reader_principal_ids from commerce_customer_context.customer_profile_source_routes
        where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${sourceRouteId} and active`,
    ).toEqual([{ principal_id: previousWriterId, source_reader_principal_ids: [] }]);
    yield* verifyMissingProfileReader(publicInput, sourceRouteId);
    const enrolledReader = yield* enrollCustomerProfileSourceReaderNativeFixture(readerEnrollment);
    expect(yield* enrollCustomerProfileSourceReaderNativeFixture(readerEnrollment)).toEqual(enrolledReader);
    yield* Effect.forEach(
      [
        { ...readerEnrollment, ownedDatabase: { ...isolated } },
        { ...readerEnrollment, readerPrincipalId: systemId },
        {
          ...readerEnrollment,
          authority: { ...readerEnrollment.authority, issuer: 'INTERNAL_C14_UNENROLLED_ISSUER' },
        },
        {
          ...readerEnrollment,
          authority: { ...readerEnrollment.authority, namespace: 'INTERNAL_C14_UNENROLLED_NAMESPACE' },
        },
        {
          ...readerEnrollment,
          authority: {
            ...readerEnrollment.authority,
            route: { ...readerEnrollment.authority.route, revision: 'INTERNAL_C14_UNENROLLED_ROUTE_REVISION' },
          },
        },
      ],
      (invalidEnrollment) =>
        enrollCustomerProfileSourceReaderNativeFixture(invalidEnrollment).pipe(
          Effect.flip,
          Effect.tap((failure) =>
            Effect.sync(() =>
              expect(
                Schema.is(Schema.Struct({ _tag: Schema.Literal('CustomerContextOwnedFixtureUnavailable') }))(failure),
              ).toBe(true),
            ),
          ),
        ),
      { discard: true },
    );
    const sourceEnrollment =
      yield* admin`select principal_id,source_reader_principal_ids from commerce_customer_context.customer_profile_source_routes
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and route_id=${sourceRouteId}`;
    expect(sourceEnrollment).toEqual([
      { principal_id: systemId, source_reader_principal_ids: [integration.principalId] },
    ]);
    // Keep an independent insufficient-plan control after the reader is enrolled.
    yield* admin`update symmy_integration.job_routes set fixture_plan=${yield* Schema.encodeEffect(Schema.fromJsonString(SymmyRouteExecutionConfigurationSchema))(configuredPlan)}::jsonb
      where tenant_id=${tenantId} and route_id=${routeId}`;
    const customerBody = customersBody({
      customerId: recordId,
      firstName: 'Internal',
      kind: 'PERSON',
      lastName: 'Customer',
    });
    const submitFor = (idempotencyKey: string, body: ReturnType<typeof customersBody> = customerBody) =>
      Effect.gen(function* submitCustomer() {
        const response = yield* postCustomers(publicInput, idempotencyKey, body);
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
    const submit = submitFor('INTERNAL_C14_CUSTOMER_JOB');
    const accepted = yield* submit;
    const afterEnrollment = yield* observeUntil(
      customerCalls(ownerRuntimes),
      ({ absent, admission, checks, subjects }) => absent === 0 && admission === 1 && subjects > 0 && checks > 0,
      40,
    );
    expect(afterEnrollment.denied).toBe(0);
    expect(yield* submit).toEqual(accepted);
    // Admission replay is checked before dispatch; the worker stops before owners at scope exit.
    const worker = yield* startProductWorker(
      workerArtifact,
      { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_CUSTOMER_NATIVE_WORKER' },
      moduleKey,
    );
    const ledger =
      admin`select effect_id,effect_key,owner_invocation_id,owner_receipt,state,version from symmy_integration.job_effects where job_id=${accepted.jobId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(ledgerEffectSchema))),
      );
    const diagnoseWorker = Effect.all([
      worker.diagnostic.pipe(Effect.flatMap(Effect.logError)),
      shell.gatewayDiagnostics().pipe(Effect.flatMap(Effect.logError)),
      ...[...ownerDiagnostics].map(([appId, diagnostic]) =>
        diagnostic.pipe(Effect.flatMap((message) => Effect.logError({ appId, message }))),
      ),
    ]);
    // Only the faulted create-party may become uncertain, and only from its lost first response: the first
    // recovery claim must settle it. Any other uncertain effect, or a recovery that ends uncertain, fails at once.
    const lostResponseVersion = yield* Ref.make(Option.none<number>());
    const onlyLostPartyCreateUncertain = ledger.pipe(
      Effect.flatMap((rows) =>
        Effect.gen(function* checkUncertainty() {
          const lostVersion = yield* Ref.get(lostResponseVersion);
          const uncertain = rows.filter(({ state }) => state === 'indeterminate');
          for (const row of uncertain) {
            if (row.effect_key !== partyCreateEffectKey) {
              return yield* unavailable('An unfaulted customer owner response was uncertain during the proof');
            }
            if (Option.isNone(lostVersion)) {
              yield* Ref.set(lostResponseVersion, Option.some(row.version));
            } else if (row.version !== lostVersion.value) {
              return yield* unavailable('The worker left the committed create-party uncertain after recovery');
            }
          }
          return rows;
        }),
      ),
    );
    yield* observeUntil(onlyLostPartyCreateUncertain, (rows) =>
      rows.some(({ effect_key, state }) => effect_key === partyCreateEffectKey && state === 'indeterminate'),
    ).pipe(Effect.tapError(() => diagnoseWorker));
    // The worker retries the uncertain effect after its delivery backoff, at most 30 seconds.
    const completed = yield* observeUntil(
      onlyLostPartyCreateUncertain,
      (rows) => rows.length === 3 && rows.every(({ state }) => state === 'settled'),
      1800,
    ).pipe(
      Effect.tapError(() =>
        Effect.all(
          [
            worker.diagnostic.pipe(Effect.flatMap(Effect.logError)),
            shell.gatewayDiagnostics().pipe(Effect.flatMap(Effect.logError)),
            shell.issuerDiagnostics().pipe(Effect.flatMap(Effect.logError)),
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
                  where tenant_id=${tenantId} and action_key in ('party.registry.create-parties-bulk','party.registry.onboard-counterparty-customers-bulk','commerce.customer-context.ensure-retail-customer-profiles-bulk')
                  group by action_key,status`.pipe(Effect.flatMap(Effect.logError)),
          ],
          { concurrency: 1 },
        ),
      ),
    );
    expect(completed.map(({ effect_key }) => effect_key)).toContain(partyCreateEffectKey);
    const partyEffect = completed.find(({ effect_key }) => effect_key === partyCreateEffectKey);
    const onboardEffect = completed.find(({ effect_key }) => effect_key === 'counterparty-onboard');
    const profileEffect = completed.find(({ effect_key }) => effect_key === 'retail-profile');
    assert.isOk(partyEffect);
    assert.isOk(onboardEffect);
    assert.isOk(profileEffect);
    // The lost response left the create-party indeterminate at the observed version. Its first recovery
    // claim (+1, attempting) must settle it (+1, settled); any further uncertainty or claim adds more.
    const lostVersion = yield* Ref.get(lostResponseVersion);
    assert.isTrue(Option.isSome(lostVersion));
    expect(partyEffect.version).toBe(Option.getOrThrow(lostVersion) + 2);
    expect(yield* fs.exists(faultMarker)).toBe(true);
    yield* fs.remove(faultMarker);
    const partyReceipt = yield* Schema.decodeUnknownEffect(partyReceiptSchema)(partyEffect.owner_receipt);
    const profileReceipt = yield* Schema.decodeUnknownEffect(profileReceiptSchema)(profileEffect.owner_receipt);
    expect(profileReceipt.partyRef).toEqual(partyReceipt.partyRef);
    expect(profileReceipt.profileRef.tenantId).toBe(tenantId);
    const invocationIds = Option.all([
      partyEffect.owner_invocation_id,
      onboardEffect.owner_invocation_id,
      profileEffect.owner_invocation_id,
    ]);
    if (Option.isNone(invocationIds)) {
      return yield* unavailable('Settled customer effects must retain their actual Core native invocation identities');
    }
    const [partyInvocationId, onboardInvocationId, profileInvocationId] = invocationIds.value;
    const [nativeExecutions] = yield* admin<{
      count: number;
    }>`select count(*)::integer as count from core.action_invocations
          where tenant_id=${tenantId} and principal_id=${systemId} and legal_entity_id=${legalEntityId} and status='succeeded'
          and ((action_invocation_id=${partyInvocationId} and action_key='party.registry.create-parties-bulk')
            or (action_invocation_id=${onboardInvocationId} and action_key='party.registry.onboard-counterparty-customers-bulk')
            or (action_invocation_id=${profileInvocationId} and action_key='commerce.customer-context.ensure-retail-customer-profiles-bulk'))`;
    expect(nativeExecutions?.count).toBe(3);
    const [counts] = yield* admin<{ linked: number; parties: number; profiles: number }>`select
          (select count(*)::integer from party.parties where tenant_id=${tenantId}) as parties,
          (select count(*)::integer from commerce_customer_context.customer_profiles where tenant_id=${tenantId}) as profiles,
          (select count(*)::integer from commerce_customer_context.retail_customer_profiles p join party.parties a on a.party_id::text=p.party_resource_id and a.tenant_id=p.tenant_id where p.tenant_id=${tenantId} and a.current_type='PERSON' and a.first_name='Internal' and a.last_name='Customer') as linked`;
    expect(counts).toEqual({ linked: 1, parties: 1, profiles: 1 });
    yield* expectSavedPartyReply(admin, { partyInvocationId, partyRef: partyReceipt.partyRef, tenantId });
    expect(yield* submit).toEqual(accepted);
    const [writes] = yield* admin<{ onboard: number; party: number; profile: number }>`select
          count(*) filter(where action_key='party.registry.create-parties-bulk' and status='succeeded')::integer as party,
          count(*) filter(where action_key='party.registry.onboard-counterparty-customers-bulk' and status='succeeded')::integer as onboard,
          count(*) filter(where action_key='commerce.customer-context.ensure-retail-customer-profiles-bulk' and status='succeeded')::integer as profile
          from core.action_invocations where tenant_id=${tenantId}`;
    expect(writes).toEqual({ onboard: 1, party: 1, profile: 1 });
    yield* Effect.logInfo(
      'INTERNAL_C14 actual named Party and dependent Retail profile settled with exact native Core identities',
    );
    const profileCall = { effectId: profileEffect.effect_id, legalEntityId, tenantId };
    const { deliveryId } = yield* readCustomerProfileCall(admin, profileCall);
    yield* observeUntil(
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
    const acquireReceiptTransport = (
      nativeAction: Parameters<typeof issueCustomerProfileFixtureRecovery>[0]['nativeAction'],
    ) =>
      issueCustomerProfileFixtureRecovery({
        compositionRevision: snapshot.composition.revision,
        deliveryId,
        expectedReadPrincipalId: systemId,
        legalEntityId,
        moduleApiKey: moduleKey,
        nativeAction,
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
    const roundTripKey = 'INTERNAL_C14_CUSTOMER_GET_POST';
    const beforeDisableKey = 'INTERNAL_C14_CUSTOMER_BEFORE_DISABLE';
    const roundTripSource = customerItemSource(sourceIdentity, roundTripKey, customerItemKey, recordId);
    // Recovery reads the real committed profile; it does not insert a Privacy subject or grant.
    if (scenario === 'readback') {
      yield* verifySourceLedgerPlans(admin, tenantId, legalEntityId);
      const { native } = yield* recordPreviousReleaseEnsure(admin, profileCall);
      const proofTransport = yield* acquireReceiptTransport(native);
      const proof = yield* executeCustomerProfileSourceWithAuthorization(
        proofTransport.request,
        Redacted.value(proofTransport.authorization),
        proofTransport.requestCorrelation,
        { baseUrl: proofTransport.baseUrl, compositionRevision: proofTransport.compositionRevision },
      );
      assert.isOk(Schema.is(CustomerProfileSourceResponseSchema.members[4])(proof));
      expect(proof.currentAdmission.partyRef).toEqual(partyReceipt.partyRef);
      expect(proof.receipt.result.profileRef).toEqual(profileReceipt.profileRef);
      const readOnlyTransport = yield* acquireReceiptTransport(native);
      const readOnlyWriteKey = 'INTERNAL_C14_READ_RECOVERY_CANNOT_WRITE';
      const deniedRecoveryWrite = yield* executeEnsureRetailCustomerProfileWithAuthorization(
        proof.receipt.intent,
        Redacted.value(readOnlyTransport.authorization),
        yield* uuid,
        {
          baseUrl: readOnlyTransport.baseUrl,
          compositionRevision: readOnlyTransport.compositionRevision,
          idempotencyKey: readOnlyWriteKey,
        },
      ).pipe(Effect.flip);
      expect(
        Schema.is(
          Schema.Union([
            EnsureRetailCustomerProfileActionAuthenticationProblemSchema,
            EnsureRetailCustomerProfileActionForbiddenProblemSchema,
          ]),
        )(deniedRecoveryWrite),
      ).toBe(true);
      const [readOnlyWrites] = yield* admin<{
        count: number;
      }>`select count(*)::integer as count from core.action_invocations
          where tenant_id=${tenantId} and idempotency_key=${readOnlyWriteKey}`;
      expect(readOnlyWrites).toEqual({ count: 0 });
    }
    yield* Effect.logInfo(
      'INTERNAL_C14 reads use the original standing grant without customer-specific fixture writes',
    );
    const exportedCustomer = yield* readCustomers(
      {
        admin,
        client,
        headers,
        ownerDiagnostics,
        partyRef: partyReceipt.partyRef,
        profileResourceId: profileReceipt.profileRef.resourceId,
        readRoute,
        readRouteId,
        recordId,
        shell,
        tenantId,
      },
      scenario === 'readback',
    );
    const tenantRows = admin<{ parties: number; profiles: number }>`select
          (select count(*)::integer from party.parties where tenant_id=${tenantId}) as parties,
          (select count(*)::integer from commerce_customer_context.customer_profiles where tenant_id=${tenantId}) as profiles`;
    const ownerWrites = admin<{ onboard: number; party: number; profile: number }>`select
          count(*) filter(where action_key='party.registry.create-parties-bulk' and status='succeeded')::integer as party,
          count(*) filter(where action_key='party.registry.onboard-counterparty-customers-bulk' and status='succeeded')::integer as onboard,
          count(*) filter(where action_key='commerce.customer-context.ensure-retail-customer-profiles-bulk' and status='succeeded')::integer as profile
          from core.action_invocations where tenant_id=${tenantId}`;
    if (scenario === 'readback') {
      // The refused reads and wrong-route controls above created nothing and ran no further owner action.
      // The one Profile call is recorded above as the previous release's.
      expect((yield* tenantRows)[0]).toEqual({ parties: 1, profiles: 1 });
      expect((yield* ownerWrites)[0]).toEqual({ onboard: 1, party: 1, profile: 0 });
      const readerIdentities = yield* symmyRouteIdentityWorkloads(contracts, [
        { configuration: readRoute, routeKey: 'adminCustomers' },
      ]);
      expect(readerIdentities.executor).toEqual([]);
      yield* verifyReportedImports({
        ...publicInput,
        environment,
        moduleKey,
        workerArtifact,
      });
      // Fill one normal partner page through the actual governed intake and owners, without inserting profiles,
      // Party receipts or Privacy subjects. Its export measures the complete runtime-role proof path, not an admin
      // lookup on copies of indexes. The fixed limit keeps page cost comparable in CI (two customers are above).
      const pageCustomers = Array.from({ length: 48 }, (_, index) => ({
        customerId: `INTERNAL_C14_PAGE_${String(index).padStart(2, '0')}`,
        firstName: `PagePerson${index}`,
        kind: 'PERSON' as const,
        lastName: `Fixture${index}`,
      }));
      const pageKey = 'INTERNAL_C14_FULL_PAGE';
      const pageJobs = yield* Effect.forEach(
        [0, 16, 32],
        (offset) => {
          const customers = pageCustomers.slice(offset, offset + 16);
          return submitFor(`${pageKey}_${offset}`, customersBody(...customers)).pipe(
            Effect.map((job) => ({ ...job, expected: customers.length * 3 })),
          );
        },
        { concurrency: 1 },
      );
      const pageWorker = yield* startProductWorker(
        workerArtifact,
        { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: pageKey },
        moduleKey,
      );
      yield* observeUntil(
        Effect.forEach(
          pageJobs,
          ({ expected, jobId }) =>
            admin<{ settled: number; total: number }>`select count(*)::integer as total,
            count(*) filter(where state='settled')::integer as settled from symmy_integration.job_effects
            where job_id=${jobId}`.pipe(
              Effect.map((rows) => rows[0]?.total === expected && rows[0].settled === expected),
            ),
          { concurrency: 1 },
        ),
        (done) => done.every(Boolean),
        2400,
      ).pipe(
        Effect.tapError(() =>
          Effect.all([
            pageWorker.diagnostic.pipe(Effect.flatMap(Effect.logError)),
            logOwnerDiagnostics(shell.gatewayDiagnostics(), ownerDiagnostics),
          ]),
        ),
      );
      yield* pageWorker.child.kill();
      yield* pageWorker.child.exitCode;
      for (const pass of ['cold', 'warm']) {
        const started = yield* Clock.monotonicTimeNanos;
        const response = yield* client.get(`${shell.baseUrl}/api/symmy/v1/admin/customers?limit=50`, { headers });
        yield* logCustomerPageFailure({ pass, response, shell, started });
        expect(response.status).toBe(200);
        const page = yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(customerReadbackSchema)));
        expect(page).toMatchObject({ count: 50, limit: 50, offset: 0 });
        expect(page.customers).toHaveLength(50);
        expect(page.customers.map(({ sourceRecordId }) => sourceRecordId).toSorted()).toEqual(
          [recordId, reportedPerson.customerId, ...pageCustomers.map(({ customerId }) => customerId)].toSorted(),
        );
        expect(page.customers.every(({ party }) => party !== undefined)).toBe(true);
        yield* Effect.logInfo({
          elapsedSeconds: Number((yield* Clock.monotonicTimeNanos) - started) / 1e9,
          event: 'standing-source-full-page',
          items: 50,
          pass,
        });
      }
      yield* measurePartyReceiptCorrelation(admin, tenantId, legalEntityId, recordId, sourceIdentity);
      yield* verifyReadOnlyKey({
        ...publicInput,
        receivers: readerIdentities.receivers,
        workloads: readerIdentities.integration,
      });
      return yield* Effect.void;
    }
    const sourceBinding = admin`select source_occurrence_id,source_order
          from commerce_customer_context.customer_profile_source_bindings
          where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and issuer=${sourceIdentity.issuer}
          and namespace=${sourceIdentity.namespace} and record_type=${sourceIdentity.recordType} and record_id=${recordId}`.pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.Tuple([Schema.Struct({ source_occurrence_id: Schema.String, source_order: Schema.Number })]),
        ),
      ),
    );
    const [originalBinding] = yield* sourceBinding;
    expect(originalBinding.source_order).toBeGreaterThan(0);
    // The GET source id is the public customerId: sent back to POST it matches the same Party and profile.
    const roundTripJob = yield* submitFor(
      roundTripKey,
      customersBody({
        customerId: exportedCustomer.sourceRecordId,
        firstName: exportedCustomer.party.firstName ?? '',
        kind: 'PERSON',
        lastName: exportedCustomer.party.lastName ?? '',
      }),
    );
    yield* Effect.logInfo({ phase: 'customer-readback-controls-accepted' });
    const roundTripWorker = yield* startProductWorker(
      workerArtifact,
      { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: roundTripKey },
      moduleKey,
    );
    const roundTripEffects = yield* observeUntil(
      admin`select effect_id,effect_key,owner_invocation_id,owner_receipt,state from symmy_integration.job_effects where job_id=${roundTripJob.jobId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(effectSchema))),
      ),
      (rows) => rows.length === 3 && rows.every(({ state }) => state === 'settled'),
    ).pipe(
      Effect.tapError(() =>
        Effect.all([
          roundTripWorker.diagnostic.pipe(Effect.flatMap(Effect.logError)),
          shell.gatewayDiagnostics().pipe(Effect.flatMap(Effect.logError)),
          shell.issuerDiagnostics().pipe(Effect.flatMap(Effect.logError)),
          ...[...ownerDiagnostics].map(([appId, diagnostic]) =>
            diagnostic.pipe(Effect.flatMap((message) => Effect.logError({ appId, message }))),
          ),
        ]),
      ),
    );
    expect(roundTripEffects.every(({ owner_invocation_id }) => Option.isSome(owner_invocation_id))).toBe(true);
    const roundTripStatusResponse = yield* client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${roundTripJob.jobId}`, {
      headers,
    });
    expect(roundTripStatusResponse.status).toBe(200);
    expect(yield* roundTripStatusResponse.json).toMatchObject({ status: 'completed_all' });
    const [matched] = yield* tenantRows;
    // The same customer sent again matched its Party and profile: nothing was created a second time.
    expect(matched).toEqual({ parties: 1, profiles: 1 });
    const retainedNativeIds = [...completed, ...roundTripEffects].map((effect) =>
      Option.getOrThrow(effect.owner_invocation_id),
    );
    expect(new Set(retainedNativeIds).size).toBe(6);
    const [allWrites] = yield* ownerWrites;
    expect(allWrites).toEqual({ onboard: 2, party: 2, profile: 2 });
    const [binding] = yield* sourceBinding;
    // The source binding of the record moved to the newest observation, with a later order.
    expect(binding?.source_occurrence_id).toBe(roundTripSource.occurrenceId);
    expect(binding?.source_order).toBeGreaterThan(originalBinding.source_order);
    yield* roundTripWorker.child.kill();
    yield* roundTripWorker.child.exitCode;
    // A second customer, so that paging and search are exercised over more than one customer.
    const secondRecordId = 'INTERNAL_C14_SECOND_PERSON';
    const secondKey = 'INTERNAL_C14_CUSTOMER_SECOND';
    const secondContact = { preferred: true, type: 'EMAIL' as const, value: 'Grace.Hopper@Example.test' };
    const secondBody = customersBody({
      contacts: [secondContact],
      customerId: secondRecordId,
      firstName: 'Grace',
      kind: 'PERSON',
      lastName: 'Hopper',
    });
    const secondAccepted = yield* submitFor(secondKey, secondBody);
    const secondWorker = yield* startProductWorker(
      workerArtifact,
      { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: secondKey },
      moduleKey,
    );
    const secondEffects = yield* observeUntil(
      admin`select effect_id,effect_key,owner_invocation_id,owner_receipt,state from symmy_integration.job_effects where job_id=${secondAccepted.jobId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(effectSchema))),
      ),
      (rows) => rows.length === 4 && rows.every(({ state }) => state === 'settled'),
    ).pipe(
      Effect.tapError(() =>
        Effect.all([
          logCustomerJobIdentity(admin, secondAccepted.jobId),
          secondWorker.diagnostic.pipe(Effect.flatMap(Effect.logError)),
          shell.gatewayDiagnostics().pipe(Effect.flatMap(Effect.logError)),
          ...[...ownerDiagnostics].map(([appId, diagnostic]) =>
            diagnostic.pipe(Effect.flatMap((message) => Effect.logError({ appId, message }))),
          ),
        ]),
      ),
    );
    const secondPartyEffect = secondEffects.find(({ effect_key }) => effect_key === partyCreateEffectKey);
    const secondProfileEffect = secondEffects.find(({ effect_key }) => effect_key === 'retail-profile');
    assert.isOk(secondPartyEffect);
    assert.isOk(secondProfileEffect);
    const secondParty = yield* Schema.decodeUnknownEffect(partyReceiptSchema)(secondPartyEffect.owner_receipt);
    expect(secondEffects.every((effect) => Option.isSome(effect.owner_invocation_id))).toBe(true);
    expect(secondParty.partyRef.resourceId).not.toBe(partyReceipt.partyRef.resourceId);
    const { deliveryId: secondDeliveryId } = yield* readCustomerProfileCall(admin, {
      ...profileCall,
      effectId: secondProfileEffect.effect_id,
    });
    yield* observeUntil(
      admin<{
        status: string;
      }>`select status from core.outbox_deliveries where outbox_delivery_id=${secondDeliveryId}`,
      (rows) => rows.some(({ status }) => status === 'done'),
    );
    yield* searchTwoCustomers({ client, headers, recordId, secondRecordId, shell });
    const resend = yield* submitFor('INTERNAL_C14_SECOND_CONTACT_RESEND', secondBody);
    const resent = yield* observeUntil(
      admin`select effect_id,effect_key,owner_invocation_id,owner_receipt,state from symmy_integration.job_effects where job_id=${resend.jobId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(effectSchema))),
      ),
      (rows) => rows.length === 4 && rows.every((row) => row.state === 'settled'),
    ).pipe(
      Effect.tapError(() =>
        Effect.all([
          logCustomerJobIdentity(admin, resend.jobId),
          secondWorker.diagnostic.pipe(Effect.flatMap(Effect.logError)),
          logOwnerDiagnostics(shell.gatewayDiagnostics(), ownerDiagnostics),
        ]),
      ),
    );
    const resentContact = resent.find(({ effect_key }) => effect_key === 'contact-add');
    assert.isOk(resentContact !== undefined);
    const previousContact = secondEffects.find(({ effect_key }) => effect_key === 'contact-add');
    assert.isOk(previousContact !== undefined);
    expect(previousContact.owner_receipt).not.toBeNull();
    expect(resentContact.owner_receipt).toEqual(previousContact.owner_receipt);
    expect(resent.every((effect) => Option.isSome(effect.owner_invocation_id))).toBe(true);
    const resendStatusResponse = yield* client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${resend.jobId}`, { headers });
    expect(resendStatusResponse.status).toBe(200);
    const resendStatus = yield* resendStatusResponse.json.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureJobStatusSchema.members[2])),
    );
    expect(resendStatus).toMatchObject({ status: 'completed_all' });
    expect(resendStatus.items.flatMap(({ effects }) => effects).at(-1)?.status).toBe('accepted_no_change');
    expect((yield* tenantRows)[0]).toEqual({ parties: 2, profiles: 2 });
    const [contactCount] = yield* admin<{
      count: number;
    }>`select count(*)::integer as count from party.party_contact_points where tenant_id=${tenantId}`;
    assert.isOk(contactCount !== undefined);
    expect(contactCount.count).toBe(1);
    expect((yield* ownerWrites)[0]).toEqual({ onboard: 4, party: 4, profile: 4 });
    yield* secondWorker.child.kill();
    yield* secondWorker.child.exitCode;
    yield* Effect.logInfo({ phase: 'customer-roundtrip-and-search-accepted' });
    const admittedBeforeDisable = yield* submitFor(beforeDisableKey);
    expect(admittedBeforeDisable.jobId).not.toBe(accepted.jobId);
    yield* admin`update core.principals set status='disabled',disabled_at=current_timestamp where principal_id=${integration.principalId} and tenant_id=${tenantId}`;
    const disabledWorker = yield* startProductWorker(
      workerArtifact,
      { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_CUSTOMER_DISABLED_ORIGIN' },
      moduleKey,
    );
    yield* observeUntil(
      admin`select effect_id,effect_key,owner_invocation_id,owner_receipt,state from symmy_integration.job_effects where job_id=${admittedBeforeDisable.jobId}`.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(effectSchema))),
      ),
      (rows) => rows.some(({ state }) => state === 'blocked'),
    );
    const [afterDisable] = yield* admin<{ parties: number; profiles: number }>`select
          (select count(*)::integer from party.parties where tenant_id=${tenantId}) as parties,
          (select count(*)::integer from commerce_customer_context.customer_profiles where tenant_id=${tenantId}) as profiles`;
    expect(afterDisable).toEqual({ parties: 2, profiles: 2 });
    const [afterDisableWrites] = yield* admin<{
      count: number;
    }>`select count(*)::integer as count from core.action_invocations
          where tenant_id=${tenantId} and status='succeeded' and action_key in ('party.registry.create-parties-bulk','party.registry.onboard-counterparty-customers-bulk','commerce.customer-context.ensure-retail-customer-profiles-bulk')`;
    expect(afterDisableWrites?.count).toBe(12);
    yield* disabledWorker.child.kill();
    yield* disabledWorker.child.exitCode;
    yield* Effect.logInfo({ phase: 'customer-scenario-complete' });
    return yield* Effect.void;
  },
  Effect.scoped,
  Effect.tap(() => Effect.logInfo({ phase: 'customer-teardown-complete' })),
  Effect.provide(services),
);
