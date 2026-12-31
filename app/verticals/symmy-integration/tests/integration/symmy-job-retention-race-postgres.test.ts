import { PrivacyMeasureHandoffSchema } from '@app/privacy/domain/privacy-measure-handoff';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { FetchHttpClient } from 'effect/http';
import { SymmyJobPrivacy } from '../../src/services/symmy-job-privacy.service.ts';
import { symmyJobRetentionService } from '../../src/services/symmy-job-retention.service.ts';
import { TestClock } from 'effect/testing';
import { SymmyEffectIdSchema, SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import { loadDatabaseConnectionPair, TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { installOperationalScope } from '@app/core-runtime/testing/actions';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Deferred, Duration, Effect, Fiber, Layer, Redacted, Schedule, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { assert, expect, it } from 'effect-rstest';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import {
  SymmyJobRetentionPolicySchema,
  symmyJobIntentContentRef,
  symmyJobResourceRef,
} from '../../shared/domain/symmy-job-retention.ts';
import {
  symmyImportJobs,
  symmyIntegrationRelations,
  symmyJobEffects,
  symmyJobNotifications,
  symmyJobRetentionTombstones,
  symmyJobRoutes,
  symmyRouteRetentionPolicies,
  symmyShopCopies,
} from '../../src/db/schema.ts';
import { symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import { symmyJobStoreFactory } from '../../src/persistence/symmy-job-store.ts';
import { symmyJobRetentionStore } from '../../src/services/symmy-job-retention-store.ts';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const FIXTURE_DATABASE_IDENTITY_ENROLLMENT = defineDatabaseIdentityEnrollment([]);

const pidSchema = Schema.Tuple([Schema.Struct({ pid: Schema.Int })]);
const makeFixture = Effect.fn('RetentionRaceFixture.make')(function* nativeRaceFixture(
  operation: { readonly entrypointKey: string; readonly moduleId: string },
  /** The company the route, and so its job, is for; none by default. */
  company?: string,
) {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* PgClient.makeClient({ url: Redacted.make(connections.admin.connectionString) });
  const first = yield* PgClient.makeClient({ url: Redacted.make(connections.runtime.connectionString) });
  const second = yield* PgClient.makeClient({ url: Redacted.make(connections.runtime.connectionString) });
  const adminDb = yield* makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(
    Effect.provideService(PgClient.PgClient, admin),
  );
  const firstDb = yield* makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(
    Effect.provideService(PgClient.PgClient, first),
  );
  const secondDb = yield* makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(
    Effect.provideService(PgClient.PgClient, second),
  );
  const tenantId = crypto.randomUUID();
  const principalId = crypto.randomUUID();
  const routeId = crypto.randomUUID();
  const tenantScope: OperationalScope = {
    ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: crypto.randomUUID(),
      authContextRef: 'better-auth-api-key:internal-retention-race',
      authMethod: 'api_key',
      principalId,
      tenantId,
    })),
    audience: 'symmy-integration',
    correlationId: 'internal-retention-race',
  };
  const scope: OperationalScope = company === undefined ? tenantScope : { ...tenantScope, legalEntityId: company };
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* cleanup() {
      yield* adminDb.delete(symmyJobRetentionTombstones).where(eq(symmyJobRetentionTombstones.tenantId, tenantId));
      yield* adminDb.delete(symmyJobNotifications).where(eq(symmyJobNotifications.tenantId, tenantId));
      yield* adminDb.delete(symmyJobEffects).where(eq(symmyJobEffects.tenantId, tenantId));
      yield* adminDb.delete(symmyShopCopies).where(eq(symmyShopCopies.tenantId, tenantId));
      yield* adminDb.delete(symmyImportJobs).where(eq(symmyImportJobs.tenantId, tenantId));
      yield* adminDb.delete(symmyRouteRetentionPolicies).where(eq(symmyRouteRetentionPolicies.tenantId, tenantId));
      yield* adminDb.delete(symmyJobRoutes).where(eq(symmyJobRoutes.tenantId, tenantId));
    }).pipe(Effect.orDie),
  );
  const plan = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    items: [
      {
        effects: [
          {
            effectKey: 'catalog',
            operation: { ...operation, schemaVersion: '1' },
          },
        ],
        itemKey: 'internal-row',
        source: {
          entityKind: 'PRODUCT',
          issuerId: 'internal-issuer',
          sourceNamespace: 'internal-space',
          sourceRecordId: 'internal-record',
        },
      },
    ],
  });
  yield* adminDb.insert(symmyJobRoutes).values({
    active: true,
    fixtureIds: ['internal-race'],
    fixturePlan: plan,
    legalEntityId: company ?? null,
    lifecyclePolicy: { policyId: 'race-retention', revision: 'v1' },
    mappingVersion: 'v1',
    principalId,
    routeId,
    routeKey: 'productsBatch',
    routeRevision: 'v1',
    tenantId,
  });
  const admitted = yield* firstDb.transaction((tx) =>
    installOperationalScope(tx, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
      Effect.flatMap((executor) => symmyJobStoreFactory(executor, scope)),
      Effect.flatMap((store) =>
        store.admit({ fixtureId: 'internal-race', idempotencyKey: 'internal-race', routeKey: 'productsBatch' }),
      ),
    ),
  );
  const effects = yield* adminDb
    .select({ effectId: symmyJobEffects.effectId })
    .from(symmyJobEffects)
    .where(eq(symmyJobEffects.jobId, admitted.jobId));
  const [effect] = yield* Schema.decodeUnknownEffect(Schema.Tuple([Schema.Struct({ effectId: SymmyEffectIdSchema })]))(
    effects,
  );
  const policy = yield* Schema.decodeUnknownEffect(SymmyJobRetentionPolicySchema)({
    governanceLegalEntityId: company ?? crypto.randomUUID(),
    policyId: 'race-retention',
    retentionMs: 1,
    revision: 'v1',
    routeId,
    targetLegalEntityId: company ?? null,
    tenantId,
  });
  const governanceScope = { ...scope, legalEntityId: policy.governanceLegalEntityId };
  const purgeInput = {
    authority: {
      authorityReceiptRef: 'internal-approved-disposition',
      authorityRevision: '1',
      contentScopeRef: symmyJobIntentContentRef(admitted.jobId),
      resourceRef: symmyJobResourceRef(admitted.jobId),
      status: 'CURRENT_APPROVED' as const,
    },
    jobId: admitted.jobId,
    policy,
  };
  return {
    admin,
    adminDb,
    effectId: effect.effectId,
    first,
    firstDb,
    governanceScope,
    jobId: admitted.jobId,
    purgeInput,
    scope,
    second,
    secondDb,
  };
});

