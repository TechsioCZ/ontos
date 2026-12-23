/**
 * Local benchmark of the whole AKROS customer import, end to end: the Shell's Symmy ingress, governed dispatch, the
 * owner job admission with its Privacy intake, the job worker and the Party, Customer Context and Privacy owners,
 * each a real process, after the REAL boot bootstrap (`bootstrapSymmyDemoCustomerAuthority('apply')`, self-check
 * included) provisioned the environment. The fixture runs on an isolated schema-only database clone and its own
 * loopback ports; it never touches a deployment.
 *
 * Knobs (environment): ONTOS_BENCH_CUSTOMERS (default 50000), ONTOS_BENCH_BATCH_SIZE (16), ONTOS_BENCH_CONCURRENCY (8),
 * ONTOS_BENCH_POLL_MS (1000), ONTOS_BENCH_LOG_MS (10000), ONTOS_BENCH_TIMEOUT_MS (10800000), ONTOS_BENCH_RUN_ID.
 */
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { expect } from 'effect-rstest';
import { Clock, Config, ConfigProvider, Duration, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpBody, HttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import {
  SymmyFixtureAdmissionSchema,
  SymmyFixtureJobStatusSchema,
} from '../../../apps/shell-super-app/api/symmy/contract.ts';
import { SymmyCustomersResponseSchema } from '../../../apps/shell-super-app/api/symmy/customers-public-contract.ts';
import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../database/identity-enrollment.ts';
import {
  bootstrapSymmyDemoCustomerAuthority,
  SYMMY_DEMO_CUSTOMER_COMPANY,
  SYMMY_DEMO_CUSTOMER_TENANT,
  SYMMY_DEMO_GROUPS_ROUTE,
  SYMMY_DEMO_GROUPS_SOURCE_ROUTE,
  SymmyDemoCustomerAuthorityLive,
} from '../../demo/symmy-demo-customer-authority.mts';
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
import {
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  nativePorts,
  productComposition,
  startProductOwner,
  startProductWorker,
  SymmyC14ProductFixtureUnavailable,
} from './symmy-c14-product-runtime.mts';

const tenantId = SYMMY_DEMO_CUSTOMER_TENANT;
const legalEntityId = SYMMY_DEMO_CUSTOMER_COMPANY;
const symmyAppId = 'symmy-integration';
const ownerAppIds = ['party-registry', 'commerce-customer-context', 'privacy'] as const;
const workerKey = 'integration.symmy.execute-symmy-job';
const revision = 'v1';
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });
export const symmyCustomerImportServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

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
  // The normal release publishes these holders; the Symmy job worker's own binding is its system enrollment.
  const bind = Effect.fn('SymmyCustomerImport.bind')(function* bind(principalId: string, workloadKey: string) {
    const bindingId = yield* uuid;
    const incarnation = yield* uuid;
    yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
      values(${bindingId},${incarnation},${tenantId},${principalId},${workloadKey},'active')`;
  });
  yield* bind(workerId, workerKey);
  for (const workloadKey of [
    'commerce.customer-context.source-read',
    'commerce.customer-context.source-write',
    'pricing.price-group-catalog.source-read',
  ]) {
    const holder = yield* uuid;
    yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
      values(${holder},${tenantId},'system','active',${workloadKey}, ${workloadKey})`;
    yield* bind(holder, workloadKey);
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
          issuerId: 'symmy-akros',
          sourceNamespace: 'akros-erp',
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
  return { integration, ownerId };
});

const runBootstrap = (connections: { readonly admin: string; readonly runtime: string }) =>
  bootstrapSymmyDemoCustomerAuthority('apply').pipe(
    Effect.provide(SymmyDemoCustomerAuthorityLive),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          DATABASE_ADMIN_URL: connections.admin,
          DATABASE_URL: connections.runtime,
          ULTRAMODERN_DEPLOYMENT_ENVIRONMENT: 'stage',
        }),
      ),
    ),
  );

interface BenchCustomer {
  readonly customerId: string;
  readonly firstName: string;
  readonly kind: string;
  readonly lastName: string;
}

interface BenchBatch {
  readonly customers: readonly BenchCustomer[];
  readonly idempotencyKey: string;
}

