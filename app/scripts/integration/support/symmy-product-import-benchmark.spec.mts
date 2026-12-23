/**
 * Local benchmark of the AKROS product import through the real Shell, governed dispatch, Symmy job admission, the
 * durable worker and the real Catalog owner, after a real bootstrap provisioned a tenant on an isolated schema-only
 * database clone. It never touches a deployment.
 *
 * Knobs (environment): ONTOS_PRODUCT_BENCH_PRODUCTS (default 20000), ONTOS_PRODUCT_BENCH_BATCH_SIZE (16),
 * ONTOS_PRODUCT_BENCH_CONCURRENCY (2), ONTOS_PRODUCT_BENCH_POLL_MS (1000), ONTOS_PRODUCT_BENCH_LOG_MS (10000),
 * ONTOS_PRODUCT_BENCH_VARIANT_SKU (false), ONTOS_PRODUCT_BENCH_RUN_ID.
 */
import { randomUUID } from 'node:crypto';

import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { SymmyRouteSettingsSchema } from '@app/symmy-integration/actions/manage-symmy-routes';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Clock, Config, Duration, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpBody, HttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import {
  SymmyFixtureAdmissionSchema,
  SymmyFixtureJobStatusSchema,
} from '../../../apps/shell-super-app/api/symmy/contract.ts';
import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../database/identity-enrollment.ts';
import { symmyManagedRouteConfiguration } from '../../../verticals/symmy-integration/src/ops/symmy-route-templates.ts';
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
import { recordSymmyRetentionPolicies } from './symmy-route-data-fixture.mts';

const catalogApp = 'catalog' as const;
const symmyApp = 'symmy-integration' as const;
const catalogPrefix = '/catalog-api' as const;
const symmyPrefix = '/symmy-integration-api' as const;
const workerKey = 'integration.symmy.execute-symmy-job';
const catalogImport = 'commerce.catalog.symmy-product-import';
const catalogRead = 'commerce.catalog.symmy-product-read';
const variantSkuWorkload = 'commerce.catalog.symmy-variant-sku';
const unavailable = (message: string) => new SymmyC14ProductFixtureUnavailable({ message });

export const symmyProductImportServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

