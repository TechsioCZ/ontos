/**
 * STABLE on 17 December 2026: a tenant module's delivery that failed and backs off for half an hour blocked every
 * release, including the one that fixes it, because the drain waited for an attempt due after its budget.
 *
 * A delivery that is merely waiting out a retry backoff is idle, not in flight. Under a worker descriptor the next
 * release ships unchanged (and a versioned topic), it crosses the release boundary: the publication proceeds and the
 * next release's own Outbox host runs its next attempt, once, at `available_at`. Under a changed descriptor the
 * publication is still refused before durable admission closes, with the supported action named. A claimed delivery
 * blocks transfer until it finishes or publication revokes its claim.
 */
import { createHash } from 'node:crypto';

import { applicationCompositionContentRevision, DATABASE_POOLS } from '@app/core-runtime';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import {
  Context,
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CoreDatabase, makeCoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import type { CoreDbExecutor } from '../../packages/core-runtime/src/db/types.ts';
import {
  applicationCompositionAuthority,
  domainEvents,
  outboxAttempts,
  outboxDeliveries,
  outboxDeliveryResolutions,
  outboxMessages,
  tenantModuleStates,
  tenants,
} from '../../packages/core-runtime/src/db/schema.ts';
import {
  ApplicationCompositionAuthorityError,
  countDrainBlockers,
  releaseCarryOverSets,
  releaseOutboxSubscriptions,
} from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
  validateActiveApplicationCompositionSnapshot,
} from '../../packages/core-runtime/src/modules/active-application-composition.ts';
import type { ActiveApplicationCompositionSnapshot } from '../../packages/core-runtime/src/modules/active-application-composition.ts';
import { OntosModuleDeploymentContractSchema } from '../../packages/core-runtime/src/modules/manifest.ts';
import {
  LegacyCompletionPublication,
  LegacyCompletionTransactionIdSchema,
} from '../../packages/core-runtime/src/modules/legacy-completion-publication.ts';
import { defineTenantModuleEntrypoint } from '../../packages/core-runtime/src/modules/module-entrypoint.ts';
import {
  defineOutboxWorker,
  extractOutboxWorkerSubscriptions,
} from '../../packages/core-runtime/src/outbox/definition.ts';
import { outboxDeliveryContractOf } from '../../packages/core-runtime/src/outbox/delivery-contract.ts';
import { classifyDrainWork, listDrainWork } from '../../packages/core-runtime/src/outbox/drain-preflight.ts';
import { makeOutboxRepository } from '../../packages/core-runtime/src/outbox/repository.ts';
import { defineOutboxWorkerEntry } from '../../packages/core-runtime/src/outbox/process.ts';
import { makeOutboxRuntime, OutboxRuntime } from '../../packages/core-runtime/src/outbox/runtime.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../packages/core-runtime/src/testing/isolated-native-database.ts';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '../../packages/core-runtime/src/testing/module-contract.ts';
import {
  APPLICATION_COMPOSITION_PUBLICATION_BUDGETS,
  publishApplicationCompositionAuthoritySnapshot,
} from '../application-composition-authority-publication.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layerSecureRandom),
);
const FIXTURE_NAME = 'outbox-release-carry-over';
const producer = 'producer.fixture';
const consumer = 'consumer.fixture';
const TOPIC_V1 = 'producer.fixture.job-admitted.v1';
const TOPIC_V2 = 'producer.fixture.job-admitted.v2';
const WORKER_KEY = `${consumer}.execute-job`;
/** How a refusal names a tried delivery that cannot cross to the next release. */
const SCHEDULED_BEYOND_BUDGET = 'scheduled-beyond-budget';
/** The build marker of the release that replaces the retiring one. */
const CARRIED = { blockers: 0, outcome: 'carry-over' } as const;
const NEXT_BUILD = `${FIXTURE_NAME}-new`;
/** Half an hour, as the Symmy job worker backs off: far beyond the five-minute drain budget. */
const BACKOFF_MS = 1_800_000;

class CarryOverFixtureFailure extends Schema.TaggedError<CarryOverFixtureFailure>()('CarryOverFixtureFailure', {
  reason: Schema.String,
}) {}