interface BenchProgress {
  readonly counterparties: number;
  readonly deadDeliveries: number;
  readonly effectsFailed: number;
  readonly effectsSettled: number;
  readonly effectsTotal: number;
  readonly jobsDone: number;
  readonly jobsTotal: number;
  readonly pendingDeliveries: number;
  readonly runningDeliveries: number;
}

const benchConfig = Config.all({
  admissionConcurrency: Config.Int('ONTOS_BENCH_CONCURRENCY').pipe(Config.withDefault(8)),
  batchSize: Config.Int('ONTOS_BENCH_BATCH_SIZE').pipe(Config.withDefault(16)),
  logEveryMs: Config.Int('ONTOS_BENCH_LOG_MS').pipe(Config.withDefault(10_000)),
  pollMs: Config.Int('ONTOS_BENCH_POLL_MS').pipe(Config.withDefault(1000)),
  runId: Config.String('ONTOS_BENCH_RUN_ID').pipe(Config.withDefault('')),
  timeoutMs: Config.Int('ONTOS_BENCH_TIMEOUT_MS').pipe(Config.withDefault(3 * 60 * 60 * 1000)),
  totalCustomers: Config.Int('ONTOS_BENCH_CUSTOMERS').pipe(Config.withDefault(50_000)),
});

const logLine = (line: string) =>
  Effect.sync(() => {
    process.stdout.write(`${line}\n`);
  });

const buildBenchBatches = (input: {
  readonly batchSize: number;
  readonly runId: string;
  readonly totalCustomers: number;
}): readonly BenchBatch[] => {
  const { batchSize, runId, totalCustomers } = input;
  const batches: BenchBatch[] = [];
  for (let index = 0; index < totalCustomers; index += batchSize) {
    const customers: BenchCustomer[] = [];
    for (let offset = 0; offset < batchSize && index + offset < totalCustomers; offset += 1) {
      const number = String(index + offset + 1).padStart(6, '0');
      customers.push({
        customerId: `SYMMY-BENCH-${runId}-${number}`,
        firstName: 'Simi',
        kind: 'PERSON',
        lastName: `Zákazník ${number}`,
      });
    }
    batches.push({
      customers,
      idempotencyKey: `symmy-bench-${runId}-${String(index / batchSize).padStart(6, '0')}`,
    });
  }
  return batches;
};

const readBenchProgress = (admin: PgClient.PgClient) => admin<BenchProgress>`select
    (select count(*) from symmy_integration.import_jobs j where j.tenant_id=${tenantId})::int as "jobsTotal",
    (select count(*) from symmy_integration.import_jobs j where j.tenant_id=${tenantId} and not exists (
      select 1 from symmy_integration.job_effects e
      where e.tenant_id=j.tenant_id and e.job_id=j.job_id and e.state <> 'settled'))::int as "jobsDone",
    (select count(*) from symmy_integration.job_effects e where e.tenant_id=${tenantId} and e.state='settled')::int as "effectsSettled",
    (select count(*) from symmy_integration.job_effects e where e.tenant_id=${tenantId})::int as "effectsTotal",
    (select count(*) from symmy_integration.job_effects e where e.tenant_id=${tenantId} and e.state='settled'
      and coalesce(e.outcome->>'status','') in ('denied','unsupported','unavailable'))::int as "effectsFailed",
    (select count(*) from party.counterparties c where c.tenant_id=${tenantId} and c.legal_entity_id=${legalEntityId})::int as counterparties,
    (select count(*) from core.outbox_deliveries d where d.consumer_module_key='integration.symmy' and d.status='pending')::int as "pendingDeliveries",
    (select count(*) from core.outbox_deliveries d where d.consumer_module_key='integration.symmy' and d.status='running')::int as "runningDeliveries",
    (select count(*) from core.outbox_deliveries d where d.consumer_module_key='integration.symmy' and d.status='dead')::int as "deadDeliveries"`;

const EMPTY_PROGRESS: BenchProgress = Object.freeze({
  counterparties: 0,
  deadDeliveries: 0,
  effectsFailed: 0,
  effectsSettled: 0,
  effectsTotal: 0,
  jobsDone: 0,
  jobsTotal: 0,
  pendingDeliveries: 0,
  runningDeliveries: 0,
});