const fixture = makeFixture({ entrypointKey: 'commerce.catalog.create-product', moduleId: 'commerce.catalog' });

// Postgres publishes the lock wait in pg_blocking_pids only once the waiting backend has registered
// it, which is not bounded by a number of round trips. The wait therefore runs on the live clock with
// a real wall-clock deadline instead of a fixed attempt count that a loaded runner can exhaust while
// the product code is behaving correctly.
const nativeLockWaitPoll = Schedule.spaced(Duration.millis(20));
const nativeLockWaitDeadline = Duration.seconds(30);
const awaitNativeLockWait = (state: Effect.Success<typeof fixture>, blockerPid: number, blockedPid: number) =>
  Effect.gen(function* observeNativeLockWait() {
    const observed = yield* state.admin<{
      blocked: boolean;
    }>`select ${blockerPid}::integer=any(pg_blocking_pids(${blockedPid}::integer)) as blocked`;
    if (observed[0]?.blocked === true) {
      return true;
    }
    return yield* Effect.fail('native_lock_wait_unregistered' as const);
  }).pipe(
    Effect.retry(nativeLockWaitPoll),
    Effect.timeoutOrElse({ duration: nativeLockWaitDeadline, orElse: () => Effect.succeed(false) }),
    TestClock.withLive,
  );

/** The result of the wait, or at once the failure of the session it waits for. One that ended early never gets there. */
const whileRunning = <A, E, B, F>(session: Fiber.Fiber<B, F>, wait: Effect.Effect<A, E>) =>
  Effect.raceFirst(
    wait,
    Fiber.join(session).pipe(Effect.andThen(Effect.die('The session ended before it was seen waiting'))),
  );

