import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  ActionRuntime,
  ActiveApplicationCompositionService,
  GatewayAssertionRedemptionService,
  OutboxRepositoryLive,
  OutboxRuntime,
  OutboxRuntimeLive,
  ReadRuntime,
  SystemPrincipalContextResolverLive,
  TrustedPrincipalContextSchema,
  defineDatabaseIdentityEnrollment,
  makeDatabaseIdentityEnrollmentLive,
  matchOutboxMessages,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { OutboxCycleError, OutboxCycleResult } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  OutboxWorkerLegalEntityScopeFanoutLive,
  OutboxWakeLive,
  OutboxWorkerTenantScopeLive,
  defineOutboxWorkerEntry,
  extractOutboxWorkerSubscriptions,
} from '@app/core-runtime/outbox/worker';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import type { SymmyOwnerEffectRef } from '@app/shared-contracts/symmy';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { assert, expect, it } from 'effect-rstest';
import {
  Clock,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Option,
  Redacted,
  Schema,
  Stream,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import type { SqlError } from 'effect/sql/SqlError';
import { FetchHttpClient, HttpClient } from 'effect/http';
import {
  makeSymmyJobNotificationService,
  SymmyJobNotification,
  SymmyJobNotificationLive,
} from '../../src/services/symmy-job-notification.service.ts';
import { SymmyJobNotificationStoreLive } from '../../src/services/symmy-job-notification-store.ts';

import { AdmitSymmyJobPayloadSchema } from '../../shared/domain/symmy-job-admission.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobNotificationPolicySchema } from '../../shared/domain/symmy-job-notification.ts';
import type { SymmyJobNotificationPolicy } from '../../shared/domain/symmy-job-notification.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { unrecordedStaffContext, UnrecordedStaffWritersLive } from '@app/core-runtime/testing/staff-writers';
import { admitSymmyJobAction } from '../../src/actions/admit-symmy-job.action.ts';
import { symmyJobStatusRead } from '../../src/api/symmy-job-status.read.ts';
import {
  GatewayAssertionRedemptionDatabase,
  GatewayAssertionRedemptionLive,
} from '../../src/auth/gateway-assertion-redemption-runtime.ts';
import {
  SymmyEffectAdapters,
  SymmyJobWorkerError,
  SymmyJobWorkerLive,
  SymmyJobExecutionPersistenceLive,
  SymmyWorkerIdentityLive,
} from '../../src/services/symmy-job-worker.service.ts';
import type { SymmyEffectAdapterInput } from '../../src/services/symmy-job-worker.service.ts';
import { symmyJobRetryPolicy } from '../../src/services/symmy-worker-identity.service.ts';
import { outboxWorkers } from '../../src/workers/index.ts';
import {
  SymmyJobPrivacyDispatchGateway,
  symmyJobPrivacyDispatchGatewayService,
} from '../../src/services/symmy-job-privacy-dispatch-gateway.service.ts';
import {
  fixtureEffectAction,
  fixtureOperation,
  fixtureRecoveryRead,
  fixtureWorkload,
  makeNativeExecutionRegistration,
  makeNativeExecutionSnapshot,
  nativeGovernedRuntimes,
} from '../support/symmy-job-execution-native.fixture.ts';
import { bulkPriceOperation, makeBulkPriceOwner } from '../support/symmy-bulk-price-owner.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const appRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const workers = outboxWorkers;
const subscriptions = extractOutboxWorkerSubscriptions(workers);
const encoded = (value: string) => Buffer.from(value).toString('base64url');
const signalCycleCompletion = (completed: Deferred.Deferred<OutboxCycleResult, OutboxCycleError>) =>
  Effect.onExit((exit: Exit.Exit<OutboxCycleResult, OutboxCycleError>) => Deferred.done(completed, exit));
// The host registers every actual own worker. This proof emits only business-job deliveries;
// Privacy dispatch still has its genuine transport dependency, rather than an omitted registration.
const privacyDispatchGatewayLive = Layer.effect(
  SymmyJobPrivacyDispatchGateway,
  Effect.gen(function* bindPrivacyDispatchTransport() {
    const crypto = yield* SecureRandom.SecureRandom;

    const httpClient = yield* HttpClient.HttpClient;
    const operations = yield* symmyJobPrivacyDispatchGatewayService();
    return SymmyJobPrivacyDispatchGateway.of({
      execute: (handoff, context) =>
        operations.execute(handoff, context).pipe(
          Effect.provideService(SecureRandom.SecureRandom, crypto),

          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
      load: (handoff, context) =>
        operations.load(handoff, context).pipe(
          Effect.provideService(SecureRandom.SecureRandom, crypto),

          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
      report: (outcome, context) =>
        operations.report(outcome, context).pipe(
          Effect.provideService(SecureRandom.SecureRandom, crypto),

          Effect.provideService(HttpClient.HttpClient, httpClient),
        ),
    });
  }),
);
const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(makeDatabaseIdentityEnrollmentLive(defineDatabaseIdentityEnrollment([]))),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
);

const migrateOwner = Effect.fn('SymmyExecutionNative.migrate')(function* migrate(databaseAdminUrl: string) {
  // The shipped Symmy history requires Commerce's source binding table even for a fixture-only job.
  const { password } = new URL(databaseAdminUrl);
  const secrets = [databaseAdminUrl, password, decodeURIComponent(password)].filter((secret) => secret.length > 0);
  for (const owner of ['@app/commerce-customer-context', '@app/symmy-integration']) {
    const migration = yield* ChildProcess.make('mise', ['exec', '--', 'pnpm', '--filter', owner, 'db:migrate'], {
      cwd: appRoot,
      env: { APP_ENV_PATH: '/dev/null', DATABASE_ADMIN_URL: databaseAdminUrl },
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    });
    const [status, stdout, stderr] = yield* Effect.all(
      [
        migration.exitCode,
        migration.stdout.pipe(Stream.decodeText(), Stream.mkString),
        migration.stderr.pipe(Stream.decodeText(), Stream.mkString),
      ],
      { concurrency: 3 },
    );
    let diagnostic = `stderr:\n${stderr}\nstdout:\n${stdout}`;
    for (const secret of secrets) {
      diagnostic = diagnostic.replaceAll(secret, '[REDACTED]');
    }
    diagnostic = diagnostic.replaceAll(/postgres(?:ql)?:\/\/[^\s"'<>]+/giu, '[REDACTED DATABASE URL]').slice(-8000);
    expect(Number(status), `${owner} migration failed:\n${diagnostic}`).toBe(0);
  }
});

const seedFixture = Effect.fn('SymmyExecutionNative.seed')(function* seed(admin: PgClient.PgClient) {
  const tenantId = randomUUID();
  const integrationId = randomUUID();
  const systemId = randomUUID();
  const authBindingId = randomUUID();
  const providerSubjectId = randomUUID();
  const slug = `native-symmy-${tenantId}`;
  yield* admin`insert into core.tenants (tenant_id, name, slug, status, default_locale)
    values (${tenantId}, 'Native Symmy worker fixture', ${slug}, 'active', 'en')`;
  yield* admin`insert into core.tenant_module_states (tenant_id, module_key, state) values (${tenantId}, 'integration.symmy', 'active')`;
  const accessScopeId = randomUUID();
  yield* admin`insert into core.access_scopes (scope_id, tenant_id, tenant_context_id)
    values (${accessScopeId}, ${tenantId}, ${tenantId})`;
  yield* admin`insert into core.access_scope_fences (scope_id, tenant_id, state, revision)
    values (${accessScopeId}, ${tenantId}, 'Ready', 1)`;
  yield* admin`insert into core.principals (principal_id, tenant_id, kind, status, display_name, system_workload_key)
    values (${integrationId}, ${tenantId}, 'integration', 'active', 'Native fixture submitter', null),
      (${systemId}, ${tenantId}, 'system', 'active', 'Native fixture worker', 'integration.symmy.execute-symmy-job')`;
  yield* admin`insert into core.principal_auth_bindings
    (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
    values (${authBindingId}, ${tenantId}, ${integrationId}, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', ${providerSubjectId}, 'active')`;
  for (const [principalId, workload] of [
    [integrationId, 'integration.symmy-admit'],
    [integrationId, 'integration.symmy-poll'],
    [systemId, 'integration.symmy.execute-symmy-job'],
    [systemId, fixtureWorkload],
  ] as const) {
    yield* admin`insert into core.access_workload_bindings (binding_id, incarnation, principal_id, tenant_id, workload_key, status)
      values (${randomUUID()}, ${randomUUID()}, ${principalId}, ${tenantId}, ${workload}, 'active')`;
  }
  yield* admin`create table symmy_integration.native_effect_receipts (effect_id uuid primary key, tenant_id uuid not null, reference jsonb not null)`;
  yield* admin`alter table symmy_integration.native_effect_receipts enable row level security`;
  yield* admin`alter table symmy_integration.native_effect_receipts force row level security`;
  yield* admin`create policy native_effect_scope on symmy_integration.native_effect_receipts
    using (tenant_id::text = current_setting('ontos.tenant_id', true))
    with check (tenant_id::text = current_setting('ontos.tenant_id', true))`;
  yield* admin`grant select, insert on symmy_integration.native_effect_receipts to ontos_runtime`;
  const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId,
    authContextRef: `better-auth-api-key:${providerSubjectId}`,
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    principalId: integrationId,
    tenantId,
  });
  return { integrationId, principal, systemId, tenantId };
});

/** What the scenario logs. */
const logged: string[] = [];
const loggers = Logger.layer([Logger.make(({ message }) => logged.push(String(message)))]);

/** An effect of a price job that ended, and whether it names the owner invocation that wrote it. */
const ended = (status: string, invoked = false) => ({ invoked, state: 'settled', status });

const nativeExecutionScenario = Effect.gen(function* nativeExecution() {
  const owner = makeNativeExecutionRegistration(workers);
  const snapshot = yield* makeNativeExecutionSnapshot(owner);
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'implementation-1118-symmy-job-admission',
  });
  yield* isolated.migrateCoreSchema();
  yield* migrateOwner(isolated.connections.admin.connectionString);
  yield* isolated.publishInitialComposition(snapshot);
  const admin = yield* PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) });
  const fixture = yield* seedFixture(admin);
  const redemptionClient = yield* PgClient.make({
    url: Redacted.make(isolated.connections.runtime.connectionString),
  });
  const redemption = Context.get(
    yield* Layer.build(
      GatewayAssertionRedemptionLive.pipe(
        Layer.provide(Layer.succeed(GatewayAssertionRedemptionDatabase, { client: redemptionClient })),
      ),
    ),
    GatewayAssertionRedemptionService,
  );
  const pair = generateKeyPairSync('ed25519');
  const kid = 'native-symmy-worker';
  const issuer = 'https://native-symmy-worker.ontos.test';
  const jwks = JSON.stringify({
    keys: [{ ...pair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
  });
  const verifier = bindGatewayPrincipalVerifier('symmy-integration', ultramodernApiMarker);
  const freshPrincipal = Effect.fn('SymmyExecutionNative.freshPrincipal')(function* freshPrincipal() {
    const issuedAt = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const body = encoded(
      JSON.stringify({
        aud: 'symmy-integration',
        compositionRevision: snapshot.composition.revision,
        exp: issuedAt + GATEWAY_ASSERTION_TTL_SECONDS,
        iat: issuedAt,
        iss: issuer,
        jti: randomUUID(),
        principal: fixture.principal,
        sub: fixture.integrationId,
        targetBuildMarker: ultramodernApiMarker.buildMarker,
        ver: EXTERNAL_GATEWAY_ASSERTION_VERSION,
      }),
    );
    const message = `${encoded(JSON.stringify({ alg: 'EdDSA', kid, typ: 'JWT' }))}.${body}`;
    const token = `Bearer ${message}.${sign(null, Buffer.from(message), pair.privateKey).toString('base64url')}`;
    return yield* verifier
      .verifyAndRedeem(Redacted.make(token), {
        environment: { ONTOS_GATEWAY_ISSUER: issuer, ONTOS_GATEWAY_PUBLIC_JWKS: jwks },
        redemption,
      })
      .pipe(
        Effect.provideService(
          ActiveApplicationCompositionService,
          makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
        ),
      );
  });
  const originalTarget = {
    moduleId: 'integration.symmy',
    resourceId: randomUUID(),
    resourceType: 'integration.symmy.fixture-target',
    tenantId: fixture.tenantId,
  };
  const plan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: [
      {
        effects: [
          { effectKey: 'accepted-sibling', operation: fixtureOperation, originalTarget },
          { effectKey: 'lost-response', operation: fixtureOperation, originalTarget },
        ],
        itemKey: 'native-source-item',
        source: {
          entityKind: 'internal-fixture',
          issuerId: 'native-fixture-issuer',
          sourceNamespace: 'native-test',
          sourceRecordId: 'private-fixture-record',
        },
      },
    ],
  });
  yield* admin`insert into symmy_integration.job_routes
    (tenant_id, principal_id, active, fixture_ids, fixture_plan, mapping_version, route_key, route_revision)
    values (${fixture.tenantId}, ${fixture.integrationId}, true, array['native-execution'], ${JSON.stringify(plan)}::jsonb, 'original-map-v1', 'customersBatch', 'original-route-v1')`;

  const runtimeLayer = nativeGovernedRuntimes(isolated.connections.runtime, snapshot, owner.registration);
  const admit = (idempotencyKey: string, fixtureId = 'native-execution') =>
    Effect.gen(function* admitJob() {
      const governed = yield* Layer.build(runtimeLayer);
      const runtime = Context.get(governed, ActionRuntime);
      return yield* runtime
        .runAction({
          payload: yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
            fixtureId,
            idempotencyKey,
            routeKey: 'customersBatch',
          }),
          principal: yield* freshPrincipal(),
          registration: admitSymmyJobAction,
          transport: { correlationId: randomUUID(), idempotencyKey: randomUUID() },
        })
        .pipe(Effect.provideContext(governed));
    }).pipe(Effect.provideContext(unrecordedStaffContext), Effect.scoped);
  const poll = (jobId: string) =>
    Effect.gen(function* pollJob() {
      const governed = yield* Layer.build(runtimeLayer);
      const runtime = Context.get(governed, ReadRuntime);
      return yield* runtime
        .runRead({
          input: { jobId },
          principal: yield* freshPrincipal(),
          registration: symmyJobStatusRead,
          transport: { correlationId: randomUUID() },
        })
        .pipe(Effect.provideContext(governed));
    }).pipe(Effect.scoped);

  expect(Exit.isFailure(yield* admit('refused', 'missing-fixture').pipe(Effect.exit))).toBe(true);
  const receipt = yield* admit('native-execution-1');
  expect(yield* admit('native-execution-1')).toEqual(receipt);
  const [admission] = yield* admin<{ readonly jobs: number; readonly messages: number }>`select
    (select count(*)::integer from symmy_integration.import_jobs) as jobs,
    (select count(*)::integer from core.outbox_messages) as messages`;
  expect(admission).toEqual({ jobs: 1, messages: 1 });
  expect((yield* isolated.composition.observe()).pendingDurableWork).toHaveLength(1);

  const calls: { readonly mode: 'execute' | 'recover'; readonly ref: SymmyOwnerEffectRef }[] = [];
  const ownerCommitted = yield* Deferred.make<string>();
  const prices = yield* makeBulkPriceOwner(admin, { executorId: fixture.systemId, tenantId: fixture.tenantId });
  let stopAfterCommit = false;
  let recoveryUnavailable = false;
  let loseBeforeCommit = false;
  // Faults affect only the internal fixture transport. The Action transaction has already committed
  // before its response is discarded; neither the worker nor recovery reads this local control.
  const adapters = (
    loseResponse: boolean,
    governed: Context.Context<Layer.Success<ReturnType<typeof nativeGovernedRuntimes>>>,
  ) => ({
    adapters: [
      {
        execute: Effect.fn('SymmyExecutionNative.execute')(function* execute({
          effect,
          principal,
        }: SymmyEffectAdapterInput) {
          calls.push({ mode: 'execute', ref: effect.ref });
          if (loseBeforeCommit && effect.effectKey === 'lost-response') {
            return {
              effectId: effect.ref.effectId,
              owner: effect.ref.operation.moduleId,
              status: 'indeterminate' as const,
            };
          }
          const outcome = yield* Context.get(governed, ActionRuntime)
            .runAction({
              payload: effect.ref,
              principal,
              registration: fixtureEffectAction,
              transport: { correlationId: randomUUID(), idempotencyKey: randomUUID() },
            })
            .pipe(
              Effect.provideContext(governed),
              Effect.mapError(
                () =>
                  new SymmyJobWorkerError({
                    code: 'symmy_job_worker_unavailable',
                    reason: 'The internal governed fixture Action is unavailable',
                  }),
              ),
            );
          if (stopAfterCommit && effect.effectKey === 'lost-response') {
            yield* Deferred.succeed(ownerCommitted, effect.ref.effectId);
            return yield* Effect.never;
          }
          return loseResponse && effect.effectKey === 'lost-response'
            ? {
                effectId: effect.ref.effectId,
                owner: effect.ref.operation.moduleId,
                status: 'indeterminate' as const,
              }
            : outcome;
        }),
        operation: fixtureOperation,
        recover: Effect.fn('SymmyExecutionNative.recover')(function* recover({
          effect,
          principal,
        }: SymmyEffectAdapterInput) {
          calls.push({ mode: 'recover', ref: effect.ref });
          if (recoveryUnavailable) {
            return { status: 'unavailable' as const };
          }
          const result = yield* Context.get(governed, ReadRuntime)
            .runRead({
              input: effect.ref,
              principal,
              registration: fixtureRecoveryRead,
              transport: { correlationId: randomUUID() },
            })
            .pipe(
              Effect.provideContext(governed),
              Effect.mapError(
                () =>
                  new SymmyJobWorkerError({
                    code: 'symmy_job_worker_unavailable',
                    reason: 'The internal governed fixture Read is unavailable',
                  }),
              ),
            );
          return Option.isNone(result.outcome)
            ? { status: 'not_committed' as const }
            : { outcome: result.outcome.value, status: 'settled' as const };
        }),
      },
      prices.adapter,
    ],
  });

  let cycleNumber = 0;
  // Every invocation creates fresh pools and worker services, then discards them. The native Core
  // entry verifies its release and database claim before invoking the actual registered worker.
  const deliver = (
    loseResponse: boolean,
    options?: {
      readonly callback: {
        readonly policy: SymmyJobNotificationPolicy;
        readonly transport: typeof FetchHttpClient.layer;
      };
      readonly now?: Date;
    },
  ) =>
    Effect.scoped(
      Effect.gen(function* deliverCycle() {
        const runtime = yield* PgClient.make({
          url: Redacted.make(isolated.connections.runtime.connectionString),
        });
        const executor = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
        const database = { executor };
        const governed = yield* Layer.build(runtimeLayer);
        const workerLayer = SymmyJobWorkerLive.pipe(
          Layer.provideMerge(SymmyJobExecutionPersistenceLive.pipe(Layer.provide(UnrecordedStaffWritersLive))),
          Layer.provideMerge(Layer.succeed(SymmyEffectAdapters, adapters(loseResponse, governed))),
          Layer.provideMerge(SymmyWorkerIdentityLive),
          Layer.provideMerge(SystemPrincipalContextResolverLive),
          Layer.provideMerge(
            options === undefined
              ? SymmyJobNotificationLive
              : Layer.succeed(SymmyJobNotification, makeSymmyJobNotificationService([options.callback.policy])),
          ),
          Layer.provideMerge(SymmyJobNotificationStoreLive),
          Layer.provideMerge(privacyDispatchGatewayLive),
          Layer.provideMerge(OutboxWorkerTenantScopeLive),
          Layer.provideMerge(OutboxWakeLive),
          Layer.provideMerge(OutboxWorkerLegalEntityScopeFanoutLive),
          Layer.provideMerge(options?.callback.transport ?? FetchHttpClient.layer),
          Layer.provideMerge(Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' })),
          Layer.provideMerge(NodeCrypto.layer),
        );
        const workerServices = yield* Layer.build(
          workerLayer.pipe(Layer.provideMerge(Layer.succeed(CoreDatabase, database))),
        );
        const outboxLayer = OutboxRuntimeLive.pipe(
          Layer.provide(OutboxRepositoryLive),
          Layer.provide(Layer.mergeAll(Layer.succeed(CoreDatabase, database), NodeCrypto.layer)),
        );
        const outbox = Context.get(yield* Layer.build(outboxLayer), OutboxRuntime);
        yield* matchOutboxMessages({ compositionRevision: snapshot.composition.revision }).pipe(
          Effect.provideService(OutboxRuntime, outbox),
        );
        const completed = yield* Deferred.make<OutboxCycleResult, OutboxCycleError>();
        cycleNumber += 1;
        const claimOwner = `symmy-native-${cycleNumber}`;
        // Advance from the same clock that stamps database leases, without sleeping between worker processes.
        const offset = options === undefined ? cycleNumber * 3_600_000 : 1000;
        const [tick] = yield* admin<{
          readonly instant: Date;
        }>`select clock_timestamp() + ${offset}::integer * interval '1 millisecond' as instant`;
        assert.isDefined(tick);
        const now = options?.now ?? tick.instant;
        const entry = defineOutboxWorkerEntry({
          claimOwnerPrefix: claimOwner,
          expectedDeployment: ultramodernApiMarker,
          layer: Layer.mergeAll(
            Layer.succeedContext(workerServices),
            Layer.succeed(
              ActiveApplicationCompositionService,
              makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
            ),
            Layer.succeed(OutboxRuntime, {
              ...outbox,
              runCycle: () =>
                outbox
                  .runCycle({
                    claimOwner,
                    compositionRevision: snapshot.composition.revision,
                    maxDeliveries: 1,
                    now,
                    registrations: workers,
                    subscriptions,
                  })
                  .pipe(Effect.provideContext(workerServices), signalCycleCompletion(completed)),
            }),
          ),
          ownerRegistration: owner.registration,
          registrations: workers,
          subscriptions,
        });
        return yield* Deferred.await(completed).pipe(
          Effect.raceFirst(
            entry
              .runLoop({ config: { claimOwner, maxDeliveries: 1, pollIntervalMs: 1000 } })
              .pipe(Effect.andThen(Effect.never)),
          ),
        );
      }),
    );

  expect(yield* deliver(true)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  const [committed] = yield* admin<{ readonly invocations: number; readonly receipts: number }>`select
          (select count(*)::integer from symmy_integration.native_effect_receipts) as receipts,
          (select count(*)::integer from core.action_invocations where action_key = 'integration.symmy.fixture-effect' and status = 'succeeded') as invocations`;
  expect(committed).toEqual({ invocations: 2, receipts: 2 });
  const acceptedCalls = calls.filter(({ mode }) => mode === 'execute');
  expect(acceptedCalls).toHaveLength(2);
  expect((yield* isolated.composition.observe()).pendingDurableWork).toHaveLength(1);
  const uncertain = yield* poll(receipt.jobId);
  expect(uncertain).toMatchObject({ phase: 'indeterminate' });
  expect(JSON.stringify(uncertain)).not.toContain('private-fixture-record');
  expect(JSON.stringify(uncertain)).not.toContain(originalTarget.resourceId);

  // Operator configuration drift must not change the owner operation, target or mapping of recovery.
  const replacementPlan = {
    items: plan.items.map((item) => ({
      ...item,
      effects: item.effects.map((effect) => ({
        ...effect,
        operation: { ...effect.operation, schemaVersion: '2' },
        originalTarget: { ...originalTarget, resourceId: randomUUID() },
      })),
    })),
  };
  yield* admin`update symmy_integration.job_routes set mapping_version = 'replacement-map-v2', route_revision = 'replacement-route-v2', fixture_plan = ${JSON.stringify(replacementPlan)}::jsonb
    where tenant_id = ${fixture.tenantId}`;
  recoveryUnavailable = true;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  expect(yield* poll(receipt.jobId)).toMatchObject({ phase: 'indeterminate' });
  recoveryUnavailable = false;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, succeeded: 1 });
  expect(calls.filter(({ mode }) => mode === 'execute')).toEqual(acceptedCalls);
  const recoveryCalls = calls.filter(({ mode }) => mode === 'recover');
  assert.isOk(recoveryCalls.length > 0);
  for (const call of recoveryCalls) {
    expect(call.ref).toEqual(acceptedCalls.find(({ ref }) => ref.effectId === call.ref.effectId)?.ref);
    expect(call.ref).toMatchObject({
      mappingVersion: 'original-map-v1',
      originalTarget,
      routeRevision: 'original-route-v1',
    });
  }
  expect(yield* poll(receipt.jobId)).toMatchObject({ phase: 'completed_all' });
  expect((yield* isolated.composition.observe()).pendingDurableWork).toEqual([]);
  expect(yield* deliver(false)).toMatchObject({ claimed: 0, succeeded: 0 });
  // A new occurrence pins new IDs, even for the same source record. Missing original acceptance
  // can be retried only after both exact recovery and current admission authority agree.
  yield* admin`update symmy_integration.job_routes set fixture_plan = ${JSON.stringify(plan)}::jsonb where tenant_id = ${fixture.tenantId}`;
  const second = yield* admit('native-execution-2');
  yield* admin`update core.access_workload_bindings set status = 'revoked', revoked_at = clock_timestamp()
    where principal_id = ${fixture.systemId} and workload_key = 'integration.symmy.execute-symmy-job'`;
  const beforeRevokedWorker = calls.length;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  expect(calls).toHaveLength(beforeRevokedWorker);
  yield* admin`update core.access_workload_bindings set status = 'active', revoked_at = null
    where principal_id = ${fixture.systemId} and workload_key = 'integration.symmy.execute-symmy-job'`;
  // The fixture owner has its own protected gate, independent of worker admission.
  yield* admin`update core.access_workload_bindings set status = 'revoked', revoked_at = clock_timestamp()
    where principal_id = ${fixture.systemId} and workload_key = ${fixtureWorkload}`;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  const [afterDeniedOwner] = yield* admin<{
    readonly count: number;
  }>`select count(*)::integer as count from symmy_integration.native_effect_receipts`;
  expect(afterDeniedOwner?.count).toBe(2);
  yield* admin`update core.access_workload_bindings set status = 'active', revoked_at = null
    where principal_id = ${fixture.systemId} and workload_key = ${fixtureWorkload}`;
  loseBeforeCommit = true;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  const [beforeAbsentRetry] = yield* admin<{
    readonly count: number;
  }>`select count(*)::integer as count from symmy_integration.native_effect_receipts`;
  expect(beforeAbsentRetry?.count).toBe(3);
  const attemptsBeforeRevocation = calls.filter(({ mode }) => mode === 'execute').length;
  yield* admin`update core.access_workload_bindings set status = 'revoked', revoked_at = clock_timestamp()
    where principal_id = ${fixture.integrationId} and workload_key = 'integration.symmy-admit'`;
  loseBeforeCommit = false;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  expect(calls.filter(({ mode }) => mode === 'execute')).toHaveLength(attemptsBeforeRevocation);
  expect(yield* poll(second.jobId)).toMatchObject({ phase: 'indeterminate' });
  yield* admin`update core.access_workload_bindings set status = 'active', revoked_at = null
    where principal_id = ${fixture.integrationId} and workload_key = 'integration.symmy-admit'`;
  yield* admin`update core.principals set kind = 'service' where principal_id = ${fixture.integrationId}`;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  expect(calls.filter(({ mode }) => mode === 'execute')).toHaveLength(attemptsBeforeRevocation);
  yield* admin`update core.principals set kind = 'integration', status = 'disabled' where principal_id = ${fixture.integrationId}`;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  expect(calls.filter(({ mode }) => mode === 'execute')).toHaveLength(attemptsBeforeRevocation);
  yield* admin`update core.principals set status = 'active' where principal_id = ${fixture.integrationId}`;
  const foreignTenantId = randomUUID();
  const foreignSystemId = randomUUID();
  const foreignSlug = `foreign-symmy-${foreignTenantId}`;
  yield* admin`insert into core.tenants (tenant_id, name, slug, status, default_locale)
          values (${foreignTenantId}, 'Foreign native worker fixture', ${foreignSlug}, 'active', 'en')`;
  yield* admin`insert into core.principals (principal_id, tenant_id, kind, status, display_name, system_workload_key)
          values (${foreignSystemId}, ${foreignTenantId}, 'system', 'active', 'Foreign native system principal',
            'integration.symmy.execute-symmy-job')`;
  yield* admin`insert into core.access_workload_bindings (binding_id, incarnation, principal_id, tenant_id, workload_key, status)
          values (${randomUUID()}, ${randomUUID()}, ${foreignSystemId}, ${foreignTenantId}, 'integration.symmy.execute-symmy-job', 'active')`;
  // Another Tenant's enrollment never serves this one: without its own job binding the delivery is refused.
  yield* admin`update core.access_workload_bindings set status = 'revoked', revoked_at = clock_timestamp()
    where principal_id = ${fixture.systemId} and workload_key = 'integration.symmy.execute-symmy-job'`;
  const beforeForeignWorker = calls.length;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  expect(calls).toHaveLength(beforeForeignWorker);
  yield* admin`update core.access_workload_bindings set status = 'active', revoked_at = null
    where principal_id = ${fixture.systemId} and workload_key = 'integration.symmy.execute-symmy-job'`;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, succeeded: 1 });
  expect(yield* poll(second.jobId)).toMatchObject({ phase: 'completed_all' });
  const [allCommitted] = yield* admin<{
    readonly count: number;
  }>`select count(*)::integer as count from symmy_integration.native_effect_receipts`;
  expect(allCommitted?.count).toBe(4);
  expect((yield* isolated.composition.observe()).pendingDurableWork).toEqual([]);
  const third = yield* admit('native-execution-3');
  yield* admin`update symmy_integration.job_routes set active = false where tenant_id = ${fixture.tenantId}`;
  const beforeInactiveRoute = calls.length;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
  expect(calls).toHaveLength(beforeInactiveRoute);
  expect(yield* poll(third.jobId)).toMatchObject({ phase: 'blocked' });
  const [inactiveRoute] = yield* admin<{
    readonly count: number;
  }>`select count(*)::integer as count from symmy_integration.native_effect_receipts`;
  expect(inactiveRoute?.count).toBe(4);
  yield* admin`update symmy_integration.job_routes set active = true where tenant_id = ${fixture.tenantId}`;
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, succeeded: 1 });
  expect(yield* poll(third.jobId)).toMatchObject({ phase: 'completed_all' });
  const [afterReactivation] = yield* admin<{
    readonly count: number;
  }>`select count(*)::integer as count from symmy_integration.native_effect_receipts`;
  expect(afterReactivation?.count).toBe(6);
  expect((yield* isolated.composition.observe()).pendingDurableWork).toEqual([]);

  // Stop the actual worker after the owner commits, before an answer or markIndeterminate.
  const interrupted = yield* admit('native-execution-stop');
  stopAfterCommit = true;
  const stopped = yield* Effect.forkChild(deliver(false));
  const committedId = yield* Deferred.await(ownerCommitted);
  yield* Fiber.interrupt(stopped);
  stopAfterCommit = false;
  // deliver advances the scheduler clock; the effect lease uses PostgreSQL's clock instead.
  yield* admin`update symmy_integration.job_effects set lease_until=clock_timestamp()-interval '1 second'
    where job_id=${interrupted.jobId} and state='attempting'`;
  const beforeRestart = calls.length;
  // A sibling may have entered the adapter but not committed. Only an absent receipt admits another execution.
  const receipts = yield* admin<{
    readonly id: string;
  }>`select effect_id::text as id from symmy_integration.native_effect_receipts`;
  const committedIds = new Set(receipts.map(({ id }) => id));
  expect(committedIds.has(committedId)).toBe(true);
  expect(yield* deliver(false)).toMatchObject({ claimed: 1, succeeded: 1 });
  expect(yield* poll(interrupted.jobId)).toMatchObject({ phase: 'completed_all' });
  const resumed = calls.slice(beforeRestart);
  expect(resumed.some(({ mode, ref }) => mode === 'recover' && ref.effectId === committedId)).toBe(true);
  expect(resumed.some(({ mode, ref }) => mode === 'execute' && committedIds.has(ref.effectId))).toBe(false);
  const [afterRestart] = yield* admin<{ readonly count: number }>`select count(*)::integer as count
    from symmy_integration.native_effect_receipts`;
  expect(afterRestart?.count).toBe(8);

  // The reply of a bulk price call is lost on the last attempt. Whether the job ends then depends on what Core says of
  // the call: one it does not know wrote nothing; one it holds, or cannot be asked about, waits for the settlement.
  const pricePlan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: ['first-price', 'second-price'].map((itemKey) => ({
      effects: [{ effectKey: 'price-define', operation: bulkPriceOperation }],
      itemKey,
      source: {
        entityKind: 'PRICE',
        issuerId: 'native-fixture-issuer',
        sourceNamespace: 'native-prices',
        sourceRecordId: itemKey,
      },
    })),
  });
  yield* admin`update symmy_integration.job_routes set fixture_plan = ${JSON.stringify(pricePlan)}::jsonb
    where tenant_id = ${fixture.tenantId}`;
  const open = { invoked: false, state: 'indeterminate', status: null };
  const written = [ended('accepted_change', true), ended('unresolved', true)];
  for (const { commits, lookupFails, name, settled } of [
    { commits: true, lookupFails: false, name: 'held', settled: written },
    { commits: true, lookupFails: true, name: 'held-lookup-down', settled: written },
    { commits: false, lookupFails: true, name: 'unknown-lookup-down', settled: [ended('denied'), ended('denied')] },
    { commits: false, lookupFails: false, name: 'unknown', settled: null },
  ]) {
    const { jobId } = yield* admit(`native-last-attempt-${name}`);
    const cycle = yield* prices.lastAttempt(jobId, { commits, lookupFails }, deliver(false));
    const committedCalls = commits ? 1 : 0;
    if (settled === null) {
      expect(cycle, name).toMatchObject({ claimed: 1, dead: 0, succeeded: 1 });
      expect(yield* prices.facts(jobId), name).toEqual({
        calls: committedCalls,
        delivery: { attempts: symmyJobRetryPolicy.maxAttempts, status: 'done' },
        ends: [ended('unavailable'), ended('unavailable')],
        pinned: true,
      });
    } else {
      expect(cycle, name).toMatchObject({ claimed: 1, dead: 1, succeeded: 0 });
      expect(yield* prices.facts(jobId), name).toEqual({
        calls: committedCalls,
        delivery: { attempts: symmyJobRetryPolicy.maxAttempts, status: 'dead' },
        ends: [open, open],
        pinned: true,
      });
      expect(yield* poll(jobId), name).toMatchObject({ phase: 'indeterminate' });
      expect(yield* prices.settle(jobId), name).toMatchObject({
        denied: commits ? 0 : 2,
        reconciled: commits ? 2 : 0,
        unsupported: 0,
      });
      expect(yield* prices.facts(jobId), name).toEqual({
        calls: committedCalls,
        delivery: { attempts: symmyJobRetryPolicy.maxAttempts, status: 'released' },
        ends: settled,
        pinned: true,
      });
    }
    expect(yield* poll(jobId), name).toMatchObject({ phase: commits ? 'completed_partial' : 'completed_none' });
  }
  // Each job sent its Prices once, in one call, and the settlement sent nothing.
  expect(new Set(prices.sent).size).toBe(4);
  expect(prices.sent).toHaveLength(4);
  expect((yield* isolated.composition.observe()).pendingDurableWork).toEqual([]);
  yield* admin`update symmy_integration.job_routes set fixture_plan = ${JSON.stringify(plan)}::jsonb
    where tenant_id = ${fixture.tenantId}`;

  const notificationPin = { notificationRequested: true, policyId: 'native-callback', revision: 'v1' };
  const [callbackRoute] = yield* admin<{ readonly routeId: string }>`
          update symmy_integration.job_routes set lifecycle_policy = ${JSON.stringify(notificationPin)}::jsonb
          where tenant_id = ${fixture.tenantId}
          returning route_id as "routeId"
        `;
  assert.isDefined(callbackRoute);
  const policy = yield* Schema.decodeUnknownEffect(SymmyJobNotificationPolicySchema)({
    ...notificationPin,
    authorization: 'native-fixture-only',
    initialBackoffMs: 3_600_000,
    maxAttempts: 2,
    maxBackoffMs: 86_400_000,
    recipientId: 'native-fixture-recipient',
    recipientUrl: 'https://callback.internal.test/completed',
    routeId: callbackRoute.routeId,
    tenantId: fixture.tenantId,
    timeoutMs: 1000,
  });
  const callbackKeys: (string | null)[] = [];
  const callback = {
    policy,
    transport: FetchHttpClient.layer.pipe(
      Layer.provide(
        Layer.succeed(FetchHttpClient.Fetch, async (resource, init) => {
          callbackKeys.push(new Request(resource, init).headers.get('idempotency-key'));
          return new Response(null, { status: 503 });
        }),
      ),
    ),
  };
  const withCallback = yield* admit('native-execution-callback');
  const callbackNow = yield* DateTime.nowAsDate;
  expect(yield* deliver(false, { callback })).toMatchObject({
    claimed: 1,
    dead: 0,
    failed: 0,
    retried: 1,
  });
  expect(callbackKeys).toHaveLength(1);
  const [pending] = yield* admin<{
    readonly attempt: number;
    readonly availableAt: Date;
    readonly dueAtMs: number;
    readonly workerAttempts: number;
  }>`
          select n.attempt, d.available_at as "availableAt",
            ceil(extract(epoch from n.next_attempt_at)*1000)::double precision as "dueAtMs",
            d.attempts_count as "workerAttempts"
          from symmy_integration.job_notifications n
          join core.domain_events e on e.tenant_id=n.tenant_id and e.subject_resource_id=n.job_id::text
          join core.outbox_messages m on m.domain_event_id=e.domain_event_id
          join core.outbox_deliveries d on d.outbox_message_id=m.outbox_message_id
          where n.job_id = ${withCallback.jobId}
        `;
  assert.isDefined(pending);
  expect(pending).toMatchObject({ attempt: 1, workerAttempts: 0 });
  expect(pending.availableAt.getTime()).toBe(pending.dueAtMs);
  expect(pending.dueAtMs - callbackNow.getTime()).toBeGreaterThan(1_800_000);
  const callsAfterCallback = calls.length;
  expect(
    yield* deliver(false, {
      callback,
      now: DateTime.toDateUtc(DateTime.makeUnsafe(pending.dueAtMs - 1)),
    }),
  ).toMatchObject({ claimed: 0 });
  expect(callbackKeys).toHaveLength(1);
  // PostgreSQL's clock is real. Move only the owner ledger's time into the simulated due window.
  // The native scheduler still uses its original persisted available_at, with fresh runtime pools.
  yield* admin`
          update symmy_integration.job_notifications set next_attempt_at=clock_timestamp()-interval '1 second'
          where job_id=${withCallback.jobId}
        `;
  expect(yield* deliver(false, { callback, now: pending.availableAt })).toMatchObject({
    claimed: 1,
    succeeded: 1,
  });
  expect(callbackKeys).toHaveLength(2);
  expect(callbackKeys[1]).toBe(callbackKeys[0]);
  expect(calls).toHaveLength(callsAfterCallback);
  const [exhausted] = yield* admin<{ readonly attempt: number; readonly state: string }>`
          select attempt,state from symmy_integration.job_notifications where job_id=${withCallback.jobId}
        `;
  expect(exhausted).toMatchObject({ attempt: 2, state: 'exhausted' });
  expect((yield* isolated.composition.observe()).pendingDurableWork).toEqual([]);

  // Another write has the company while an admission prepares: an order, then an admission of a release that takes no
  // turn in the import queue. The admission stands beside the order; behind the other admission it plans its job again
  // under the company, in the transaction it has, so that the job is received after that one. Core says when it did.
  const admitBeside = Effect.fn('SymmyExecutionNative.admitBeside')(function* admitBeside(
    key: string,
    write: Effect.Effect<unknown, SqlError>,
  ) {
    const holding = yield* Deferred.make<null>();
    const commit = yield* Deferred.make<null>();
    const other = yield* admin
      .withTransaction(
        Effect.gen(function* holdCompany() {
          yield* admin`select tenant_id from core.tenants where tenant_id = ${fixture.tenantId} for no key update`;
          yield* Deferred.succeed(holding, null);
          yield* Deferred.await(commit);
          yield* write;
        }),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(holding);
    const before = logged.length;
    const admitting = yield* admit(key).pipe(Effect.forkScoped);
    let waiting = 0;
    for (let attempt = 0; attempt < 2000 && waiting === 0; attempt += 1) {
      const [row] = yield* admin<{ readonly waiting: number }>`select count(*)::integer as waiting
        from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`;
      waiting = row?.waiting ?? 0;
    }
    expect(waiting).toBe(1);
    yield* Deferred.succeed(commit, null);
    yield* Fiber.join(other);
    expect((yield* Fiber.join(admitting)).phase).toBe('admitted');
    return logged.slice(before).some((message) => message.includes('met changed facts after it prepared'));
  });
  expect(yield* admitBeside('beside-an-order', Effect.void)).toBe(false);
  const olderDigest = 'c'.repeat(64);
  expect(
    yield* admitBeside(
      'beside-an-older-release',
      admin`insert into symmy_integration.import_jobs
        (fixture_id, idempotency_digest, intent_digest, mapping_version, phase, principal_id, route_id, route_key,
          route_revision, tenant_id)
        select fixture_id, ${olderDigest}, ${olderDigest}, mapping_version, phase, principal_id, route_id, route_key,
          route_revision, tenant_id from symmy_integration.import_jobs where job_id = ${withCallback.jobId}`,
    ),
  ).toBe(true);
});

it.layer(Layer.mergeAll(services, standInDatabaseClock, loggers), { excludeTestServices: true })((suite) => {
  suite.effect(
    'executes verified durable work and recovers the exact original effect after a committed response is lost',
    () => nativeExecutionScenario,
    180_000,
  );
});