/** What a release may change about the worker, and what its handler does in that release. */
interface WorkerVariant {
  readonly handle: Effect.Effect<void, CarryOverFixtureFailure>;
  readonly maxAttempts?: number;
  /** A changed payload schema under the same topic: the amount in decimal instead of minor units. */
  readonly payload?: 'minor-units' | 'decimal';
  readonly topic?: string;
}
const refused = Effect.fail(new CarryOverFixtureFailure({ reason: 'workload_binding_not_active' }));
const MinorUnitsPayload = Schema.Struct({ amount: Schema.Int, id: Schema.String });
const DecimalPayload = Schema.Struct({ amount: Schema.String, id: Schema.String });

/** The worker as a release ships it: same descriptor and delivery terms in both releases unless `variant` changes one. */
const workerFor = (variant: WorkerVariant) =>
  defineOutboxWorker(
    {
      consumerModuleKey: consumer,
      entrypoint: defineTenantModuleEntrypoint({
        access: 'background',
        authorization: { kind: 'owner_local_background' },
        entrypointKey: WORKER_KEY,
        moduleKey: consumer,
        role: 'worker',
      }),
      leaseDurationMs: 30_000,
      payloadSchema: variant.payload === 'decimal' ? DecimalPayload : MinorUnitsPayload,
      producerModuleKey: producer,
      retryPolicy: {
        initialBackoffMs: BACKOFF_MS,
        maxAttempts: variant.maxAttempts ?? 60,
        maxBackoffMs: BACKOFF_MS,
        multiplier: 2,
      },
      topic: variant.topic ?? TOPIC_V1,
      workerKey: WORKER_KEY,
    },
    () => variant.handle,
  );

/** A release: one owner module whose contract declares exactly `workers`, under its own build marker. */
const releaseWith = Effect.fn('carryOverRelease')(function* carryOverRelease(
  buildMarker: string,
  workers: readonly ReturnType<typeof workerFor>[],
  validitySeconds: number,
) {
  const base = yield* makeApplicationCompositionSnapshotFixture([FIXTURE_NAME], buildMarker);
  const subscriptions = extractOutboxWorkerSubscriptions(workers);
  const contract = yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)(
    makeModuleContractFixture({
      appId: FIXTURE_NAME,
      buildMarker,
      moduleId: consumer,
      // Exactly what the contract generator publishes for these workers.
      outboxDeliveryContracts: workers.map(({ descriptor }) => outboxDeliveryContractOf(descriptor)),
      outboxSubscriptions: subscriptions,
    }),
  );
  const contractDocument = yield* Schema.encodeEffect(Schema.fromJsonString(OntosModuleDeploymentContractSchema))(
    contract,
  );
  const sha256 = createHash('sha256').update(contractDocument, 'utf-8').digest('hex');
  const composition = {
    ...base.composition,
    modules: base.composition.modules.map((module) => ({
      ...module,
      contract: { ...module.contract, sha256 },
      contractDocument,
      moduleId: consumer,
      publicContract: { id: consumer, sha256, version: contract.schemaVersion },
    })),
  };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    ...base,
    composition: { ...composition, revision: yield* applicationCompositionContentRevision(composition) },
    validUntil: DateTime.addDuration(yield* DateTime.now, Duration.seconds(validitySeconds)),
  });
  return { contract, snapshot, subscriptions, workers };
});

type Release = Effect.Success<ReturnType<typeof releaseWith>>;