const BenchOutcomeSchema = Schema.Literals(['complete', 'dead', 'running', 'timeout']);
type BenchOutcome = typeof BenchOutcomeSchema.Type;

const benchOutcome = (input: {
  readonly acceptedJobs: number;
  readonly baselineCustomers: number;
  readonly deadlineMillis: number;
  readonly nowMillis: number;
  readonly progress: BenchProgress;
  readonly totalCustomers: number;
}): BenchOutcome => {
  const { acceptedJobs, baselineCustomers, deadlineMillis, nowMillis, progress, totalCustomers } = input;
  if (
    progress.jobsTotal >= acceptedJobs &&
    progress.jobsDone === progress.jobsTotal &&
    progress.counterparties - baselineCustomers >= totalCustomers
  ) {
    return 'complete';
  }
  if (progress.deadDeliveries > 0 && progress.pendingDeliveries === 0 && progress.runningDeliveries === 0) {
    return 'dead';
  }
  return nowMillis >= deadlineMillis ? 'timeout' : 'running';
};

const recordBenchOutcome = Effect.fn('SymmyCustomerImport.recordOutcome')(function* recordOutcome(input: {
  readonly outcome: BenchOutcome;
  readonly progress: BenchProgress;
  readonly runId: string;
}) {
  const { outcome, progress, runId } = input;
  if (outcome === 'complete' || outcome === 'running') {
    return outcome !== 'running';
  }
  yield* logLine(
    `${outcome === 'dead' ? 'BENCH_DEAD_DELIVERY' : 'BENCH_TIMEOUT'} ${JSON.stringify({ runId, ...progress })}`,
  );
  return true;
});

const drainBench = Effect.fn('SymmyCustomerImport.drain')(function* drain(input: {
  readonly acceptedJobs: number;
  readonly admin: PgClient.PgClient;
  readonly baselineCustomers: number;
  readonly deadlineMillis: number;
  readonly logEveryMs: number;
  readonly pollMs: number;
  readonly runId: string;
  readonly startedAtMillis: number;
  readonly totalCustomers: number;
}) {
  const {
    acceptedJobs,
    admin,
    baselineCustomers,
    deadlineMillis,
    logEveryMs,
    pollMs,
    runId,
    startedAtMillis,
    totalCustomers,
  } = input;
  let lastLogAt = 0;
  let progress = EMPTY_PROGRESS;
  let timedOut = false;
  let drained = false;
  while (!drained) {
    const [row] = yield* readBenchProgress(admin);
    if (row !== undefined) {
      progress = row;
    }
    const nowMillis = yield* Clock.currentTimeMillis;
    if (nowMillis - lastLogAt >= logEveryMs) {
      yield* logLine(
        `BENCH_PROGRESS ${JSON.stringify({ elapsedSec: Number(((nowMillis - startedAtMillis) / 1000).toFixed(1)), runId, ...progress })}`,
      );
      lastLogAt = nowMillis;
    }
    const outcome = benchOutcome({
      acceptedJobs,
      baselineCustomers,
      deadlineMillis,
      nowMillis,
      progress,
      totalCustomers,
    });
    timedOut ||= outcome === 'timeout';
    drained = yield* recordBenchOutcome({ outcome, progress, runId });
    if (!drained) {
      yield* Effect.sleep(Duration.millis(pollMs));
    }
  }
  return { progress, timedOut };
});

const readAdminReadback = Effect.fn('SymmyCustomerImport.readback')(function* readback(input: {
  readonly baseUrl: string;
  readonly headers: Readonly<Record<string, string>>;
}) {
  const client = yield* HttpClient.HttpClient;
  return yield* client.get(`${input.baseUrl}/api/symmy/v1/admin/customers?limit=50`, { headers: input.headers }).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(Schema.decodeUnknownEffect(SymmyCustomersResponseSchema)),
  );
});

