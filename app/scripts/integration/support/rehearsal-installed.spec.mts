// Run only in the pinned installation. Seed the same access grants and route as the AKROS product benchmark.
import { NodeRuntime } from '@effect/platform-node';
import { ChildProcess } from 'effect/process';
import { SecureRandom } from 'effect/crypto';
import { makeCoreDatabase, DATABASE_POOLS } from '../../../packages/core-runtime/src/db/client.ts';
import { lockApplicationCompositionAuthority } from '../../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { makeOutboxRepository } from '../../../packages/core-runtime/src/outbox/repository.ts';
import { nativeHttpScenario } from './native-http-platform.mts';
import { randomUUID } from 'node:crypto';

import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { grantTestTenantRoleAccess, liveFixtureSpiceDb } from '@app/core-runtime/testing/tenant-access';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { SymmyRouteSettingsSchema } from '@app/symmy-integration/actions/manage-symmy-routes';

import { PgClient } from '@effect/sql-pg';
import { Clock, Config, DateTime, Duration, Effect, Fiber, FileSystem, Redacted, Schedule, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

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
    values(${principalId},${tenantId},${kind},'active',${displayName},${kind === 'system' ? workerKey : null})`;
  return { principalId, tenantId };
});

const bindProviderKey = (
  admin: PgClient.PgClient,
  principal: { readonly principalId: string; readonly tenantId: string },
  providerKeyId: string,
) => admin`insert into core.principal_auth_bindings
    (principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
  values(${randomUUID()},${principal.tenantId},${principal.principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth','api_key',${providerKeyId},'active')`;
const measure = function measure<Failure>(
  scenario: string,
  refusals: Map<string, number>,
  label: string,
  request: Effect.Effect<unknown, Failure>,
) {
  return Effect.gen(function* sample() {
    let refusedMs = 0;
    let refusedAt: number | null = null;
    let samples = 0;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* report() {
        const end = yield* Clock.currentTimeMillis;
        const total = refusedMs + (refusedAt === null ? 0 : end - refusedAt);
        refusals.set(label, total);
        yield* Effect.logInfo({
          label,
          refusedMs: total,
          samples,
          scenario,
        });
      }),
    );
    while (true) {
      const start = yield* Clock.currentTimeMillis;
      const ok = yield* Effect.isSuccess(request.pipe(Effect.timeout('2 seconds')));
      samples += 1;
      if (!ok) {
        refusedAt ??= start;
      } else if (refusedAt !== null) {
        refusedMs += start - refusedAt;
        refusedAt = null;
      }
      yield* Effect.sleep('100 millis');
    }
  }).pipe(Effect.scoped, Effect.forkScoped);
};
const checkOutcomes = Effect.fn('ReleaseRehearsal.checkOutcomes')(function* checkOutcomes(
  admin: PgClient.PgClient,
  tenantId: string,
  jobs: readonly string[],
  dead: string,
  refusals: ReadonlyMap<string, number>,
) {
  const settled = admin<{ job: string; status: string; successes: number; unsettled: number }>`
    select m.payload_json->>'jobId' as job,d.status,
      (select count(*)::int from core.outbox_attempts a where a.outbox_delivery_id=d.outbox_delivery_id
        and a.finished_at is not null and a.error_message is null) as successes,
      (select count(*)::int from symmy_integration.job_effects e where e.tenant_id=m.tenant_id
        and e.job_id::text=m.payload_json->>'jobId' and (e.state<>'settled' or e.outcome->>'status' in ('denied','unsupported','unavailable'))) as unsettled
    from core.outbox_deliveries d join core.outbox_messages m using(outbox_message_id)
    where d.worker_key=${workerKey} and m.tenant_id=${tenantId}`;
  const evidence = yield* settled.pipe(
    Effect.repeat({
      schedule: Schedule.spaced('1 second'),
      until: (rows) => rows.every((r) => r.status === 'done' || r.status === 'dead'),
    }),
    Effect.timeoutOrElse({ duration: '4 minutes', orElse: () => settled }),
  );
  const problems = jobs.filter((id) => {
    const matching = evidence.filter((row) => row.job === id);
    const [row] = matching;
    return (
      matching.length !== 1 ||
      !row ||
      (id === dead
        ? row.status !== 'dead' || row.successes !== 0
        : row.status !== 'done' || row.successes !== 1 || row.unsettled !== 0)
    );
  });
  if (problems.length > 0) {
    return yield* unavailable(
      `Unexpected terminal outcomes: ${yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(evidence.filter((row) => problems.some((id) => id === row.job)))}`,
    );
  }
  if (refusals.size !== 2 || [...refusals.values()].some((ms) => ms > 0)) {
    return yield* unavailable('Read or Symmy request refused during publication');
  }
  const [products] = yield* admin<{
    n: number;
  }>`select count(*)::int as n from catalog.products where tenant_id=${tenantId}`;
  if (products?.n !== jobs.length - 1) {
    return yield* unavailable('Missing or duplicated product writes');
  }
  return yield* Effect.void;
});
const run = Effect.gen(function* installed() {
  const scenario = yield* Config.String('REHEARSAL_SCENARIO');
  const fs = yield* FileSystem.FileSystem;
  const root = yield* Config.String('REHEARSAL_ROOT');
  const next = yield* Config.String('REHEARSAL_NEW');
  const revision = yield* Config.String('REHEARSAL_REVISION');
  const dir = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: 'step-' });
  const ports = yield* nativePorts([catalogApp, symmyApp]);
  const backends = Object.fromEntries([...ports].map(([appId, port]) => [appId, `http://127.0.0.1:${port}/`]));
  const { contracts, snapshot } = yield* productComposition(backends);
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
    mode: 'schema-only',
    purpose: 'implementation-1096-registered-workload-gateway',
  });
  yield* isolated.restoreCoreMigrationJournal();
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
    const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
    yield* admin`insert into symmy_integration.job_routes
        (route_id,tenant_id,principal_id,legal_entity_id,active,fixture_ids,fixture_plan,mapping_version,route_key,route_revision,lifecycle_policy)
      values(${routeId},${tenantId},${integration.principalId},${legalEntityId},true,array['INTERNAL_C14'],
        ${admin.json(routeConfiguration)}::jsonb,'v1','productsBatch','v1',
        ${yield* json(lifecyclePolicy)}::jsonb)`;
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
    const worker = yield* buildProductWorker(symmyContract);
    return { catalogReceiver, environment, symmyReceiver, worker };
  });
  const seeded = yield* seed();
  const actors = yield* startActors(seeded);
  const { catalogReceiver, symmyReceiver } = actors;
  const { tenantId } = seeded;
  const client = yield* HttpClient.HttpClient;
  const headers = { 'x-api-key': Redacted.value(seeded.key.secret) };
  const submit = Effect.fn('SymmyProductImport.submit')(function* submit(batch: {
    idempotencyKey: string;
    products: readonly unknown[];
  }) {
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
  yield* fs.writeFileString(
    `${dir}/backends`,
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))(backends),
  );
  const launch = Effect.fn('Rehearsal.launch')(function* launch(step: string, cwd: string, sha: string) {
    const child = yield* ChildProcess.make(
      process.execPath,
      ['scripts/integration/support/rehearsal-publisher.spec.mts'],
      {
        cwd,
        env: {
          DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
          DATABASE_URL: isolated.connections.runtime.connectionString,
          REHEARSAL_STEP: step,
          ULTRAMODERN_SOURCE_REVISION: sha,
        },
        extendEnv: true,
        stderr: 'inherit',
        stdout: 'inherit',
      },
    );
    const awaitFile = (name: string) =>
      Effect.raceFirst(
        fs.exists(`${step}/${name}`).pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: Boolean })),
        child.exitCode.pipe(
          Effect.flatMap((code) => Effect.fail(unavailable(`Publisher exited ${code} before ${name}`))),
        ),
      );
    yield* awaitFile('ready').pipe(Effect.timeout('90 seconds'));
    return { awaitFile, child, go: fs.writeFileString(`${step}/go`, 'start') };
  });
  const publisher = yield* launch(dir, next, revision);
  const target = yield* fs.readFileString(`${dir}/ready`);
  yield* Effect.logInfo({ installed: snapshot.composition.revision, scenario, target });
  if (target === snapshot.composition.revision) {
    return yield* unavailable('OLD and NEW have identical revisions');
  }
  const jobs = yield* Effect.forEach(
    Array.from({ length: 12 }, (_, i) => i),
    (i) =>
      submit({
        idempotencyKey: `release-${tenantId}-${i}`,
        products: [
          {
            identifier: { type: 'erpId', value: `REH-${i}` },
            name: `Product ${i}`,
            variants: [{ identifier: { type: 'variantId', value: `REH-${i}-V` } }],
          },
        ],
      }),
  );
  if (new Set(jobs).size !== jobs.length) {
    return yield* unavailable('Distinct admissions returned the same job');
  }
  const [dead, later, uncertain, probe] = jobs;
  if (!dead || !later || !uncertain || !probe) {
    return yield* unavailable('Queue not admitted');
  }
  const db = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
  const repo = makeOutboxRepository(db.executor, yield* SecureRandom.SecureRandom);
  yield* repo.matchUnmatched(snapshot.composition.revision, DateTime.toDateUtc(yield* DateTime.now));
  const marked =
    yield* admin`update core.outbox_deliveries d set status=case when m.payload_json->>'jobId'=${dead} then 'dead' else 'pending' end,attempts_count=1,available_at=clock_timestamp()+interval '30 seconds' from core.outbox_messages m where d.outbox_message_id=m.outbox_message_id and d.worker_key=${workerKey} and m.payload_json->>'jobId' in (${dead},${later}) returning d.outbox_delivery_id`;
  const effects =
    yield* admin`update symmy_integration.job_effects set state='indeterminate',version=version+1,outcome=jsonb_build_object('effectId',effect_id,'owner',effect#>>'{ref,operation,moduleId}','status','unavailable') where job_id=${uncertain} and state='planned' returning effect_id`;
  if (marked.length !== 2 || effects.length === 0) {
    return yield* unavailable('Missing dead, scheduled or indeterminate fixture');
  }
  const url = `${shell.baseUrl}/api/symmy/v1/jobs/${probe}`;
  const denied = yield* client.get(url);
  if (![401, 403].includes(denied.status)) {
    return yield* unavailable(`Anonymous poll: ${denied.status}`);
  }
  const poll = client.get(url, { headers }).pipe(
    Effect.flatMap((response) => response.json),
    Effect.flatMap(Schema.decodeUnknownEffect(SymmyFixtureJobStatusSchema)),
  );
  yield* poll;
  const old = yield* startProductWorker(
    actors.worker,
    { ...actors.environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'release-old' },
    seeded.symmyKey,
  );
  const working = admin`select 1 from core.outbox_deliveries where claimed_by like 'release-old:%' and status='processing' and exists(select 1 from core.outbox_deliveries where worker_key=${workerKey} and status='pending' and available_at<=now())`;
  yield* working.pipe(
    Effect.repeat({ schedule: Schedule.spaced('5 millis'), until: (rows) => rows.length > 0 }),
    Effect.timeout('20 seconds'),
  );
  const read = db.executor.transaction((tx) =>
    lockApplicationCompositionAuthority(tx, snapshot.composition.revision, 'read'),
  );
  yield* read;
  const refusals = new Map<string, number>();
  const reads = yield* measure(scenario, refusals, 'OLD read admission', read);
  const polls = yield* measure(scenario, refusals, 'OLD Symmy poll', poll);
  if (scenario === 'worker-crash') {
    yield* old.child.kill({ killSignal: 'SIGKILL' });
  }
  if (scenario === 'failed-start') {
    yield* fs.writeFileString(`${dir}/corrupt`, 'invalid release revision');
    yield* publisher.go;
    if (Number(yield* publisher.child.exitCode.pipe(Effect.timeout('30 seconds'))) === 0) {
      return yield* unavailable('Corrupt release started');
    }
    yield* poll;
    yield* read;
    const [current] =
      yield* admin`select 1 from core.application_composition_authority where phase='active' and durable_work_admission='open' and revision=${snapshot.composition.revision}`;
    if (!current) {
      return yield* unavailable('Failed start displaced OLD');
    }
  } else {
    yield* Effect.gen(function* transfer() {
      // Hold the *next* update only. A second connection observes committed state, never an in-flight transition.
      if (scenario === 'closed' || scenario === 'draining') {
        yield* admin`create function public.rehearsal_pause() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(1096, 42); raise exception 'Publisher crossed the rehearsal stop point'; end $$`;
        yield* scenario === 'closed'
          ? admin`create trigger rehearsal before update on core.application_composition_authority for each row when (old.phase='active' and old.durable_work_admission='closed') execute function public.rehearsal_pause()`
          : admin`create trigger rehearsal before update on core.application_composition_authority for each row when (old.phase='draining') execute function public.rehearsal_pause()`;
      }
      let active = publisher;
      if (scenario === 'closed' || scenario === 'draining' || scenario === 'promoted') {
        const observed = admin<{
          admission: string;
          phase: string;
          revision: string;
        }>`select phase,revision,durable_work_admission as admission from core.application_composition_authority`;
        yield* admin.withTransaction(
          Effect.gen(function* holdNextCommit() {
            yield* admin`select pg_advisory_xact_lock(1096, 42)`;
            yield* publisher.go;
            yield* Effect.raceFirst(
              observed.pipe(
                Effect.repeat({
                  schedule: Schedule.spaced('10 millis'),
                  until: ([row]) => {
                    if (!row) {
                      return false;
                    }
                    if (scenario === 'closed') {
                      return row.admission === 'closed' && row.phase === 'active';
                    }
                    return scenario === 'draining' ? row.phase === 'draining' : row.revision === target;
                  },
                }),
              ),
              publisher.child.exitCode.pipe(
                Effect.flatMap(() => Effect.fail(unavailable(`Publisher exited before ${scenario}`))),
              ),
            ).pipe(Effect.timeout('6 minutes'));
            yield* publisher.child.kill({ killSignal: 'SIGKILL' });
          }),
        );
        if (scenario !== 'promoted') {
          yield* admin`drop trigger rehearsal on core.application_composition_authority`;
        }
        yield* fs.remove(`${dir}/ready`);
        yield* fs.remove(`${dir}/published`, { force: true });
        active = yield* launch(dir, next, revision);
      } else {
        yield* publisher.go;
      }
      yield* active.awaitFile('published').pipe(Effect.timeout('6 minutes'));
    });
    yield* Fiber.interrupt(reads);
    yield* Fiber.interrupt(polls);
    if (scenario !== 'worker-crash') {
      yield* old.child.kill();
    }
    const successor = yield* startProductWorker(
      yield* fs.readFileString(`${dir}/artifact`),
      {
        ...actors.environment,
        ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: yield* fs.readFileString(`${dir}/published`),
        ONTOS_C14_WORKER_CLAIM_OWNER: 'release-new',
      },
      seeded.symmyKey,
    );
    if (scenario === 'rollback') {
      const rollback = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: 'rollback-' });
      yield* fs.writeFileString(
        `${rollback}/backends`,
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))(backends),
      );
      const retiring = yield* launch(rollback, root, yield* Config.String('ULTRAMODERN_SOURCE_REVISION'));
      if ((yield* fs.readFileString(`${rollback}/ready`)) !== snapshot.composition.revision) {
        return yield* unavailable('Rollback did not restore OLD');
      }
      yield* retiring.go;
      yield* retiring.awaitFile('published').pipe(Effect.timeout('6 minutes'));
      yield* successor.child.kill();
      yield* startProductWorker(
        actors.worker,
        {
          ...actors.environment,
          ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: yield* fs.readFileString(`${rollback}/published`),
          ONTOS_C14_WORKER_CLAIM_OWNER: 'release-return',
        },
        seeded.symmyKey,
      );
    }
  }
  if (scenario === 'failed-start') {
    yield* Fiber.interrupt(reads);
    yield* Fiber.interrupt(polls);
  }
  return yield* checkOutcomes(admin, tenantId, jobs, dead, refusals);
});
NodeRuntime.runMain(run.pipe(Effect.scoped, Effect.provide(nativeHttpScenario)));