/** One cycle of `release`'s own Outbox Worker host, exactly as the app host runs it. */
const runHostCycle = Effect.fn('carryOverHostCycle')(function* runHostCycle(runtime: CoreDbExecutor, release: Release) {
  const repository = makeOutboxRepository(runtime, yield* SecureRandom.SecureRandom);
  const cycled = yield* Deferred.make<true, CarryOverFixtureFailure>();
  const entry = defineOutboxWorkerEntry({
    claimOwnerPrefix: `${FIXTURE_NAME}-${release.contract.deployment.buildMarker}`,
    expectedDeployment: release.contract.deployment,
    layer: Layer.mergeAll(
      Layer.succeed(OutboxRuntime, makeOutboxRuntime(repository)),
      Layer.succeed(
        ActiveApplicationCompositionService,
        makeActiveApplicationCompositionService(Effect.succeed(release.snapshot)),
      ),
    ),
    registrations: release.workers,
    subscriptions: release.subscriptions,
  });
  yield* repository.matchUnmatched(release.snapshot.composition.revision, yield* DateTime.nowAsDate);
  yield* Effect.raceFirst(
    entry.runLoop({
      config: { claimOwner: FIXTURE_NAME, maxDeliveries: 1, pollIntervalMs: 10 },
      health: {
        cycleFailed: Deferred.fail(cycled, new CarryOverFixtureFailure({ reason: 'The worker cycle failed' })).pipe(
          Effect.asVoid,
        ),
        cycleSucceeded: Deferred.succeed(cycled, true).pipe(Effect.asVoid),
      },
    }),
    Deferred.await(cycled),
  );
});

/**
 * The retiring release has tried the delivery once; the owner refused, and its next attempt is half an hour away.
 * Its message carries no completion debt; the Symmy job message does, and
 * `outbox-release-carry-over-stable.test.mts` proves that shape against the authority STABLE really held.
 */
const fixture = Effect.gen(function* carryOverFixture() {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'publication-release-carry-over',
  });
  yield* isolated.migrateCoreSchema();
  const retiring = yield* releaseWith(`${FIXTURE_NAME}-old`, [workerFor({ handle: refused })], 3600);
  yield* isolated.publishInitialComposition(retiring.snapshot);
  const admin = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
  const { executor: runtime } = yield* makeCoreDatabase(isolated.connections.runtime, DATABASE_POOLS.ownerRequest);
  const [identity] = yield* admin.executor.execute<{
    readonly databaseName: string;
    readonly databaseOid: string;
    readonly databaseUser: string;
    readonly runtimeRoleOid: string;
    readonly systemIdentifier: string;
  }>(
    sql`select current_database() as "databaseName", (select oid::text from pg_database where datname=current_database()) as "databaseOid",
    current_user as "databaseUser", (select oid::text from pg_roles where rolname=${isolated.connections.runtime.user}) as "runtimeRoleOid",
    (pg_control_system()).system_identifier::text as "systemIdentifier"`,
    'objects',
  );
  if (identity === undefined) {
    return yield* Effect.die('Missing native test identity');
  }
  const runtimeTarget = {
    databaseName: isolated.connections.runtime.database,
    host: isolated.connections.runtime.host,
    port: isolated.connections.runtime.port,
    user: isolated.connections.runtime.user,
  };
  const binding = {
    ...identity,
    observedAt: yield* DateTime.now,
    runtimeTarget,
    runtimeUser: runtimeTarget.user,
    transactionId: yield* Schema.decodeUnknownEffect(LegacyCompletionTransactionIdSchema)('native-carry-over-owner'),
  };
  // The legacy owner gate is not under test here; one artificial owner attests absence.
  const owners = Context.make(LegacyCompletionPublication, {
    owners: [
      {
        producerModuleKey: 'fixture.owner',
        topic: 'fixture.completed',
        withLease: (run) =>
          run({
            binding,
            verify: (observation) =>
              Effect.succeed({
                binding: observation.binding,
                evidenceReference: observation.evidenceReference,
                status: 'VERIFIED_ABSENT',
              }),
          }),
      },
    ],
    retainEvidence: () => Effect.void,
    runtimeTarget,
    runtimeUser: runtimeTarget.user,
  });
  const tenantId = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
  yield* runtime.insert(tenants).values({
    defaultLocale: 'en',
    name: 'Outbox release carry-over fixture',
    slug: `${FIXTURE_NAME}-${tenantId}`,
    status: 'active',
    tenantId,
  });
  yield* runtime.insert(tenantModuleStates).values({ moduleKey: consumer, state: 'active', tenantId });
  const messageId = yield* runtime.transaction(
    Effect.fn(function* admitJob(transaction) {
      const [event] = yield* transaction
        .insert(domainEvents)
        .values({
          eventType: TOPIC_V1,
          payloadJson: {},
          producerModuleKey: producer,
          subjectModuleKey: producer,
          subjectResourceId: tenantId,
          subjectResourceType: FIXTURE_NAME,
          tenantId,
        })
        .returning({ id: domainEvents.domainEventId });
      const [message] = yield* transaction
        .insert(outboxMessages)
        .values({
          domainEventId: Option.getOrThrow(Option.fromNullishOr(event)).id,
          payloadJson: { amount: 1250, id: tenantId },
          producerModuleKey: producer,
          tenantId,
          topic: TOPIC_V1,
        })
        .returning({ id: outboxMessages.outboxMessageId });
      return Option.getOrThrow(Option.fromNullishOr(message)).id;
    }),
  );
  yield* runHostCycle(runtime, retiring);
  const delivery = Effect.gen(function* readDelivery() {
    const [row] = yield* admin.executor
      .select()
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.outboxMessageId, messageId));
    if (row === undefined) {
      return yield* new CarryOverFixtureFailure({ reason: 'The fixture delivery is missing' });
    }
    const attempts = yield* admin.executor
      .select({ id: outboxAttempts.outboxAttemptId })
      .from(outboxAttempts)
      .where(eq(outboxAttempts.outboxDeliveryId, row.outboxDeliveryId));
    return { ...row, attemptRows: attempts.length };
  });
  const tried = yield* delivery;
  expect(tried).toMatchObject({ attemptRows: 1, attemptsCount: 1, claimedBy: null, status: 'pending' });
  // Backing off: due well after the drain budget, exactly the shape the STABLE pre-flight refused.
  expect(tried.availableAt.getTime() - (yield* Clock.currentTimeMillis)).toBeGreaterThan(
    APPLICATION_COMPOSITION_PUBLICATION_BUDGETS.drainMs,
  );
  const authority = admin.executor.select().from(applicationCompositionAuthority);
  return {
    admin,
    authority,
    context: Context.add(owners, CoreDatabase, admin),
    delivery,
    messageId,
    retiring,
    runtime,
    tenantId,
  };
});

