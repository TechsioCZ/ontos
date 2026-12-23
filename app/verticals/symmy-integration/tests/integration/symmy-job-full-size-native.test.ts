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
  matchOutboxMessages,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import type { OutboxCycleError, OutboxCycleResult } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import {
  OutboxWorkerTenantScopeLive,
  defineOutboxWorkerEntry,
  extractOutboxWorkerSubscriptions,
} from '@app/core-runtime/outbox/worker';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { CoreDatabase, testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import { EXTERNAL_GATEWAY_ASSERTION_VERSION, GATEWAY_ASSERTION_TTL_SECONDS } from '@app/shared-contracts';
import { SYMMY_BATCH_MAX_PLAN_ITEMS, summarizeSymmyItemOutcome } from '@app/shared-contracts/symmy';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { assert, expect, it } from 'effect-rstest';
import { Clock, Context, DateTime, Deferred, Duration, Effect, Layer, Redacted, Schema, Stream } from 'effect';
import type { Exit } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { FetchHttpClient, HttpClient } from 'effect/http';

import { AdmitSymmyJobPayloadSchema } from '../../shared/domain/symmy-job-admission.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { admitSymmyJobAction } from '../../src/actions/admit-symmy-job.action.ts';
import { symmyJobStatusRead } from '../../src/api/symmy-job-status.read.ts';
import {
  GatewayAssertionRedemptionDatabase,
  GatewayAssertionRedemptionLive,
} from '../../src/auth/gateway-assertion-redemption-runtime.ts';
import { SymmyJobNotificationStoreLive } from '../../src/services/symmy-job-notification-store.ts';
import { SymmyJobNotificationLive } from '../../src/services/symmy-job-notification.service.ts';
import {
  SymmyJobPrivacyDispatchGateway,
  symmyJobPrivacyDispatchGatewayService,
} from '../../src/services/symmy-job-privacy-dispatch-gateway.service.ts';
import {
  SymmyEffectAdapters,
  SymmyJobExecutionPersistence,
  SymmyJobExecutionPersistenceLive,
  SymmyJobWorkerLive,
  SymmyWorkerIdentity,
  SymmyWorkerIdentityLive,
} from '../../src/services/symmy-job-worker.service.ts';
import type { SymmyEffectAdapterInput } from '../../src/services/symmy-job-worker.service.ts';
import { symmyWorkerStaffWritersLive } from '../../src/worker-host/layer.ts';
import { outboxWorkers } from '../../src/workers/index.ts';
import {
  fixtureOperation,
  makeNativeExecutionRegistration,
  makeNativeExecutionSnapshot,
  nativeGovernedRuntimes,
} from '../support/symmy-job-execution-native.fixture.ts';
import { symmyExecutionRegistration } from '../../src/services/symmy-worker-identity.service.ts';

const appRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const subscriptions = extractOutboxWorkerSubscriptions(outboxWorkers);
const encoded = (value: string) => Buffer.from(value).toString('base64url');
/** Each step depends on the one before it, so a full job holds four waves of one effect per item. */
const effectKeys = ['create', 'describe', 'price', 'stock'] as const;
const signalCycleCompletion = (completed: Deferred.Deferred<OutboxCycleResult, OutboxCycleError>) =>
  Effect.onExit((exit: Exit.Exit<OutboxCycleResult, OutboxCycleError>) => Deferred.done(completed, exit));
// The host registers every own worker; this proof emits only business-job deliveries.
const privacyDispatchGatewayLive = Layer.effect(
  SymmyJobPrivacyDispatchGateway,
  Effect.gen(function* bindPrivacyDispatchTransport() {
    const crypto = yield* SecureRandom.SecureRandom;
    const httpClient = yield* HttpClient.HttpClient;
    const operations = yield* symmyJobPrivacyDispatchGatewayService();
    return SymmyJobPrivacyDispatchGateway.of({
      execute: (handoff, context) =>
        operations
          .execute(handoff, context)
          .pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
      load: (handoff, context) =>
        operations
          .load(handoff, context)
          .pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
      report: (outcome, context) =>
        operations
          .report(outcome, context)
          .pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
    });
  }),
);
const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
);