const seedProviderHuman = Effect.fn('SymmyProductImport.seedProviderHuman')(function* seedProviderHuman(
  admin: PgClient.PgClient,
  tenantId: string,
  providerUserId: string,
) {
  const principalId = randomUUID();
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name)
    values(${principalId},${tenantId},'human','active','AKROS product benchmark provider issuer')`;
  yield* admin`insert into core.principal_auth_bindings
      (principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values(${randomUUID()},${tenantId},${principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','user',${providerUserId},'active')`;
  return { principalId, tenantId };
});

const seedMachine = Effect.fn('SymmyProductImport.seedMachine')(function* seedMachine(
  admin: PgClient.PgClient,
  tenantId: string,
  kind: 'integration' | 'system',
  displayName: string,
) {
  const principalId = randomUUID();
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name,system_workload_key)
    values(${principalId},${tenantId},${kind},'active',${displayName}, ${kind === 'system' ? workerKey : null})`;
  return { principalId, tenantId };
});

const bindProviderKey = (
  admin: PgClient.PgClient,
  principal: { readonly principalId: string; readonly tenantId: string },
  providerKeyId: string,
) => admin`insert into core.principal_auth_bindings
    (principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
  values(${randomUUID()},${principal.tenantId},${principal.principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','api_key',${providerKeyId},'active')`;

interface BenchProduct {
  readonly identifier: { readonly type: 'erpId'; readonly value: string };
  readonly name: string;
  readonly variants: readonly {
    readonly identifier: { readonly type: 'variantId'; readonly value: string };
    readonly sku?: string;
  }[];
}

interface BenchBatch {
  readonly idempotencyKey: string;
  readonly products: readonly BenchProduct[];
}

interface BenchProgress {
  readonly deadDeliveries: number;
  readonly effectsFailed: number;
  readonly effectsSettled: number;
  readonly effectsTotal: number;
  readonly jobsDone: number;
  readonly jobsTotal: number;
  readonly pendingDeliveries: number;
  readonly products: number;
  readonly runningDeliveries: number;
}

const benchConfig = Config.all({
  admissionConcurrency: Config.Int('ONTOS_PRODUCT_BENCH_CONCURRENCY').pipe(Config.withDefault(2)),
  batchSize: Config.Int('ONTOS_PRODUCT_BENCH_BATCH_SIZE').pipe(Config.withDefault(16)),
  logEveryMs: Config.Int('ONTOS_PRODUCT_BENCH_LOG_MS').pipe(Config.withDefault(10_000)),
  pollMs: Config.Int('ONTOS_PRODUCT_BENCH_POLL_MS').pipe(Config.withDefault(1000)),
  runId: Config.String('ONTOS_PRODUCT_BENCH_RUN_ID').pipe(Config.withDefault('')),
  timeoutMs: Config.Int('ONTOS_PRODUCT_BENCH_TIMEOUT_MS').pipe(Config.withDefault(3 * 60 * 60 * 1000)),
  totalProducts: Config.Int('ONTOS_PRODUCT_BENCH_PRODUCTS').pipe(Config.withDefault(20_000)),
  variantSku: Config.Boolean('ONTOS_PRODUCT_BENCH_VARIANT_SKU').pipe(Config.withDefault(false)),
});

/** A variant SKU adds one plan item and one owner effect; the plan holds at most sixteen items. */
const effectiveBatchSize = (batchSize: number, variantSku: boolean) =>
  Math.max(1, Math.min(batchSize, variantSku ? 8 : 16));

const logLine = (line: string) =>
  Effect.sync(() => {
    process.stdout.write(`${line}\n`);
  });

const buildBenchBatches = (input: {
  readonly batchSize: number;
  readonly runId: string;
  readonly totalProducts: number;
  readonly variantSku: boolean;
}): readonly BenchBatch[] => {
  const { batchSize, runId, totalProducts, variantSku } = input;
  const size = effectiveBatchSize(batchSize, variantSku);
  const batches: BenchBatch[] = [];
  for (let index = 0; index < totalProducts; index += size) {
    const products: BenchProduct[] = [];
    for (let offset = 0; offset < size && index + offset < totalProducts; offset += 1) {
      const number = String(index + offset + 1).padStart(6, '0');
      const variant = variantSku
        ? {
            identifier: { type: 'variantId' as const, value: `SYMMY-PROD-${runId}-${number}-V` },
            sku: `SKU-${runId}-${number}`,
          }
        : { identifier: { type: 'variantId' as const, value: `SYMMY-PROD-${runId}-${number}-V` } };
      products.push({
        identifier: { type: 'erpId', value: `SYMMY-PROD-${runId}-${number}` },
        name: `SIMI Produkt ${number}`,
        variants: [variant],
      });
    }
    batches.push({
      idempotencyKey: `symmy-product-bench-${runId}-${String(index / size).padStart(6, '0')}`,
      products,
    });
  }
  return batches;
};

const EMPTY_PROGRESS: BenchProgress = Object.freeze({
  deadDeliveries: 0,
  effectsFailed: 0,
  effectsSettled: 0,
  effectsTotal: 0,
  jobsDone: 0,
  jobsTotal: 0,
  pendingDeliveries: 0,
  products: 0,
  runningDeliveries: 0,
});

const readBenchProgress = (admin: PgClient.PgClient, tenantId: string) => admin<BenchProgress>`select
    (select count(*) from symmy_integration.import_jobs j where j.tenant_id=${tenantId})::int as "jobsTotal",
    (select count(*) from symmy_integration.import_jobs j where j.tenant_id=${tenantId} and not exists (
      select 1 from symmy_integration.job_effects e
      where e.tenant_id=j.tenant_id and e.job_id=j.job_id and e.state <> 'settled'))::int as "jobsDone",
    (select count(*) from symmy_integration.job_effects e where e.tenant_id=${tenantId} and e.state='settled')::int as "effectsSettled",
    (select count(*) from symmy_integration.job_effects e where e.tenant_id=${tenantId})::int as "effectsTotal",
    (select count(*) from symmy_integration.job_effects e where e.tenant_id=${tenantId} and e.state='settled'
      and coalesce(e.outcome->>'status','') in ('denied','unsupported','unavailable'))::int as "effectsFailed",
    (select count(*) from catalog.products p where p.tenant_id=${tenantId})::int as products,
    (select count(*) from core.outbox_deliveries d where d.consumer_module_key='integration.symmy' and d.status='pending')::int as "pendingDeliveries",
    (select count(*) from core.outbox_deliveries d where d.consumer_module_key='integration.symmy' and d.status='running')::int as "runningDeliveries",
    (select count(*) from core.outbox_deliveries d where d.consumer_module_key='integration.symmy' and d.status='dead')::int as "deadDeliveries"`;

const benchOutcome = (input: {
  readonly acceptedJobs: number;
  readonly baselineProducts: number;
  readonly deadlineMillis: number;
  readonly nowMillis: number;
  readonly progress: BenchProgress;
  readonly totalProducts: number;
}): 'complete' | 'dead' | 'running' | 'timeout' => {
  const { acceptedJobs, baselineProducts, deadlineMillis, nowMillis, progress, totalProducts } = input;
  if (
    progress.jobsTotal >= acceptedJobs &&
    progress.jobsDone === progress.jobsTotal &&
    progress.products - baselineProducts >= totalProducts
  ) {
    return 'complete';
  }
  if (progress.deadDeliveries > 0 && progress.pendingDeliveries === 0 && progress.runningDeliveries === 0) {
    return 'dead';
  }
  return nowMillis >= deadlineMillis ? 'timeout' : 'running';
};

export const runSymmyProductImportBenchmark = Effect.fn('SymmyProductImport.benchmark')(function* benchmark() {
  const benchmarkStartedAt = yield* Clock.currentTimeMillis;
  const config = yield* benchConfig;
  const runId = config.runId.length > 0 ? config.runId : `p${benchmarkStartedAt.toString(36)}`;
  const ports = yield* nativePorts([catalogApp, symmyApp]);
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
    additionalRelaySources: [{ sourceAppId: catalogApp }],
    ownedDatabase: isolated,
    productionGate: true,
    relaySource: { sourceAppId: symmyApp },
    snapshotJson: yield* encodeProductComposition(snapshot),
  });

  const seed = Effect.fn('SymmyProductImport.seed')(function* seedTenant() {
    const tenantId = randomUUID();
    const legalEntityId = randomUUID();
    const tenantSlug = ['akros-product-bench', tenantId].join('-');
    yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale)
      values(${tenantId},'AKROS product import benchmark',${tenantSlug},'active','cs')`;
    yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status)
      values(${legalEntityId},${tenantId},'AKROS product benchmark company','CZ','AKROS_PRODUCT_BENCH','active')`;
    const human = yield* seedProviderHuman(admin, tenantId, shell.providerUserId);
    const integration = yield* seedMachine(admin, tenantId, 'integration', 'AKROS product benchmark Symmy integration');
    const system = yield* seedMachine(admin, tenantId, 'system', 'AKROS product benchmark Symmy worker');
    for (const module of snapshot.composition.modules) {
      yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state)
        values(${tenantId},${module.moduleId},'active')`;
    }
    yield* provisionFixtureStaffSearch({
      principalId: system.principalId,
      runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
      snapshot,
      tenantId,
    });
    const spiceEnvironment = yield* Config.all({
      SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
      SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
      SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
    });
    yield* grantTestTenantRoleAccess({
      adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
      holders: [
        {
          capabilityKeys: [
            'commerce.catalog.product.create',
            'commerce.catalog.sku.assign',
            'commerce.catalog.product-localized-facts.set',
          ],
          principalId: human.principalId,
        },
      ],
      legalEntityIds: [legalEntityId],
      spiceDb: yield* liveFixtureSpiceDb(spiceEnvironment),
      tenantId,
      writerConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
    });
    for (const [principalId, workload] of [
      [integration.principalId, 'integration.symmy-admit'],
      [integration.principalId, 'integration.symmy-poll'],
      [integration.principalId, catalogImport],
      [integration.principalId, catalogRead],
      [integration.principalId, variantSkuWorkload],
      [system.principalId, workerKey],
      [system.principalId, catalogImport],
      [system.principalId, catalogRead],
      [system.principalId, variantSkuWorkload],
    ] as const) {
      const bindingId = randomUUID();
      yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status)
        values(${bindingId},${randomUUID()},${tenantId},${principalId},${workload},'active')`;
      yield* admin`insert into core.access_workload_company_bindings(company_binding_id,incarnation,tenant_id,workload_binding_id,legal_entity_id,status)
        values(${randomUUID()},${randomUUID()},${tenantId},${bindingId},${legalEntityId},'active')`;
    }
    const key = yield* shell.issueFixtureProviderKey({ ...integration, issuerPrincipalId: human.principalId });
    yield* bindProviderKey(admin, integration, key.providerKeyId);
    yield* key.acknowledgeBinding;
    const symmyKey = yield* shell.provisionRelaySource();
    const catalogKey = (yield* shell.provisionModuleSource(catalogApp)).secret;
    const routeId = randomUUID();
    const routeSettings = yield* Schema.decodeUnknownEffect(SymmyRouteSettingsSchema)({
      retentionDays: 30,
      source: { issuerId: 'symmy-akros', sourceNamespace: 'akros-erp' },
    });
    const routeConfiguration = symmyManagedRouteConfiguration(
      { legalEntityId, principalId: integration.principalId, tenantId },
      'productsBatch',
      routeSettings,
    );
    const lifecyclePolicy = { policyId: 'AKROS_PRODUCT_BENCH_RETENTION', revision: 'v1' };
    const json = Schema.encodeSync(Schema.fromJsonString(Schema.Json));
    yield* admin`insert into symmy_integration.job_routes
        (route_id,tenant_id,principal_id,legal_entity_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision,lifecycle_policy)
      values(${routeId},${tenantId},${integration.principalId},${legalEntityId},true,array['INTERNAL_C14'],
        ${admin.json(routeConfiguration)}::jsonb,'v1','productsBatch','v1',
        ${json(lifecyclePolicy)}::jsonb)`;
    yield* recordSymmyRetentionPolicies(admin, [
      {
        ...lifecyclePolicy,
        governanceLegalEntityId: legalEntityId,
        retentionMs: Duration.toMillis(Duration.days(30)),
        routeId,
        targetLegalEntityId: legalEntityId,
        tenantId,
      },
    ]);
    return { catalogKey, key, legalEntityId, symmyKey: symmyKey.secret, tenantId };
  });

  const startActors = Effect.fn('SymmyProductImport.startActors')(function* startActors(input: {
    readonly catalogKey: Redacted.Redacted;
    readonly symmyKey: Redacted.Redacted;
  }) {
    const environment = {
      APP_ENV_PATH: '/dev/null',
      DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
      DATABASE_URL: isolated.connections.runtime.connectionString,
      ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
      ONTOS_C14_TRACE_PROBLEMS: 'true',
      ONTOS_GATEWAY_ISSUER: shell.issuer,
      ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
      ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
    };
    const catalogContract = contracts.find(({ deployment }) => deployment.appId === catalogApp);
    const symmyContract = contracts.find(({ deployment }) => deployment.appId === symmyApp);
    if (catalogContract === undefined || symmyContract === undefined) {
      return yield* unavailable('The Catalog or Symmy contract is missing');
    }
    const catalogPort = ports.get(catalogApp);
    const symmyPort = ports.get(symmyApp);
    if (catalogPort === undefined || symmyPort === undefined) {
      return yield* unavailable('The Catalog or Symmy port is missing');
    }
    const catalogReceiver = yield* startProductOwner({
      artifacts: yield* buildProductOwner(catalogContract),
      contract: catalogContract,
      environment,
      moduleKey: input.catalogKey,
      port: catalogPort,
      prefix: catalogPrefix,
    });
    const symmyReceiver = yield* startProductOwner({
      artifacts: yield* buildProductOwner(symmyContract),
      contract: symmyContract,
      environment,
      moduleKey: input.symmyKey,
      port: symmyPort,
      prefix: symmyPrefix,
    });
    yield* startProductWorker(
      yield* buildProductWorker(symmyContract),
      { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'AKROS_PRODUCT_BENCH_WORKER' },
      input.symmyKey,
    );
    return { catalogReceiver, symmyReceiver };
  });

  const seeded = yield* seed();
  const { catalogReceiver, symmyReceiver } = yield* startActors({
    catalogKey: seeded.catalogKey,
    symmyKey: seeded.symmyKey,
  });
  const { tenantId } = seeded;
  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(seeded.key.secret) };
  const submit = Effect.fn('SymmyProductImport.submit')(function* submit(batch: BenchBatch) {
    const response = yield* client.post(`${shell.baseUrl}/api/symmy/v1/products/batch`, {
      body: yield* HttpBody.json({ products: batch.products }),
      headers: { ...headers, 'idempotency-key': batch.idempotencyKey },
    });
    if (response.status !== 202) {
      return yield* unavailable(
        `${batch.idempotencyKey} was answered ${response.status}: ${(yield* response.text).slice(-2000)}; catalog: ${yield* catalogReceiver.diagnostic}; symmy: ${yield* symmyReceiver.diagnostic}`,
      );
    }
    return (yield* response.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureAdmissionSchema)))).jobId;
  });
  const jobStatus = (jobId: string) =>
    client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${jobId}`, { headers }).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureJobStatusSchema)),
    );

  const { admissionConcurrency, batchSize, logEveryMs, pollMs, timeoutMs, totalProducts, variantSku } = config;
  const size = effectiveBatchSize(batchSize, variantSku);
  const batches = buildBenchBatches({ batchSize, runId, totalProducts, variantSku });
  const [baselineRow] = yield* admin<{ readonly n: number }>`select count(*)::int as n from catalog.products
    where tenant_id=${tenantId}`;
  const baselineProducts = baselineRow?.n ?? 0;
  const setupSec = (((yield* Clock.currentTimeMillis) - benchmarkStartedAt) / 1000).toFixed(3);
  yield* logLine(
    `PRODUCT_BENCH_START ${JSON.stringify({ admissionConcurrency, baselineProducts, batches: batches.length, batchSize: size, runId, setupSec: Number(setupSec), totalProducts, variantSku })}`,
  );
  const startedAt = yield* Clock.currentTimeMillis;
  const accepted = yield* Effect.forEach(batches, submit, { concurrency: admissionConcurrency });
  const admittedAt = yield* Clock.currentTimeMillis;
  const admissionSec = Number(((admittedAt - startedAt) / 1000).toFixed(3));
  yield* logLine(`PRODUCT_BENCH_ADMITTED ${JSON.stringify({ acceptedJobs: accepted.length, admissionSec, runId })}`);

  const drain = Effect.fn('SymmyProductImport.drain')(function* drainBench() {
    let lastLogAt = 0;
    let progress = EMPTY_PROGRESS;
    let timedOut = false;
    let drained = false;
    while (!drained) {
      const [row] = yield* readBenchProgress(admin, tenantId);
      if (row !== undefined) {
        progress = row;
      }
      const nowMillis = yield* Clock.currentTimeMillis;
      if (nowMillis - lastLogAt >= logEveryMs) {
        yield* logLine(
          `PRODUCT_BENCH_PROGRESS ${JSON.stringify({ elapsedSec: Number(((nowMillis - startedAt) / 1000).toFixed(1)), runId, ...progress })}`,
        );
        lastLogAt = nowMillis;
      }
      const outcome = benchOutcome({
        acceptedJobs: accepted.length,
        baselineProducts,
        deadlineMillis: startedAt + timeoutMs,
        nowMillis,
        progress,
        totalProducts,
      });
      timedOut ||= outcome === 'timeout';
      if (outcome === 'complete' || outcome === 'running') {
        drained = outcome === 'complete';
      } else {
        yield* logLine(
          `PRODUCT_BENCH_${outcome === 'dead' ? 'DEAD_DELIVERY' : 'TIMEOUT'} ${JSON.stringify({ runId, ...progress })}`,
        );
        drained = true;
      }
      if (!drained) {
        yield* Effect.sleep(Duration.millis(pollMs));
      }
    }
    return { drainedAt: yield* Clock.currentTimeMillis, progress, timedOut };
  });
  const { drainedAt, progress, timedOut } = yield* drain();
  const outcomeCounts = yield* admin<{ readonly count: number; readonly status: string }>`
    select coalesce(outcome->>'status','(none)') as status, count(*)::int as count
    from symmy_integration.job_effects where tenant_id=${tenantId} and state='settled' group by 1 order by 2 desc limit 20`;
  const [firstJobId] = accepted;
  const lastJobId = accepted.at(-1);
  const firstJob = firstJobId === undefined ? undefined : yield* jobStatus(firstJobId);
  const lastJob = lastJobId === undefined ? undefined : yield* jobStatus(lastJobId);
  const wallSec = Number(((drainedAt - startedAt) / 1000).toFixed(3));
  const summary = {
    acceptedJobs: accepted.length,
    admissionSec,
    baselineProducts,
    batchSize: size,
    deadDeliveries: progress.deadDeliveries,
    drainAfterAdmissionSec: Number(((drainedAt - admittedAt) / 1000).toFixed(3)),
    effectsFailed: progress.effectsFailed,
    effectsSettled: progress.effectsSettled,
    effectsTotal: progress.effectsTotal,
    finalProducts: progress.products,
    firstJobStatus: firstJob?.status,
    importedProducts: progress.products - baselineProducts,
    jobsDone: progress.jobsDone,
    jobsTotal: progress.jobsTotal,
    lastJobStatus: lastJob?.status,
    outcomeCounts,
    pendingDeliveries: progress.pendingDeliveries,
    productsPerSec: wallSec > 0 ? Number((totalProducts / wallSec).toFixed(2)) : null,
    requestedJobs: batches.length,
    runId,
    runningDeliveries: progress.runningDeliveries,
    setupSec: Number(setupSec),
    timedOut,
    totalProducts,
    variantSku,
    wallSec,
  };
  yield* logLine(`PRODUCT_BENCH_RESULT ${JSON.stringify(summary)}`);
  const complete =
    !timedOut &&
    accepted.length === batches.length &&
    progress.jobsDone === progress.jobsTotal &&
    progress.products - baselineProducts >= totalProducts &&
    progress.effectsFailed === 0;
  if (!complete) {
    return yield* unavailable(
      `product benchmark validation failed; catalog: ${yield* catalogReceiver.diagnostic}; symmy: ${yield* symmyReceiver.diagnostic}`,
    );
  }
  return yield* Effect.void;
});