/** What the drain and the pre-flight make of the delivery when `next` replaces the retiring release. */
const drainView = Effect.fn('carryOverDrainView')(function* drainView(
  f: Effect.Success<typeof fixture>,
  next: ActiveApplicationCompositionSnapshot,
) {
  const successor = yield* releaseOutboxSubscriptions(next);
  const sets = yield* f.admin.executor.transaction((transaction) => releaseCarryOverSets(transaction, successor));
  const [row] = yield* listDrainWork(f.admin.executor, {
    budgetMs: APPLICATION_COMPOSITION_PUBLICATION_BUDGETS.drainMs,
    carriedOverWorkerKeys: sets.carriedOverWorkerKeys,
    completionCarryingSubscriptions: sets.completionCarryingSubscriptions,
    coreSystemConsumers: sets.liveCoreSystemConsumers,
    idleCarriedOverWorkerKeys: sets.idleCarriedOverWorkerKeys,
    liveCoreSystemConsumers: sets.liveCoreSystemConsumers,
    quarantineSubscriptions: sets.quarantineSubscriptions,
    retiringRevision: sets.retiringRevision,
    workerKeyDenial: sets.workerKeyDenial,
  });
  const blockers = yield* f.admin.executor.transaction((transaction) => countDrainBlockers(transaction, successor));
  return {
    blockers: blockers.deliveries,
    outcome: row === undefined ? undefined : classifyDrainWork(row).outcome,
    sets,
  };
});

const authorityRevision = (f: Effect.Success<typeof fixture>) => f.authority.pipe(Effect.map((rows) => rows[0]));

/** Publishes `next` and returns the refusal; the authority must be exactly as before. */
const expectRefusedPublication = Effect.fn('carryOverRefused')(function* expectRefusedPublication(
  f: Effect.Success<typeof fixture>,
  next: Release,
) {
  const failure = yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void).pipe(
    Effect.provideContext(f.context),
    Effect.flip,
  );
  expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
  expect(yield* authorityRevision(f)).toMatchObject({
    durableWorkAdmission: 'open',
    phase: 'active',
    revision: f.retiring.snapshot.composition.revision,
  });
  expect(yield* f.delivery).toMatchObject({ attemptRows: 1, attemptsCount: 1, status: 'pending' });
  return Schema.is(ApplicationCompositionAuthorityError)(failure) ? failure.reason : '';
});