const migrateOwner = Effect.fn('SymmyFullSizeJob.migrate')(function* migrate(databaseAdminUrl: string) {
  const migration = yield* ChildProcess.make(
    'mise',
    ['exec', '--', 'pnpm', '--filter', '@app/symmy-integration', 'db:migrate'],
    {
      cwd: appRoot,
      env: { APP_ENV_PATH: '/dev/null', DATABASE_ADMIN_URL: databaseAdminUrl },
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [status] = yield* Effect.all(
    [migration.exitCode, Stream.runDrain(migration.stdout), Stream.runDrain(migration.stderr)],
    { concurrency: 3 },
  );
  expect(Number(status)).toBe(0);
});

const seedFixture = Effect.fn('SymmyFullSizeJob.seed')(function* seed(admin: PgClient.PgClient) {
  const tenantId = randomUUID();
  const integrationId = randomUUID();
  const systemId = randomUUID();
  const authBindingId = randomUUID();
  const providerSubjectId = randomUUID();
  const slug = `full-size-symmy-${tenantId}`;
  yield* admin`insert into core.tenants (tenant_id, name, slug, status, default_locale)
    values (${tenantId}, 'Full-size Symmy job fixture', ${slug}, 'active', 'en')`;
  yield* admin`insert into core.tenant_module_states (tenant_id, module_key, state)
    values (${tenantId}, 'integration.symmy', 'active')`;
  const accessScopeId = randomUUID();
  yield* admin`insert into core.access_scopes (scope_id, tenant_id, tenant_context_id)
    values (${accessScopeId}, ${tenantId}, ${tenantId})`;
  yield* admin`insert into core.access_scope_fences (scope_id, tenant_id, state, revision)
    values (${accessScopeId}, ${tenantId}, 'Ready', 1)`;
  yield* admin`insert into core.principals (principal_id, tenant_id, kind, status, display_name, system_workload_key)
    values (${integrationId}, ${tenantId}, 'integration', 'active', 'Full-size fixture submitter', null),
      (${systemId}, ${tenantId}, 'system', 'active', 'Full-size fixture worker', ${symmyExecutionRegistration.jobKey})`;
  yield* admin`insert into core.principal_auth_bindings
    (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, subject_type, provider_subject_id, status)
    values (${authBindingId}, ${tenantId}, ${integrationId}, ${STAFF_AUTHENTICATION_NAMESPACE_ID}, 'better_auth', 'api_key', ${providerSubjectId}, 'active')`;
  for (const [principalId, workload] of [
    [integrationId, 'integration.symmy-admit'],
    [integrationId, 'integration.symmy-poll'],
    [systemId, 'integration.symmy.execute-symmy-job'],
  ] as const) {
    yield* admin`insert into core.access_workload_bindings (binding_id, incarnation, principal_id, tenant_id, workload_key, status)
      values (${randomUUID()}, ${randomUUID()}, ${principalId}, ${tenantId}, ${workload}, 'active')`;
  }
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

const measuredPersistence = Effect.gen(function* measuredPersistence() {
  const timing = { claim: 0, load: 0, settle: 0 };
  const measure = <A, E>(phase: keyof typeof timing, operation: Effect.Effect<A, E>) =>
    Effect.gen(function* measureOperation() {
      const [duration, value] = yield* Effect.timed(operation);
      timing[phase] += Duration.toMillis(duration);
      return value;
    });
  const live = Context.get(
    yield* Layer.build(SymmyJobExecutionPersistenceLive.pipe(Layer.provide(symmyWorkerStaffWritersLive))),
    SymmyJobExecutionPersistence,
  );
  const persistence = Layer.succeed(
    SymmyJobExecutionPersistence,
    SymmyJobExecutionPersistence.of({
      storeFor: (transaction, tenantId) => {
        const store = live.storeFor(transaction, tenantId);
        return {
          ...store,
          claim: (...args) => measure('claim', store.claim(...args)),
          load: (...args) => measure('load', store.load(...args)),
          settle: (...args) => measure('settle', store.settle(...args)),
        };
      },
    }),
  );
  return { persistence, timing };
});

it.live(
  'finishes one job of the batch limit with dependent effects through deferred deliveries only',
  () =>
    Effect.scoped(
      Effect.gen(function* fullSizeExecution() {
        const owner = makeNativeExecutionRegistration(outboxWorkers);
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
        yield* provisionFixtureStaffSearch({
          adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
          principalId: fixture.systemId,
          snapshot,
          tenantId: fixture.tenantId,
        });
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
        const kid = 'full-size-symmy-worker';
        const issuer = 'https://full-size-symmy-worker.ontos.test';
        const jwks = JSON.stringify({
          keys: [{ ...pair.publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid, use: 'sig' }],
        });
        const verifier = bindGatewayPrincipalVerifier('symmy-integration', ultramodernApiMarker);
        const freshPrincipal = Effect.fn('SymmyFullSizeJob.freshPrincipal')(function* freshPrincipal() {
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
        const effects = effectKeys.map((effectKey, step) => {
          const effect = { effectKey, operation: fixtureOperation, originalTarget };
          const previous = effectKeys[step - 1];
          return previous === undefined ? effect : Object.assign(effect, { dependsOn: [previous] });
        });
        const plan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
          items: Array.from({ length: SYMMY_BATCH_MAX_PLAN_ITEMS }, (_item, index) => ({
            effects,
            itemKey: `item-${index}`,
            source: {
              entityKind: 'internal-fixture',
              issuerId: 'full-size-fixture-issuer',
              sourceNamespace: 'full-size-test',
              sourceRecordId: `record-${index}`,
            },
          })),
        });
        const effectCount = SYMMY_BATCH_MAX_PLAN_ITEMS * effectKeys.length;
        yield* admin`insert into symmy_integration.job_routes
          (tenant_id, principal_id, active, fixture_ids, fixture_plan, mapping_version, route_key, route_revision)
          values (${fixture.tenantId}, ${fixture.integrationId}, true, array['full-size'], ${JSON.stringify(plan)}::jsonb, 'map-v1', 'customersBatch', 'route-v1')`;

        const runtimeLayer = nativeGovernedRuntimes(isolated.connections.runtime, snapshot, owner.registration);
        const receipt = yield* Effect.gen(function* admitJob() {
          const runtime = yield* ActionRuntime;
          return yield* runtime.runAction({
            payload: yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
              fixtureId: 'full-size',
              idempotencyKey: 'full-size-1',
              routeKey: 'customersBatch',
            }),
            principal: yield* freshPrincipal(),
            registration: admitSymmyJobAction,
            transport: { correlationId: randomUUID(), idempotencyKey: randomUUID() },
          });
        }).pipe(Effect.provide(runtimeLayer), Effect.provide(symmyWorkerStaffWritersLive), Effect.scoped);

        const executed = new Map<string, number>();
        let recoveries = 0;
        const adapters = {
          adapters: [
            {
              execute: ({ effect }: SymmyEffectAdapterInput) =>
                Effect.sync(() => {
                  executed.set(effect.ref.effectId, (executed.get(effect.ref.effectId) ?? 0) + 1);
                  return {
                    effectId: effect.ref.effectId,
                    owner: effect.ref.operation.moduleId,
                    status: 'accepted_change' as const,
                  };
                }),
              operation: fixtureOperation,
              recover: () =>
                Effect.sync(() => {
                  recoveries += 1;
                  return { status: 'unavailable' as const };
                }),
            },
          ],
        };

        // Every delivery gets fresh pools and worker services, claimed by the native Core entry.
        const deliver = (cycle: number, now: Date | undefined) =>
          Effect.scoped(
            Effect.gen(function* deliverCycle() {
              const runtime = yield* PgClient.make({
                url: Redacted.make(isolated.connections.runtime.connectionString),
              });
              const executor = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
              const database = { executor };
              const identity = yield* SymmyWorkerIdentity.pipe(
                Effect.provide(SymmyWorkerIdentityLive.pipe(Layer.provide(SystemPrincipalContextResolverLive))),
                Effect.provideService(CoreDatabase, database),
              );
              const { persistence, timing } = yield* measuredPersistence;
              const workerLayer = SymmyJobWorkerLive.pipe(
                Layer.provideMerge(persistence),
                Layer.provideMerge(Layer.succeed(SymmyEffectAdapters, adapters)),
                Layer.provideMerge(Layer.succeed(SymmyWorkerIdentity, identity)),
                Layer.provideMerge(SymmyJobNotificationLive),
                Layer.provideMerge(SymmyJobNotificationStoreLive),
                Layer.provideMerge(privacyDispatchGatewayLive),
                Layer.provideMerge(OutboxWorkerTenantScopeLive),
                Layer.provideMerge(FetchHttpClient.layer),
                Layer.provideMerge(
                  Layer.succeed(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
                ),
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
              const claimAt = now ?? (yield* DateTime.nowAsDate);
              const claimOwner = `symmy-full-size-${cycle}`;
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
                          now: claimAt,
                          registrations: outboxWorkers,
                          subscriptions,
                        })
                        .pipe(Effect.provideContext(workerServices), signalCycleCompletion(completed)),
                  }),
                ),
                ownerRegistration: owner.registration,
                registrations: outboxWorkers,
                subscriptions,
              });
              yield* Effect.logInfo(`delivery ${cycle} starting at ${executed.size}/${effectCount} effects`);
              return yield* Deferred.await(completed).pipe(
                Effect.raceFirst(
                  entry
                    .runLoop({ config: { claimOwner, maxDeliveries: 1, pollIntervalMs: 1000 } })
                    .pipe(Effect.andThen(Effect.never)),
                ),
                Effect.tap(() => Effect.logInfo(`delivery ${cycle} indexed store ms: ${JSON.stringify(timing)}`)),
              );
            }),
          );

        const delivery = admin<{ readonly attempts: number; readonly availableAt: Date }>`
          select d.attempts_count as attempts, d.available_at as "availableAt"
          from core.outbox_deliveries d
          join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id
          join core.domain_events e on e.domain_event_id = m.domain_event_id
          where e.subject_resource_id = ${receipt.jobId}
        `;
        const startedAt = yield* Clock.currentTimeMillis;
        const durations: number[] = [];
        let wakeAt: Date | undefined;
        let finished = false;
        while (!finished && durations.length < 200) {
          const deliveryStartedAt = yield* Clock.currentTimeMillis;
          // The claim clock jumps to the deferred wake, so the proof does not sleep between deliveries.
          const result = yield* deliver(durations.length + 1, wakeAt);
          durations.push((yield* Clock.currentTimeMillis) - deliveryStartedAt);
          const [state] = yield* delivery;
          finished = result.succeeded === 1;
          yield* Effect.logInfo(
            `delivery ${durations.length}: ${durations.at(-1)} ms, ${executed.size}/${effectCount} effects called`,
          );
          expect(result).toMatchObject({ claimed: 1, dead: 0, failed: 0 });
          // A deferral gives its attempt back; only the delivery that finishes the job keeps one.
          expect(state?.attempts).toBe(finished ? 1 : 0);
          wakeAt = state === undefined ? undefined : DateTime.toDateUtc(DateTime.fromDateUnsafe(state.availableAt));
        }
        const wallTimeMs = (yield* Clock.currentTimeMillis) - startedAt;
        yield* Effect.logInfo(
          `full-size Symmy job: ${SYMMY_BATCH_MAX_PLAN_ITEMS} items, ${effectCount} effects, ${durations.length} deliveries, ${wallTimeMs} ms`,
        );

        expect(finished).toBe(true);
        expect(recoveries).toBe(0);
        expect(executed.size).toBe(effectCount);
        expect([...executed.values()].every((calls) => calls === 1)).toBe(true);
        const status = yield* Effect.gen(function* pollJob() {
          const runtime = yield* ReadRuntime;
          return yield* runtime.runRead({
            input: { jobId: receipt.jobId },
            principal: yield* freshPrincipal(),
            registration: symmyJobStatusRead,
            transport: { correlationId: randomUUID() },
          });
        }).pipe(Effect.provide(runtimeLayer), Effect.scoped);
        expect(status.phase).toBe('completed_all');
        assert.isDefined(status.items);
        expect(status.items).toHaveLength(SYMMY_BATCH_MAX_PLAN_ITEMS);
        expect(
          status.items.every(
            (item) => item.effects.length === effectKeys.length && summarizeSymmyItemOutcome(item) === 'accepted',
          ),
        ).toBe(true);
        const [settled] = yield* admin<{ readonly settled: number; readonly total: number }>`
          select count(*)::integer as total, count(*) filter (where state = 'settled')::integer as settled
          from symmy_integration.job_effects where job_id = ${receipt.jobId}
        `;
        expect(settled).toEqual({ settled: effectCount, total: effectCount });
        expect((yield* isolated.composition.observe()).pendingDurableWork).toEqual([]);
      }),
    ).pipe(Effect.provide(services)),
  900_000,
);