export const runSymmyCustomerImportBenchmark = Effect.fn('SymmyCustomerImport.benchmark')(function* benchmark() {
  const benchmarkStartedAt = yield* Clock.currentTimeMillis;
  const config = yield* benchConfig;
  const runId = config.runId.length > 0 ? config.runId : `b${benchmarkStartedAt.toString(36)}`;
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
  const shell = yield* makeApiKeyGatewayNativeFixture({
    additionalRelaySources: ownerAppIds.map((sourceAppId) => ({ sourceAppId })),
    ownedDatabase: isolated,
    productionGate: true,
    relaySource: { sourceAppId: symmyAppId },
    requestDeadlineSeconds: 60,
    snapshotJson: yield* encodeProductComposition(snapshot),
  });
  const { integration } = yield* seedDeployment(admin, shell, {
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

  const connections = {
    admin: isolated.connections.admin.connectionString,
    runtime: isolated.connections.runtime.connectionString,
  };
  const first = yield* runBootstrap(connections);
  const second = yield* runBootstrap(connections);
  expect(second.privacyAuthority).toEqual({
    authorizationId: first.privacyAuthority.authorizationId,
    outcome: 'verified',
  });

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
    privacy: '/privacy-api',
    'symmy-integration': '/symmy-integration-api',
  } as const;
  const ownerDiagnostics = new Map<string, Effect.Effect<string>>();
  const symmy = contracts.find(({ deployment }) => deployment.appId === symmyAppId);
  const symmyKey = moduleKeys.get(symmyAppId);
  if (symmy === undefined || symmyKey === undefined) {
    return yield* unavailable('The Symmy contract or module key is missing');
  }
  const [, workerArtifact] = yield* Effect.all(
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
            environment,
            moduleKey: moduleKeys.get(appId),
            port,
            prefix: prefixes[appId],
          });
          ownerDiagnostics.set(appId, receiver.diagnostic);
          return yield* Effect.void;
        }),
        { concurrency: 2, discard: true },
      ),
      buildProductWorker(symmy),
    ],
    { concurrency: 2 },
  );
  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(key.secret) };
  const diagnostics = Effect.all([
    collectFixtureDiagnostics(ownerDiagnostics).pipe(Effect.flatMap(encodeFixtureOwnerDiagnostics)),
    describeFixtureDiagnostics(shell.gatewayDiagnostics()),
  ]).pipe(Effect.map(([owners, gateway]) => `owners: ${owners}; gateway: ${gateway}`));
  const submit = Effect.fn('SymmyCustomerImport.submit')(function* submit(
    customer: { readonly customerId: string },
    idempotencyKey: string,
    batch: readonly unknown[] = [customer],
  ) {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const response = yield* client.post(`${shell.baseUrl}/api/symmy/v1/customers/batch`, {
        body: yield* HttpBody.json({ customers: batch }),
        headers: { ...headers, 'idempotency-key': idempotencyKey },
      });
      if (response.status === 202) {
        return (yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureAdmissionSchema))))
          .jobId;
      }
      const body = yield* response.text;
      const problem = fixtureDiagnosticTail(body);
      if (response.status === 503 && body.includes('"retryable":true') && attempt < maxAttempts) {
        yield* Effect.sleep(Duration.millis(250 * 2 ** (attempt - 1)));
        continue;
      }
      return yield* unavailable(
        `${customer.customerId} was answered ${String(response.status)}: ${problem}; ${yield* diagnostics}`,
      );
    }
    return yield* unavailable(`${customer.customerId} admission exceeded ${String(maxAttempts)} attempts`);
  });
  const jobStatus = (jobId: string) =>
    client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${jobId}`, { headers }).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureJobStatusSchema)),
    );

  yield* startProductWorker(
    workerArtifact,
    { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'AKROS_FULL_PATH_WORKER' },
    symmyKey,
  );
  const { admissionConcurrency, batchSize, logEveryMs, pollMs, timeoutMs, totalCustomers } = config;
  const batches = buildBenchBatches({ batchSize, runId, totalCustomers });
  const [baselineRow] = yield* admin<{ readonly n: number }>`select count(*)::int as n from party.counterparties
    where tenant_id=${tenantId} and legal_entity_id=${legalEntityId}`;
  const baselineCustomers = baselineRow?.n ?? 0;

  const setupSec = Number((((yield* Clock.currentTimeMillis) - benchmarkStartedAt) / 1000).toFixed(3));
  yield* logLine(
    `BENCH_START ${JSON.stringify({ admissionConcurrency, baselineCustomers, batches: batches.length, batchSize, runId, setupSec, totalCustomers })}`,
  );

  const startedAt = yield* Clock.currentTimeMillis;
  const accepted = yield* Effect.forEach(
    batches,
    (batch) => {
      const [lead] = batch.customers;
      if (lead === undefined) {
        return Effect.fail(unavailable('A benchmark batch held no customer'));
      }
      return submit(lead, batch.idempotencyKey, batch.customers);
    },
    { concurrency: admissionConcurrency },
  );
  const admittedAt = yield* Clock.currentTimeMillis;
  const admissionSec = Number(((admittedAt - startedAt) / 1000).toFixed(3));
  yield* logLine(`BENCH_ADMITTED ${JSON.stringify({ acceptedJobs: accepted.length, admissionSec, runId })}`);

  const { progress: finalProgress, timedOut } = yield* drainBench({
    acceptedJobs: accepted.length,
    admin,
    baselineCustomers,
    deadlineMillis: startedAt + timeoutMs,
    logEveryMs,
    pollMs,
    runId,
    startedAtMillis: startedAt,
    totalCustomers,
  });
  const drainedAt = yield* Clock.currentTimeMillis;
  const effectStates = yield* admin<{
    readonly count: number;
    readonly state: string;
  }>`select state, count(*)::int as count
    from symmy_integration.job_effects where tenant_id=${tenantId} group by state order by state`;
  const outcomeCounts = yield* admin<{
    readonly count: number;
    readonly status: string;
  }>`select coalesce(outcome->>'status','(none)') as status, count(*)::int as count
    from symmy_integration.job_effects where tenant_id=${tenantId} and state='settled' group by 1 order by 2 desc limit 20`;
  const [firstJobId] = accepted;
  const lastJobId = accepted.at(-1);
  const firstJob = firstJobId === undefined ? undefined : yield* jobStatus(firstJobId);
  const lastJob = lastJobId === undefined ? undefined : yield* jobStatus(lastJobId);
  const readback = yield* readAdminReadback({ baseUrl: shell.baseUrl, headers });
  const wallSec = Number(((drainedAt - startedAt) / 1000).toFixed(3));
  const drainAfterAdmissionSec = Number(((drainedAt - admittedAt) / 1000).toFixed(3));
  const summary = {
    acceptedJobs: accepted.length,
    admissionSec,
    apiReadbackCount: readback.count,
    baselineCustomers,
    batchSize,
    customersPerSec: wallSec > 0 ? Number((totalCustomers / wallSec).toFixed(2)) : null,
    deadDeliveries: finalProgress.deadDeliveries,
    drainAfterAdmissionSec,
    effectsFailed: finalProgress.effectsFailed,
    effectsSettled: finalProgress.effectsSettled,
    effectStates,
    effectsTotal: finalProgress.effectsTotal,
    finalCustomers: finalProgress.counterparties,
    firstJobStatus: firstJob?.status,
    importedCustomers: finalProgress.counterparties - baselineCustomers,
    jobsDone: finalProgress.jobsDone,
    jobsTotal: finalProgress.jobsTotal,
    lastJobStatus: lastJob?.status,
    outcomeCounts,
    pendingDeliveries: finalProgress.pendingDeliveries,
    requestedJobs: batches.length,
    runId,
    runningDeliveries: finalProgress.runningDeliveries,
    setupSec,
    timedOut,
    totalCustomers,
    wallSec,
  };
  yield* logLine(`BENCH_RESULT ${JSON.stringify(summary)}`);
  const complete =
    !timedOut &&
    accepted.length === batches.length &&
    finalProgress.jobsDone === finalProgress.jobsTotal &&
    finalProgress.counterparties - baselineCustomers >= totalCustomers &&
    finalProgress.effectsFailed === 0 &&
    readback.count >= totalCustomers;
  if (!complete) {
    return yield* unavailable('benchmark validation failed');
  }
  return yield* Effect.void;
});