/**
 * A claim holds its effect, the purge of the same job waits for it, and the claim then writes the record of the shop
 * copy, whose foreign key locks the job the purge holds. A third session holds the effect until both wait in that order.
 */
const claimDuringPurgeScenario = Effect.fn('RetentionRace.claimDuringPurge')(function* claimDuringPurge(
  claimed: 'alone' | 'together',
) {
  const company = crypto.randomUUID();
  const state = yield* makeFixture(
    { entrypointKey: 'commerce.pricing.define-price', moduleId: 'commerce.pricing' },
    company,
  );
  const { tenantId } = state.scope;
  const claimStarted = yield* Deferred.make<number>();
  const purgeStarted = yield* Deferred.make<number>();
  const token = crypto.randomUUID();
  const claim = state.firstDb.transaction((tx) =>
    Effect.gen(function* claimTransaction() {
      const executor = yield* installOperationalScope(tx, state.scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const [{ pid }] = yield* Schema.decodeUnknownEffect(pidSchema)(
        yield* state.first<{ pid: number }>`select pg_backend_pid() as pid`,
      );
      yield* Deferred.succeed(claimStarted, pid);
      const store = symmyJobExecutionStore(executor);
      if (claimed === 'alone') {
        return (yield* store.claim(state.jobId, state.effectId, token)).mode;
      }
      return (yield* store.claimCall(state.jobId, [state.effectId], token)).get(state.effectId)?.mode;
    }),
  );
  const purge = state.secondDb.transaction((tx) =>
    Effect.gen(function* purgeTransaction() {
      const executor = yield* installOperationalScope(tx, state.governanceScope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const [{ pid }] = yield* Schema.decodeUnknownEffect(pidSchema)(
        yield* state.second<{ pid: number }>`select pg_backend_pid() as pid`,
      );
      yield* Deferred.succeed(purgeStarted, pid);
      return yield* symmyJobRetentionStore(executor).purge(state.purgeInput);
    }),
  );
  // Both sessions end with the test, before its rows are deleted: a failure first gives up the lock of the holder.
  const testScope = yield* Effect.scope;
  const [claiming, purging] = yield* state.adminDb.transaction((holder) =>
    Effect.gen(function* holdEffect() {
      yield* holder.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`);
      const [{ pid: holderPid }] = yield* Schema.decodeUnknownEffect(pidSchema)(
        yield* state.admin<{ pid: number }>`select pg_backend_pid() as pid from symmy_integration.job_effects
          where tenant_id = ${tenantId} and effect_id = ${state.effectId} for update`,
      );
      const claimSession = yield* claim.pipe(Effect.forkIn(testScope));
      const claimPid = yield* whileRunning(claimSession, Deferred.await(claimStarted));
      expect(yield* whileRunning(claimSession, awaitNativeLockWait(state, holderPid, claimPid))).toBe(true);
      const purgeSession = yield* purge.pipe(Effect.forkIn(testScope));
      const purgePid = yield* whileRunning(purgeSession, Deferred.await(purgeStarted));
      // The purge has the job by now: it stands behind the claim for the effect.
      expect(yield* whileRunning(purgeSession, awaitNativeLockWait(state, claimPid, purgePid))).toBe(true);
      return [claimSession, purgeSession] as const;
    }),
  );
  // Neither is cancelled: the record is written while the purge waits, which then finds the claim and keeps the job.
  const [mode, purged] = yield* Effect.all([Fiber.join(claiming), Fiber.join(purging)], { concurrency: 2 }).pipe(
    Effect.timeout(nativeLockWaitDeadline),
    TestClock.withLive,
  );
  expect(mode).toBe('execute');
  expect(purged).toBe('BLOCKED');
  const [effect, ...otherEffects] = yield* state.adminDb
    .select({
      claimToken: symmyJobEffects.claimToken,
      leaseUntil: symmyJobEffects.leaseUntil,
      state: symmyJobEffects.state,
      version: symmyJobEffects.version,
    })
    .from(symmyJobEffects)
    .where(eq(symmyJobEffects.tenantId, tenantId));
  expect(otherEffects).toEqual([]);
  assert.isDefined(effect);
  expect(effect).toMatchObject({ claimToken: token, leaseUntil: expect.any(Date), state: 'attempting' });
  // The trigger of the claim wrote it: it names the very effect and waits for the lease of this claim.
  const records = yield* state.adminDb
    .select({
      effectId: symmyShopCopies.effectId,
      jobId: symmyShopCopies.jobId,
      legalEntityId: symmyShopCopies.legalEntityId,
      retryAt: symmyShopCopies.retryAt,
    })
    .from(symmyShopCopies)
    .where(eq(symmyShopCopies.tenantId, tenantId));
  expect(records).toEqual([
    { effectId: state.effectId, jobId: state.jobId, legalEntityId: company, retryAt: effect.leaseUntil },
  ]);
  // The claim alone kept the job: once its step ended, the very same purge erases it.
  const settled = yield* state.firstDb.transaction((tx) =>
    Effect.gen(function* settleClaim() {
      const executor = yield* installOperationalScope(tx, state.scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      return yield* symmyJobExecutionStore(executor).settle(state.jobId, state.effectId, token, effect.version, {
        effectId: state.effectId,
        owner: 'commerce.pricing',
        status: 'denied',
      });
    }),
  );
  expect(settled).toBe(true);
  expect(yield* purge).toBe('PURGED');
});

const createdTextScenario = Effect.gen(function* createdText() {
  const state = yield* fixture;
  const native = {
    _tag: 'ProductCreated',
    actionInvocationId: crypto.randomUUID(),
    initialVariantRef: { resourceId: crypto.randomUUID() },
    productRef: { resourceId: crypto.randomUUID() },
  };
  const receipt = JSON.stringify({ ...native, creation: { description: 'Erased words', name: 'Erased name' } });
  // Written past the routines that pin a receipt: only what the purge leaves of it is under test.
  yield* state.adminDb.transaction((tx) =>
    Effect.gen(function* settleCreated() {
      yield* tx.execute(sql`set local session_replication_role = replica`);
      yield* tx.execute(sql`update symmy_integration.job_effects set state = 'settled',
        owner_receipt = ${receipt}::jsonb, outcome = jsonb_build_object('effectId', effect_id,
          'owner', 'commerce.catalog', 'status', 'accepted_change')
        where effect_id = ${state.effectId}`);
    }),
  );
  const purge = state.secondDb.transaction((tx) =>
    installOperationalScope(tx, state.governanceScope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
      Effect.flatMap((executor) => symmyJobRetentionStore(executor).purge(state.purgeInput)),
    ),
  );
  expect(yield* purge).toBe('PURGED');
  const [left] = yield* state.adminDb
    .select({ receipt: symmyJobEffects.ownerReceipt })
    .from(symmyJobEffects)
    .where(eq(symmyJobEffects.effectId, state.effectId));
  expect(JSON.stringify(left?.receipt)).not.toContain('Erased');
  expect(left).toEqual({ receipt: native });
});

const zeroEffectJobScenario = Effect.gen(function* zeroEffectJob() {
  const state = yield* fixture;
  const { routeId } = state.purgeInput.policy;
  const insertJob = (items: readonly unknown[]) =>
    Effect.gen(function* insertPlannedJob() {
      const jobId = crypto.randomUUID();
      // A distinct 64-digit hex digest per job, as the admission stores a SHA-256.
      const digest = jobId.replaceAll('-', '').repeat(2);
      const plan = JSON.stringify({ items });
      yield* state.admin`insert into symmy_integration.import_jobs(job_id,tenant_id,route_id,route_key,route_revision,mapping_version,principal_id,fixture_id,idempotency_digest,intent_digest,phase,execution_plan)
          values(${jobId},${state.scope.tenantId},${routeId},'productsBatch','v1','v1',${state.scope.principalId},'internal-race',${digest},${digest},'admitted',${plan}::jsonb)`;
      return jobId;
    });
  const purgeJob = (jobId: string) =>
    state.secondDb.transaction((tx) =>
      installOperationalScope(tx, state.governanceScope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
        Effect.flatMap((executor) =>
          symmyJobRetentionStore(executor).purge({
            ...state.purgeInput,
            authority: {
              ...state.purgeInput.authority,
              contentScopeRef: symmyJobIntentContentRef(jobId),
              resourceRef: symmyJobResourceRef(jobId),
            },
            jobId,
          }),
        ),
      ),
    );
  // An ERP batch of customers the owner never named: one item, refused for missing context, and no effect row.
  const unsupported = yield* insertJob([
    {
      effects: [],
      itemId: crypto.randomUUID(),
      itemKey: 'membership-0',
      unsupportedBranches: [{ branchId: crypto.randomUUID(), branchKey: 'customer', kind: 'CustomerHint' }],
    },
  ]);
  expect(yield* purgeJob(unsupported)).toBe('PURGED');
  const [tombstone] = yield* state.adminDb
    .select({ retained: symmyJobRetentionTombstones.retainedEffectIds })
    .from(symmyJobRetentionTombstones)
    .where(eq(symmyJobRetentionTombstones.jobId, unsupported));
  expect(tombstone?.retained).toEqual([]);
  const [erased] = yield* state.admin<{
    plan: unknown;
  }>`select execution_plan as plan from symmy_integration.import_jobs where job_id=${unsupported}`;
  expect(erased?.plan).toMatchObject({
    items: [{ effects: [], unsupportedBranches: [{ kind: 'CustomerHint' }] }],
  });
  expect(JSON.stringify(erased?.plan)).not.toContain('membership-0');
  // A part of a request refused for good pins no plan. It is purged once, and keeps the refusal its status answers.
  const refused = crypto.randomUUID();
  const planless = crypto.randomUUID();
  const digest = refused.replaceAll('-', '').repeat(2);
  const refusal = JSON.stringify({ reason: 'privacy_use_refused', status: 'denied' });
  yield* state.admin`insert into symmy_integration.import_jobs(job_id,tenant_id,route_id,route_key,route_revision,mapping_version,principal_id,fixture_id,idempotency_digest,intent_digest,phase,request_digest,request_part,request_parts,request_body_digest,refusal,refused_items)
        values(${refused},${state.scope.tenantId},${routeId},'productsBatch','v1','v1',${state.scope.principalId},'internal-race',${digest},${digest},'admitted',${digest},1,2,${digest},${refusal}::jsonb,3)`;
  expect(yield* purgeJob(refused)).toBe('PURGED');
  expect(yield* purgeJob(refused)).toBe('ALREADY_PURGED');
  const [kept] = yield* state.adminDb
    .select({
      executionPlan: symmyImportJobs.executionPlan,
      refusal: symmyImportJobs.refusal,
      refusedItems: symmyImportJobs.refusedItems,
      retained: symmyJobRetentionTombstones.retainedEffectIds,
    })
    .from(symmyImportJobs)
    .innerJoin(symmyJobRetentionTombstones, eq(symmyJobRetentionTombstones.jobId, symmyImportJobs.jobId))
    .where(eq(symmyImportJobs.jobId, refused));
  expect(kept).toEqual({
    executionPlan: null,
    refusal: { reason: 'privacy_use_refused', status: 'denied' },
    refusedItems: 3,
    retained: [],
  });
  // Any other job without a plan is still not understood.
  const planlessDigest = planless.replaceAll('-', '').repeat(2);
  yield* state.admin`insert into symmy_integration.import_jobs(job_id,tenant_id,route_id,route_key,route_revision,mapping_version,principal_id,fixture_id,idempotency_digest,intent_digest,phase)
        values(${planless},${state.scope.tenantId},${routeId},'productsBatch','v1','v1',${state.scope.principalId},'internal-race',${planlessDigest},${planlessDigest},'admitted')`;
  expect(yield* purgeJob(planless)).toBe('BLOCKED');
  // A plan that pins an effect with no effect row is inconsistent: retention refuses it rather than guess.
  const inconsistent = yield* insertJob([
    { effects: [{ effectKey: 'catalog' }], itemId: crypto.randomUUID(), itemKey: 'internal-row' },
  ]);
  expect(yield* purgeJob(inconsistent)).toBe('BLOCKED');
});

const scopeBoundaryScenario = Effect.gen(function* scopeBoundary() {
  const state = yield* fixture;
  let privacyCalls = 0;
  let approved = false;
  const handoff = yield* Schema.decodeUnknownEffect(PrivacyMeasureHandoffSchema)({
    contentScopeRefs: [symmyJobIntentContentRef(state.jobId)],
    controllerObligationRef: null,
    dispositionDecision: 'DELETE',
    expectedEvidenceRefs: [],
    idempotencyKey: 'internal-scope-check',
    kind: 'DELETE',
    measureId: 'internal-scope-measure',
    owningCapability: 'integration.symmy',
    preconditionRefs: [],
    requestedAt: '2026-11-07T00:00:00.000Z',
    requestedResult: 'Exact operational payload',
    resourceRefs: [symmyJobResourceRef(state.jobId)],
    right: 'ERASURE',
    sourceDecisionRef: 'internal-scope-decision',
    sourceDecisionRevision: 1,
    subjectRef: 'internal-scope-subject',
    taskId: 'internal-scope-task',
    tenantId: state.scope.tenantId,
  });
  let configuredTarget: string | null = null;
  const privacy = SymmyJobPrivacy.of({
    current: () =>
      Effect.sync(() => {
        privacyCalls += 1;
        return approved
          ? {
              authorityReceiptRef: 'internal-scope-decision',
              sourceDecisionRevision: 1,
              status: 'CURRENT_APPROVED' as const,
            }
          : { status: 'BLOCKED' as const };
      }),
  });
  const companyA = state.purgeInput.policy.governanceLegalEntityId;
  const companyB = yield* Schema.decodeUnknownEffect(LegalEntityIdSchema)(crypto.randomUUID());
  // The route's retention is route data, written here by the administrative login with the target under test.
  const configure = Effect.suspend(() =>
    state.adminDb
      .delete(symmyRouteRetentionPolicies)
      .where(eq(symmyRouteRetentionPolicies.tenantId, state.purgeInput.policy.tenantId))
      .pipe(
        Effect.andThen(
          state.adminDb.insert(symmyRouteRetentionPolicies).values({
            governanceLegalEntityId: state.purgeInput.policy.governanceLegalEntityId,
            policyId: state.purgeInput.policy.policyId,
            retentionMs: state.purgeInput.policy.retentionMs,
            revision: state.purgeInput.policy.revision,
            routeId: state.purgeInput.policy.routeId,
            targetLegalEntityId: configuredTarget,
            tenantId: state.purgeInput.policy.tenantId,
          }),
        ),
      ),
  );
  const run = (scope: OperationalScope) =>
    configure.pipe(
      Effect.andThen(
        state.firstDb
          .transaction((tx) =>
            installOperationalScope(tx, scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
              Effect.flatMap((executor) => symmyJobRetentionService(executor, scope)),
              Effect.flatMap((service) => service.purge(handoff)),
              Effect.map((result) => result.status),
            ),
          )
          .pipe(Effect.provideService(SymmyJobPrivacy, privacy)),
      ),
    );
  const wrong = yield* run({ ...state.scope, legalEntityId: companyB }).pipe(Effect.flip);
  expect(wrong).toMatchObject({ code: 'retention_scope_denied' });
  expect(privacyCalls).toBe(0);
  expect(yield* run(state.scope).pipe(Effect.flip)).toMatchObject({ code: 'retention_scope_denied' });
  expect(privacyCalls).toBe(0);
  expect(yield* run(state.governanceScope)).toBe('BLOCKED');
  expect(privacyCalls).toBe(1);
  // The provider is deliberately denied here; this tests the owner's native scoped selection, not Privacy grant acceptance.
  yield* state.adminDb
    .update(symmyImportJobs)
    .set({ legalEntityId: companyA })
    .where(eq(symmyImportJobs.jobId, state.jobId));
  expect(yield* run(state.governanceScope).pipe(Effect.flip)).toMatchObject({ code: 'retention_scope_denied' });
  expect(privacyCalls).toBe(1);
  configuredTarget = companyA;
  expect(yield* run({ ...state.scope, legalEntityId: companyB }).pipe(Effect.flip)).toMatchObject({
    code: 'retention_scope_denied',
  });
  expect(privacyCalls).toBe(1);
  expect(yield* run({ ...state.scope, legalEntityId: companyA })).toBe('BLOCKED');
  expect(privacyCalls).toBe(2);
  // TestClock is before native admittedAt: even approved eligibility cannot cancel execution before retention expires.
  approved = true;
  expect(yield* run({ ...state.scope, legalEntityId: companyA })).toBe('BLOCKED');
  expect(privacyCalls).toBe(3);
  expect(
    yield* state.adminDb
      .select()
      .from(symmyJobRetentionTombstones)
      .where(eq(symmyJobRetentionTombstones.jobId, state.jobId)),
  ).toHaveLength(0);
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer))((suite) => {
  for (const order of ['CLAIM_FIRST', 'PURGE_FIRST'] as const) {
    suite.effect(`serializes native ${order} with an independently blocked connection`, () =>
      Effect.gen(function* verifyRace() {
        // INTERNAL_CONTRACT owner persistence proof: both connections invoke real scoped production routines.
        const state = yield* fixture;
        const firstReady = yield* Deferred.make<number>();
        const releaseFirst = yield* Deferred.make<boolean>();
        const secondReady = yield* Deferred.make<number>();
        const token = crypto.randomUUID();
        const firstFiber = yield* Effect.forkChild(
          state.firstDb.transaction((tx) =>
            Effect.gen(function* firstTransaction() {
              const executor = yield* installOperationalScope(
                tx,
                order === 'CLAIM_FIRST' ? state.scope : state.governanceScope,
                FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
              );
              const [pid] = yield* Schema.decodeUnknownEffect(pidSchema)(
                yield* state.first<{ pid: number }>`select pg_backend_pid() as pid`,
              );
              const result =
                order === 'CLAIM_FIRST'
                  ? yield* symmyJobExecutionStore(executor).claim(state.jobId, state.effectId, token)
                  : yield* symmyJobRetentionStore(executor).purge(state.purgeInput);
              yield* Deferred.succeed(firstReady, pid.pid);
              yield* Deferred.await(releaseFirst);
              return result;
            }),
          ),
        );
        const firstPid = yield* Deferred.await(firstReady);
        const secondFiber = yield* Effect.forkChild(
          state.secondDb.transaction((tx) =>
            Effect.gen(function* secondTransaction() {
              const executor = yield* installOperationalScope(
                tx,
                order === 'CLAIM_FIRST' ? state.governanceScope : state.scope,
                FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
              );
              const [pid] = yield* Schema.decodeUnknownEffect(pidSchema)(
                yield* state.second<{ pid: number }>`select pg_backend_pid() as pid`,
              );
              yield* Deferred.succeed(secondReady, pid.pid);
              return order === 'CLAIM_FIRST'
                ? yield* symmyJobRetentionStore(executor).purge(state.purgeInput)
                : yield* symmyJobExecutionStore(executor).claim(state.jobId, state.effectId, crypto.randomUUID());
            }),
          ),
        );
        const secondPid = yield* Deferred.await(secondReady);
        const blocked = yield* awaitNativeLockWait(state, firstPid, secondPid).pipe(
          Effect.ensuring(Deferred.succeed(releaseFirst, true)),
        );
        expect(blocked).toBe(true);
        const [firstResult, secondResult] = yield* Effect.all([Fiber.join(firstFiber), Fiber.join(secondFiber)], {
          concurrency: 2,
        });
        if (order === 'CLAIM_FIRST') {
          expect(firstResult).toMatchObject({ mode: 'execute' });
          expect(secondResult).toBe('BLOCKED');
          const rows = yield* state.adminDb
            .select({ state: symmyJobEffects.state })
            .from(symmyJobEffects)
            .where(eq(symmyJobEffects.effectId, state.effectId));
          expect(rows).toEqual([{ state: 'attempting' }]);
          // Lease expiry makes the effect recoverable, not disposable. The owner might already have committed.
          yield* state.admin`update symmy_integration.job_effects set lease_until=clock_timestamp()-interval '1 second'
          where tenant_id=${state.scope.tenantId} and effect_id=${state.effectId}`;
          const purge = state.secondDb.transaction((tx) =>
            installOperationalScope(tx, state.governanceScope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT).pipe(
              Effect.flatMap((executor) => symmyJobRetentionStore(executor).purge(state.purgeInput)),
            ),
          );
          expect(yield* purge).toBe('BLOCKED');
          const recoveryToken = crypto.randomUUID();
          yield* state.firstDb.transaction((tx) =>
            Effect.gen(function* recover() {
              const store = symmyJobExecutionStore(
                yield* installOperationalScope(tx, state.scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
              );
              const recovery = yield* store.claim(state.jobId, state.effectId, recoveryToken);
              expect(recovery.mode).toBe('recover');
              expect(yield* store.markIndeterminate(state.jobId, state.effectId, recoveryToken, recovery.version)).toBe(
                true,
              );
            }),
          );
          expect(yield* purge).toBe('BLOCKED');
          const tombstones = state.adminDb
            .select()
            .from(symmyJobRetentionTombstones)
            .where(eq(symmyJobRetentionTombstones.jobId, state.jobId));
          expect(yield* tombstones).toHaveLength(0);
          // Once recovery reconciles the owner's outcome, the approved disposition erases the intent and keeps the outcome.
          const reconciledToken = crypto.randomUUID();
          yield* state.firstDb.transaction((tx) =>
            Effect.gen(function* reconcile() {
              const store = symmyJobExecutionStore(
                yield* installOperationalScope(tx, state.scope, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
              );
              const recovery = yield* store.claim(state.jobId, state.effectId, reconciledToken);
              expect(recovery.mode).toBe('recover');
              const outcome = yield* Schema.decodeUnknownEffect(SymmyEffectOutcomeSchema)({
                effectId: state.effectId,
                owner: 'commerce.catalog',
                status: 'accepted_change',
              });
              expect(yield* store.settle(state.jobId, state.effectId, reconciledToken, recovery.version, outcome)).toBe(
                true,
              );
            }),
          );
          expect(yield* purge).toBe('PURGED');
          expect(yield* tombstones).toHaveLength(1);
          const settled = yield* state.adminDb
            .select({ effect: symmyJobEffects.effect, outcome: symmyJobEffects.outcome, state: symmyJobEffects.state })
            .from(symmyJobEffects)
            .where(eq(symmyJobEffects.effectId, state.effectId));
          expect(settled).toMatchObject([{ outcome: { status: 'accepted_change' }, state: 'settled' }]);
          expect(JSON.stringify(settled)).not.toContain('internal-record');
        } else {
          expect(firstResult).toBe('PURGED');
          expect(secondResult).toMatchObject({ mode: 'blocked' });
          const rows = yield* state.adminDb
            .select({ effect: symmyJobEffects.effect })
            .from(symmyJobEffects)
            .where(eq(symmyJobEffects.effectId, state.effectId));
          expect(JSON.stringify(rows)).toContain('ERASED.');
          expect(JSON.stringify(rows)).not.toContain('internal-record');
        }
      }).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make), withStandInDatabaseClock),
    );
  }

  for (const claimed of ['alone', 'together'] as const) {
    suite.effect(`lets a price step claimed ${claimed} write its shop copy record while a purge waits for it`, () =>
      claimDuringPurgeScenario(claimed).pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
      ),
    );
  }

  suite.effect('erases the text a created product was given from its receipt, and keeps the ids of its owner', () =>
    createdTextScenario.pipe(
      Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      withStandInDatabaseClock,
    ),
  );

  suite.effect(
    'erases an admitted job that pins no owner effect, and blocks one whose plan pins effects it never wrote',
    () =>
      zeroEffectJobScenario.pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
      ),
  );

  suite.effect(
    'binds the immutable target scope and explicit verified Privacy governance scope before consulting Privacy',
    () =>
      scopeBoundaryScenario.pipe(
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
        withStandInDatabaseClock,
      ),
  );
});