const succeeds = Effect.void;

it.layer(services, { excludeTestServices: true })('a tenant-module delivery backing off across a release', (suite) => {
  suite.effect(
    'carries over under an identical descriptor and delivery terms: the release publishes and its host runs it once',
    () =>
      Effect.gen(function* carriesOverIdleDelivery() {
        const f = yield* fixture;
        const next = yield* releaseWith(NEXT_BUILD, [workerFor({ handle: succeeds })], 7200);
        const view = yield* drainView(f, next.snapshot);
        expect(view.sets.idleCarriedOverWorkerKeys).toContain(WORKER_KEY);
        expect(view).toMatchObject(CARRIED);

        yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void).pipe(
          Effect.provideContext(f.context),
        );
        expect(yield* authorityRevision(f)).toMatchObject({
          durableWorkAdmission: 'open',
          phase: 'active',
          revision: next.snapshot.composition.revision,
        });
        // Nothing ran it during the publication: no work lost, none repeated.
        const carried = yield* f.delivery;
        expect(carried).toMatchObject({ attemptRows: 1, attemptsCount: 1, claimedBy: null, status: 'pending' });

        // Before its `available_at` the next release's host leaves it alone.
        yield* runHostCycle(f.runtime, next);
        expect(yield* f.delivery).toMatchObject({ attemptRows: 1, attemptsCount: 1, status: 'pending' });

        // Its backoff ends: the next release's host runs exactly one more attempt, with the fixed handler.
        yield* f.admin.executor
          .update(outboxDeliveries)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(outboxDeliveries.outboxDeliveryId, carried.outboxDeliveryId));
        yield* runHostCycle(f.runtime, next);
        expect(yield* f.delivery).toMatchObject({ attemptRows: 2, attemptsCount: 2, status: 'done' });
      }),
  );

  suite.effect('still refuses when the next release changed the descriptor (a new topic version)', () =>
    Effect.gen(function* refusesChangedDescriptor() {
      const f = yield* fixture;
      const next = yield* releaseWith(
        `${FIXTURE_NAME}-topic`,
        [workerFor({ handle: succeeds, topic: TOPIC_V2 })],
        7200,
      );
      expect(yield* drainView(f, next.snapshot)).toMatchObject({ blockers: 1, outcome: 'block' });
      const reason = yield* expectRefusedPublication(f, next);
      expect(reason).toContain('drain was not started: durable admission is unchanged');
      expect(reason).toContain(
        `scheduled-beyond-budget: --tenant-id ${f.tenantId} --message-id ${f.messageId} --worker-key ${WORKER_KEY}`,
      );
      // The refusal names the supported action, not just the row.
      expect(reason).toContain('outbox-retry-pending-delivery.mts');
    }),
  );

  suite.effect('still refuses when the payload schema changed under the same topic name', () =>
    Effect.gen(function* refusesChangedPayloadSchema() {
      const f = yield* fixture;
      // Minor units became a decimal string, and the topic kept its name: the stored payload would decode cleanly
      // under nothing but a wrong reading, so it must finish on the release that wrote it.
      const next = yield* releaseWith(
        `${FIXTURE_NAME}-payload`,
        [workerFor({ handle: succeeds, payload: 'decimal' })],
        7200,
      );
      const view = yield* drainView(f, next.snapshot);
      expect(view.sets.idleCarriedOverWorkerKeys).not.toContain(WORKER_KEY);
      expect(view).toMatchObject({ blockers: 1, outcome: 'block' });
      expect(yield* expectRefusedPublication(f, next)).toContain(SCHEDULED_BEYOND_BUDGET);
    }),
  );

  suite.effect('still refuses when the next release lowers the attempt budget', () =>
    Effect.gen(function* refusesChangedBudget() {
      const f = yield* fixture;
      // Under a lower budget the next claim could mark the row dead without running it.
      const next = yield* releaseWith(
        `${FIXTURE_NAME}-budget`,
        [workerFor({ handle: succeeds, maxAttempts: 1 })],
        7200,
      );
      expect((yield* drainView(f, next.snapshot)).sets.idleCarriedOverWorkerKeys).not.toContain(WORKER_KEY);
      expect(yield* expectRefusedPublication(f, next)).toContain(SCHEDULED_BEYOND_BUDGET);
    }),
  );

  suite.effect('does not carry over without delivery terms the retiring authority approved', () =>
    Effect.gen(function* refusesWithoutApprovedTerms() {
      const f = yield* fixture;
      // An authority written before releases published delivery terms; no proof covers this fixture worker.
      yield* f.admin.executor.execute(
        sql`update ${applicationCompositionAuthority}
            set subscriptions_json = (select jsonb_agg(entry - 'delivery') from jsonb_array_elements(subscriptions_json::jsonb) as entry)::json
            where ${applicationCompositionAuthority.authorityKey} = 'active'`,
        'objects',
      );
      const next = yield* releaseWith(NEXT_BUILD, [workerFor({ handle: succeeds })], 7200);
      expect((yield* drainView(f, next.snapshot)).sets.idleCarriedOverWorkerKeys).not.toContain(WORKER_KEY);
      expect(yield* expectRefusedPublication(f, next)).toContain(SCHEDULED_BEYOND_BUDGET);
    }),
  );

  suite.effect('still refuses a tried delivery whose consumer is not live in its tenant', () =>
    Effect.gen(function* refusesWithoutLiveConsumer() {
      const f = yield* fixture;
      const next = yield* releaseWith(NEXT_BUILD, [workerFor({ handle: succeeds })], 7200);
      // Due now, so only the consumer decides: a deactivated module is named, never parked with no owner.
      yield* f.admin.executor
        .update(outboxDeliveries)
        .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(outboxDeliveries.outboxMessageId, f.messageId));
      yield* f.admin.executor
        .update(tenantModuleStates)
        .set({ state: 'inactive' })
        .where(eq(tenantModuleStates.tenantId, f.tenantId));
      expect(yield* drainView(f, next.snapshot)).toMatchObject({ outcome: 'block' });
      expect(yield* expectRefusedPublication(f, next)).toContain(`no-eligible-consumer: --tenant-id ${f.tenantId}`);
      // An inactive tenant is refused the same way.
      yield* f.admin.executor
        .update(tenantModuleStates)
        .set({ state: 'active' })
        .where(eq(tenantModuleStates.tenantId, f.tenantId));
      yield* f.admin.executor.update(tenants).set({ status: 'suspended' }).where(eq(tenants.tenantId, f.tenantId));
      expect(yield* drainView(f, next.snapshot)).toMatchObject({ outcome: 'block' });
      expect(yield* expectRefusedPublication(f, next)).toContain(`no-eligible-consumer: --tenant-id ${f.tenantId}`);
    }),
  );

  suite.effect('carries over a delivery nothing has tried yet, however long it has queued', () =>
    Effect.gen(function* carriesOverQueuedFirstAttempt() {
      const f = yield* fixture;
      const next = yield* releaseWith(NEXT_BUILD, [workerFor({ handle: succeeds })], 7200);
      const queued = yield* f.delivery;
      // Due for an hour and never claimed: it waits behind other work of its worker.
      yield* f.admin.executor
        .update(outboxDeliveries)
        .set({ attemptsCount: 0, availableAt: sql`clock_timestamp() - interval '1 hour'` })
        .where(eq(outboxDeliveries.outboxDeliveryId, queued.outboxDeliveryId));
      expect(yield* drainView(f, next.snapshot)).toMatchObject(CARRIED);
    }),
  );

  suite.effect('publishes while an old handler never returns and the successor resumes once', () =>
    Effect.gen(function* interruptHungClaim() {
      const f = yield* fixture;
      const entered = yield* Deferred.make<true>();
      const stopped = yield* Deferred.make<true>();
      const hung = Deferred.succeed(entered, true).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(stopped, true)),
      );
      const old = yield* releaseWith(`${FIXTURE_NAME}-old`, [workerFor({ handle: hung })], 3600);
      const next = yield* releaseWith(NEXT_BUILD, [workerFor({ handle: succeeds })], 7200);
      const due = () =>
        f.admin.executor
          .update(outboxDeliveries)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(eq(outboxDeliveries.outboxMessageId, f.messageId));
      const original = yield* f.delivery;
      yield* f.admin.executor
        .update(outboxDeliveries)
        .set({ status: 'dead' })
        .where(eq(outboxDeliveries.outboxDeliveryId, original.outboxDeliveryId));
      yield* f.admin.executor.insert(outboxDeliveryResolutions).values({
        action: 'redrive',
        deadAttemptsCount: 1,
        operatorName: 'fixture',
        outboxDeliveryId: original.outboxDeliveryId,
        outboxMessageId: f.messageId,
        reason: 'run again',
        tenantId: f.tenantId,
        workerKey: original.workerKey,
      });
      expect(yield* f.delivery).toMatchObject({ attemptsCount: 0, status: 'pending' });
      yield* due();
      const running = yield* runHostCycle(f.runtime, { ...old, snapshot: f.retiring.snapshot }).pipe(
        Effect.exit,
        Effect.forkChild,
      );
      yield* Deferred.await(entered).pipe(Effect.timeout('5 seconds'));
      const started = yield* Clock.currentTimeMillis;
      const publication = yield* publishApplicationCompositionAuthoritySnapshot(
        next.snapshot,
        Effect.void,
        Effect.void,
      ).pipe(Effect.provideContext(f.context), Effect.timeout('20 seconds'), Effect.forkChild);
      yield* Effect.sleep('2 seconds');
      expect(yield* authorityRevision(f)).toMatchObject({ durableWorkAdmission: 'open', phase: 'active' });
      yield* Fiber.join(publication);
      const elapsed = (yield* Clock.currentTimeMillis) - started;
      yield* Effect.logInfo(`Interrupted delivery takeover: ${String(elapsed)} ms`);
      expect(elapsed).toBeLessThan(15_000);
      yield* Deferred.await(stopped).pipe(Effect.timeout('5 seconds'));
      yield* Fiber.join(running);
      expect(yield* f.delivery).toMatchObject({ attemptRows: 2, attemptsCount: 0, claimedBy: null, status: 'pending' });
      yield* runHostCycle(f.runtime, next);
      expect(yield* f.delivery).toMatchObject({ attemptRows: 2, status: 'pending' });
      yield* due();
      const third = yield* releaseWith(`${FIXTURE_NAME}-third`, [workerFor({ handle: succeeds })], 10_800);
      expect(yield* drainView(f, third.snapshot)).toMatchObject(CARRIED);
      yield* publishApplicationCompositionAuthoritySnapshot(third.snapshot, Effect.void, Effect.void).pipe(
        Effect.provideContext(f.context),
        Effect.timeout('5 seconds'),
      );
      yield* runHostCycle(f.runtime, third);
      expect(yield* f.delivery).toMatchObject({ attemptRows: 3, attemptsCount: 1, status: 'done' });
    }),
  );

  suite.effect('drains a claimed delivery on the retiring release as before', () =>
    Effect.gen(function* drainsClaimedDelivery() {
      const f = yield* fixture;
      const next = yield* releaseWith(NEXT_BUILD, [workerFor({ handle: succeeds })], 7200);
      const carried = yield* f.delivery;
      // A host of the retiring release is running it right now.
      yield* f.admin.executor
        .update(outboxDeliveries)
        .set({
          availableAt: sql`clock_timestamp()`,
          claimedAt: sql`clock_timestamp()`,
          claimedBy: 'retiring-host',
          claimExpiresAt: sql`clock_timestamp() + interval '30 seconds'`,
          status: 'processing',
        })
        .where(eq(outboxDeliveries.outboxDeliveryId, carried.outboxDeliveryId));
      expect(yield* drainView(f, next.snapshot)).toMatchObject({ blockers: 1, outcome: 'drain' });
    }),
  );

  suite.effect(
    're-drains when a live retiring host claims work written after the last poll, and leaves it the row that crosses',
    () =>
      Effect.gen(function* redrainsClaimedCarryOver() {
        const f = yield* fixture;
        const next = yield* releaseWith(NEXT_BUILD, [workerFor({ handle: succeeds })], 7200);
        const release = yield* Deferred.make<true>();
        // The retiring release's own host, whose owner refuses again once let go.
        const retiringHost = yield* releaseWith(
          `${FIXTURE_NAME}-old`,
          [workerFor({ handle: Deferred.await(release).pipe(Effect.andThen(refused)) })],
          3600,
        );
        const calls = yield* Ref.make(0);
        // The publication observes legacy absence once at the enter-draining fence and once right before the promote.
        // Between the drained poll and the promote both rows are due, but the retiring host gets only the new one: the
        // row that crosses is reserved.
        const written = Ref.makeUnsafe<string>('');
        const attemptsOf = (messageId: string) =>
          f.admin.executor
            .select({
              attemptsCount: outboxDeliveries.attemptsCount,
              claimedBy: outboxDeliveries.claimedBy,
              status: outboxDeliveries.status,
            })
            .from(outboxDeliveries)
            .where(eq(outboxDeliveries.outboxMessageId, messageId));
        const claimBeforePromote = Effect.gen(function* claimBeforePromoteEffect() {
          if ((yield* Ref.updateAndGet(calls, (seen) => seen + 1)) !== 2) {
            return;
          }
          yield* f.admin.executor
            .update(outboxDeliveries)
            .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
            .where(eq(outboxDeliveries.outboxMessageId, f.messageId));
          const [late] = yield* f.admin.executor.execute<{ readonly id: string }>(
            sql`with added as (
              insert into core.outbox_messages (tenant_id, domain_event_id, producer_module_key, topic, payload_json, matched_at)
              select tenant_id, domain_event_id, producer_module_key, topic, payload_json, matched_at
              from core.outbox_messages where outbox_message_id = ${f.messageId} returning outbox_message_id
            )
            insert into core.outbox_deliveries (outbox_message_id, worker_key, consumer_module_key)
            select added.outbox_message_id, worker_key, consumer_module_key from added, core.outbox_deliveries d
            where d.outbox_message_id = ${f.messageId} returning outbox_message_id as id`,
            'objects',
          );
          yield* Ref.set(written, late?.id ?? '');
          yield* runHostCycle(f.runtime, { ...retiringHost, snapshot: f.retiring.snapshot }).pipe(Effect.forkDetach);
          yield* attemptsOf(late?.id ?? '').pipe(
            Effect.repeat({
              schedule: Schedule.spaced('50 millis'),
              until: ([row]) => row?.status === 'processing',
            }),
            Effect.timeout('10 seconds'),
          );
          // The owner answers a few seconds later, while the promote is already waiting for it.
          yield* Effect.sleep('3 seconds').pipe(Effect.andThen(Deferred.succeed(release, true)), Effect.forkDetach);
        });
        yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, claimBeforePromote).pipe(
          Effect.provideContext(f.context),
        );
        expect(yield* Ref.get(calls)).toBeGreaterThanOrEqual(2);
        expect(yield* authorityRevision(f)).toMatchObject({
          phase: 'active',
          revision: next.snapshot.composition.revision,
        });
        // The retiring handler returned a declared failure, not an interruption. Both rows have one charged attempt.
        const crossed = { attemptsCount: 1, claimedBy: null, status: 'pending' };
        const lateId = yield* Ref.get(written);
        expect(yield* attemptsOf(lateId)).toEqual([crossed]);
        const history = yield* f.admin.executor
          .select({ error: outboxAttempts.errorMessage, finished: outboxAttempts.finishedAt })
          .from(outboxAttempts)
          .innerJoin(outboxDeliveries, eq(outboxAttempts.outboxDeliveryId, outboxDeliveries.outboxDeliveryId))
          .where(eq(outboxDeliveries.outboxMessageId, lateId));
        expect(history.map(({ error }) => error)).toEqual(['The Outbox Worker handler returned a declared failure']);
        expect(history[0]?.finished).toBeInstanceOf(Date);
        expect(yield* f.delivery).toMatchObject({ ...crossed, attemptRows: 1 });
      }),
  );
});
