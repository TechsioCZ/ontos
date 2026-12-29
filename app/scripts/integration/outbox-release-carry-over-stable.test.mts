/**
 * STABLE on 17 December 2026, exactly: release 7f64fd4107 refused to take over from 93a8c77fa3 every 20 seconds,
 * naming three Symmy job deliveries (`integration.symmy.execute-symmy-job`, pending, unclaimed, 22 attempts, backing
 * off up to half an hour) as `scheduled-beyond-budget`, although their worker key carried over. Every Symmy job
 * message carries completion debt of the release that admitted it (`admit-symmy-job.action.ts` declares its consumer),
 * and the carry-over excluded any message with debt, while the debt's durable work held the drain on its own.
 *
 * This runs the entry the app host runs (`publishApplicationCompositionAuthoritySnapshot`) against the authority
 * 93a8c77fa3 really wrote (`fixtures/stable-93a8c77fa3-authority-subscriptions.json`, from that release's own contract
 * generator and publication) and three rows in the STABLE shape. The publication proceeds, the debt moves to the next
 * revision with its deliveries, and the next release's host runs each row exactly once more and settles its debt.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { applicationCompositionContentRevision, DATABASE_POOLS, defineTenantModuleEntrypoint } from '@app/core-runtime';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq, inArray, sql } from 'drizzle-orm';
import { Context, Clock, DateTime, Deferred, Duration, Effect, Fiber, Layer, Option, Schedule, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { findPostgresFailure } from '../../packages/core-runtime/src/database/postgres-failure.ts';
import { CoreDatabase, makeCoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import type { CoreDbExecutor } from '../../packages/core-runtime/src/db/types.ts';
import {
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
  domainEvents,
  outboxAttempts,
  outboxDeliveries,
  outboxMessages,
  tenantModuleStates,
  tenants,
} from '../../packages/core-runtime/src/db/schema.ts';
import {
  ApplicationCompositionAuthorityError,
  countDrainBlockers,
  readDrainBlockerGroups,
  lockApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
  releaseOutboxSubscriptions,
} from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import {
  ActiveApplicationCompositionService,
  makeActiveApplicationCompositionService,
  validateActiveApplicationCompositionSnapshot,
} from '../../packages/core-runtime/src/modules/active-application-composition.ts';
import { OntosModuleDeploymentContractSchema } from '../../packages/core-runtime/src/modules/manifest.ts';
import {
  LegacyCompletionPublication,
  LegacyCompletionTransactionIdSchema,
} from '../../packages/core-runtime/src/modules/legacy-completion-publication.ts';
import {
  defineOutboxWorker,
  extractOutboxWorkerSubscriptions,
} from '../../packages/core-runtime/src/outbox/definition.ts';
import type { AnyOutboxWorkerRegistration } from '../../packages/core-runtime/src/outbox/definition.ts';
import { outboxDeliveryContractOf } from '../../packages/core-runtime/src/outbox/delivery-contract.ts';
import { withWorkerRuntimeBinding } from '../../packages/core-runtime/src/outbox/worker-runtime-binding.ts';
import { makeOutboxRepository } from '../../packages/core-runtime/src/outbox/repository.ts';
import { defineOutboxWorkerEntry } from '../../packages/core-runtime/src/outbox/process.ts';
import { makeOutboxRuntime, OutboxRuntime } from '../../packages/core-runtime/src/outbox/runtime.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../packages/core-runtime/src/testing/isolated-native-database.ts';
import {
  makeApplicationCompositionSnapshotFixture,
  makeModuleContractFixture,
} from '../../packages/core-runtime/src/testing/module-contract.ts';
import { SymmyJobIdSchema } from '../../verticals/symmy-integration/shared/domain/symmy-job-admission.ts';
import { executeSymmyJobWorker } from '../../verticals/symmy-integration/src/workers/execute-symmy-job.worker.ts';
import {
  APPLICATION_COMPOSITION_PUBLICATION_BUDGETS,
  publishApplicationCompositionAuthoritySnapshot,
  renewApplicationCompositionAuthoritySnapshot,
} from '../application-composition-authority-publication.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layerSecureRandom),
);
const FIXTURE_NAME = 'outbox-release-carry-over-stable';
const SYMMY = 'integration.symmy';
const { topic: SYMMY_TOPIC, workerKey: SYMMY_JOB_WORKER } = executeSymmyJobWorker.descriptor;
/** STABLE's three rows: 22 attempts each, next attempts due 4, 6 and 19 minutes after the refusal, past the budget. */
const STABLE_BACKOFF_SECONDS = [25 * 60, 27 * 60, 40 * 60] as const;
const STABLE_ATTEMPTS = 22;
const publicationQueued = ([row]: readonly { readonly blocked: boolean }[]) => row?.blocked === true;

/** The authority release 93a8c77fa3 wrote, byte for byte as its publication built it. */
const retiringSubscriptionsJson: unknown = JSON.parse(
  readFileSync(path.join(import.meta.dirname, 'fixtures/stable-93a8c77fa3-authority-subscriptions.json'), 'utf-8'),
);

class StableCarryOverFailure extends Schema.TaggedError<StableCarryOverFailure>()('StableCarryOverFailure', {
  reason: Schema.String,
}) {}

/** The Symmy job worker exactly as both releases ship it, with a handler that refuses or succeeds. */
const symmyWorker = (handle: Effect.Effect<void, StableCarryOverFailure>) =>
  defineOutboxWorker(executeSymmyJobWorker.descriptor, () => handle);
const refused = Effect.fail(new StableCarryOverFailure({ reason: 'workload_binding_not_active' }));

/** A release whose one module is Symmy, publishing exactly what the contract generator derives for its workers. */
const symmyRelease = Effect.fn('stableCarryOverRelease')(function* symmyRelease(
  buildMarker: string,
  worker: AnyOutboxWorkerRegistration,
  validitySeconds: number,
  alongside: readonly AnyOutboxWorkerRegistration[] = [],
) {
  const base = yield* makeApplicationCompositionSnapshotFixture([FIXTURE_NAME], buildMarker);
  const workers = [worker, ...alongside];
  const subscriptions = extractOutboxWorkerSubscriptions(workers);
  const contract = yield* Schema.decodeUnknownEffect(OntosModuleDeploymentContractSchema)(
    makeModuleContractFixture({
      appId: FIXTURE_NAME,
      buildMarker,
      moduleId: SYMMY,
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
      moduleId: SYMMY,
      publicContract: { id: SYMMY, sha256, version: contract.schemaVersion },
    })),
  };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    ...base,
    composition: { ...composition, revision: yield* applicationCompositionContentRevision(composition) },
    validUntil: DateTime.addDuration(yield* DateTime.now, Duration.seconds(validitySeconds)),
  });
  return { contract, snapshot, subscriptions };
});

type SymmyRelease = Effect.Success<ReturnType<typeof symmyRelease>>;

/** One cycle of `release`'s own Outbox Worker host, exactly as the app host runs it. */
const runHostCycle = Effect.fn('stableCarryOverHostCycle')(function* runHostCycle(
  runtime: CoreDbExecutor,
  release: SymmyRelease,
  worker: ReturnType<typeof symmyWorker>,
) {
  const repository = makeOutboxRepository(runtime, yield* SecureRandom.SecureRandom);
  const cycled = yield* Deferred.make<true, StableCarryOverFailure>();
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
    registrations: [worker],
    subscriptions: release.subscriptions,
  });
  yield* repository.matchUnmatched(release.snapshot.composition.revision, yield* DateTime.nowAsDate);
  yield* Effect.raceFirst(
    entry.runLoop({
      config: { claimOwner: FIXTURE_NAME, maxDeliveries: STABLE_BACKOFF_SECONDS.length, pollIntervalMs: 10 },
      health: {
        cycleFailed: Deferred.fail(cycled, new StableCarryOverFailure({ reason: 'The worker cycle failed' })).pipe(
          Effect.asVoid,
        ),
        cycleSucceeded: Deferred.succeed(cycled, true).pipe(Effect.asVoid),
      },
    }),
    Deferred.await(cycled),
  );
});

const fixture = Effect.fn('stableCarryOverFixture')(function* stableCarryOverFixture(
  state: 'due' | 'backoff',
  alongside: readonly AnyOutboxWorkerRegistration[] = [],
) {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'publication-release-carry-over',
  });
  yield* isolated.migrateCoreSchema();
  const retiringWorker = symmyWorker(refused);
  const retiring = yield* symmyRelease(`${FIXTURE_NAME}-93a8c77fa3`, retiringWorker, 3600, alongside);
  yield* isolated.publishInitialComposition(retiring.snapshot);
  const admin = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
  const { executor: runtime } = yield* makeCoreDatabase(isolated.connections.runtime, DATABASE_POOLS.ownerRequest);
  if (alongside.length === 0) {
    // The authority row as STABLE held it: release 93a8c77fa3's own subscriptions_json, all 71 entries.
    yield* admin.executor
      .update(applicationCompositionAuthority)
      .set({ subscriptionsJson: sql`${JSON.stringify(retiringSubscriptionsJson)}::jsonb` })
      .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
  }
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
    transactionId: yield* Schema.decodeUnknownEffect(LegacyCompletionTransactionIdSchema)('native-stable-carry-over'),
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
    defaultLocale: 'cs',
    name: 'STABLE Symmy carry-over fixture',
    slug: `${FIXTURE_NAME}-${tenantId}`,
    status: 'active',
    tenantId,
  });
  yield* runtime.insert(tenantModuleStates).values({ moduleKey: SYMMY, state: 'active', tenantId });
  // Admitted under the retiring revision, as `admit-symmy-job` writes it: with the job's completion debt.
  const messageIds = yield* Effect.forEach(
    STABLE_BACKOFF_SECONDS,
    () =>
      runtime.transaction(
        Effect.fn(function* admitSymmyJob(transaction) {
          const jobId = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
          const [event] = yield* transaction
            .insert(domainEvents)
            .values({
              eventType: SYMMY_TOPIC,
              payloadJson: { jobId },
              producerModuleKey: SYMMY,
              subjectModuleKey: SYMMY,
              subjectResourceId: jobId,
              subjectResourceType: 'integration.symmy.import-job',
              tenantId,
            })
            .returning({ id: domainEvents.domainEventId });
          const [message] = yield* transaction
            .insert(outboxMessages)
            .values({
              completionConsumerModuleKey: SYMMY,
              completionOriginalRevision: retiring.snapshot.composition.revision,
              domainEventId: Option.getOrThrow(Option.fromNullishOr(event)).id,
              payloadJson: { jobId },
              producerModuleKey: SYMMY,
              tenantId,
              topic: SYMMY_TOPIC,
            })
            .returning({ id: outboxMessages.outboxMessageId });
          return Option.getOrThrow(Option.fromNullishOr(message)).id;
        }),
      ),
    { concurrency: 1 },
  );
  if (state === 'due') {
    const repository = makeOutboxRepository(runtime, yield* SecureRandom.SecureRandom);
    yield* repository.matchUnmatched(retiring.snapshot.composition.revision, yield* DateTime.nowAsDate);
  } else {
    yield* runHostCycle(runtime, retiring, retiringWorker);
  }
  const deliveries = admin.executor
    .select({
      attemptRows: sql<number>`(select count(*)::int from ${outboxAttempts} where ${outboxAttempts.outboxDeliveryId} = ${outboxDeliveries.outboxDeliveryId})`,
      attemptsCount: outboxDeliveries.attemptsCount,
      claimedBy: outboxDeliveries.claimedBy,
      debtRevision: outboxMessages.completionOriginalRevision,
      outboxDeliveryId: outboxDeliveries.outboxDeliveryId,
      outboxMessageId: outboxDeliveries.outboxMessageId,
      status: outboxDeliveries.status,
      workerKey: outboxDeliveries.workerKey,
    })
    .from(outboxDeliveries)
    .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
    .where(inArray(outboxDeliveries.outboxMessageId, messageIds))
    .orderBy(outboxDeliveries.outboxMessageId);
  if (state === 'backoff') {
    const tried = yield* deliveries;
    expect(tried).toHaveLength(STABLE_BACKOFF_SECONDS.length);
    for (const row of tried) {
      expect(row).toMatchObject({ attemptRows: 1, attemptsCount: 1, claimedBy: null, status: 'pending' });
    }
    // STABLE's shape: 22 attempts, backing off past the drain budget.
    yield* Effect.forEach(
      tried,
      (row, index) =>
        admin.executor
          .update(outboxDeliveries)
          .set({
            attemptsCount: STABLE_ATTEMPTS,
            availableAt: sql`clock_timestamp() + make_interval(secs => ${STABLE_BACKOFF_SECONDS[index] ?? 0})`,
          })
          .where(eq(outboxDeliveries.outboxDeliveryId, row.outboxDeliveryId)),
      { discard: true },
    );
  }
  const durableWork = admin.executor
    .select({
      revision: applicationCompositionDurableWork.originalRevision,
      workId: applicationCompositionDurableWork.workId,
    })
    .from(applicationCompositionDurableWork);
  // Each job's completion debt holds durable work of the retiring revision.
  expect((yield* durableWork).map(({ revision }) => revision)).toEqual(
    STABLE_BACKOFF_SECONDS.map(() => retiring.snapshot.composition.revision),
  );
  return {
    admin,
    context: Context.add(owners, CoreDatabase, admin),
    deliveries,
    durableWork,
    messageIds,
    retiring,
    runtime,
    tenantId,
  };
});

const contendedDemoFence = (kind: 'replacement' | 'restart' | 'renewal') =>
  Effect.gen(function* contendedDemoFenceEffect() {
    const f = yield* fixture('due');
    const snapshot =
      kind === 'replacement'
        ? (yield* symmyRelease(`${FIXTURE_NAME}-contended`, symmyWorker(Effect.void), 7200)).snapshot
        : { ...f.retiring.snapshot, validUntil: DateTime.addDuration(yield* DateTime.now, Duration.seconds(7200)) };
    const { revision } = f.retiring.snapshot.composition;
    const held = yield* Deferred.make<true>();
    const queued = yield* Deferred.make<true>();
    const read = yield* Deferred.make<true>();
    let publications = 0;
    let cutovers = 0;
    const verifyCutover = Effect.sync(() => {
      cutovers += 1;
    });
    // The first reader cannot finish before a later request. PostgreSQL queues that request behind
    // the exclusive waiter, so it only succeeds if publication releases its place in the queue.
    const firstReader = f.runtime.transaction((tx) =>
      Effect.gen(function* holdAuthority() {
        yield* lockApplicationCompositionAuthority(tx, revision, 'read');
        yield* Deferred.succeed(held, true);
        const waiting = tx.execute<{ readonly blocked: boolean }>(
          sql`select exists (select 1 from pg_locks where locktype = 'advisory'
              and not granted and mode = 'ExclusiveLock' and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked`,
          'objects',
        );
        yield* waiting.pipe(Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: publicationQueued }));
        yield* Deferred.succeed(queued, true);
        yield* Deferred.await(read);
      }),
    );
    const journal = Effect.sync(() => {
      publications += 1;
    });
    const publish = Deferred.await(held).pipe(
      Effect.andThen(
        kind === 'renewal'
          ? renewApplicationCompositionAuthoritySnapshot(snapshot, journal)
          : publishApplicationCompositionAuthoritySnapshot(snapshot, journal, verifyCutover, 'demo'),
      ),
      Effect.provideContext(f.context),
    );
    const lateReader = Deferred.await(queued).pipe(
      Effect.andThen(
        f.runtime.transaction((tx) =>
          Effect.gen(function* readBeforeHandover() {
            yield* tx.execute(sql`set local lock_timeout = '3s'`, 'objects');
            yield* lockApplicationCompositionAuthority(tx, revision, 'read');
          }),
        ),
      ),
      Effect.andThen(Deferred.succeed(read, true)),
    );
    yield* Effect.all([firstReader, publish, lateReader], { concurrency: 'unbounded' }).pipe(
      Effect.timeout('12 seconds'),
    );
    expect(publications).toBe(1);
    // Contention before any write must not send a transferable release through the multi-fence drain.
    expect(cutovers).toBe(kind === 'replacement' ? 1 : 0);
    const [active] = yield* f.admin.executor.select().from(applicationCompositionAuthority);
    expect(active?.validUntil).toEqual(DateTime.toDateUtc(snapshot.validUntil));
    expect((yield* f.deliveries).every(({ debtRevision }) => debtRevision === snapshot.composition.revision)).toBe(
      true,
    );
  });

/** Lets the lease of an interrupted import, and the time its handler has to stop, pass at once. */
const passInterruptedLease = (admin: { readonly executor: CoreDbExecutor }) =>
  admin.executor
    .update(outboxDeliveries)
    .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
    .where(eq(outboxDeliveries.status, 'pending'));

/** An ordinary import projection: no completion debt, no renewal, the same worker in both releases. */
const PROJECTION_TOPIC = 'integration.symmy.row-imported.v1';
const PROJECTION_WORKER = 'integration.symmy.project-imported-row';
const ProjectionSchema = Schema.Struct({ row: Schema.Int });
const projectionWorker = (run: (row: number) => Effect.Effect<void>) =>
  defineOutboxWorker(
    {
      consumerModuleKey: SYMMY,
      entrypoint: defineTenantModuleEntrypoint({
        access: 'background',
        authorization: { kind: 'owner_local_background' },
        entrypointKey: PROJECTION_WORKER,
        moduleKey: SYMMY,
        role: 'worker',
      }),
      leaseDurationMs: 30_000,
      legalEntityScope: 'forbidden',
      payloadSchema: ProjectionSchema,
      producerModuleKey: SYMMY,
      retryPolicy: { initialBackoffMs: 100, maxAttempts: 5, maxBackoffMs: 1000, multiplier: 2 },
      topic: PROJECTION_TOPIC,
      workerKey: PROJECTION_WORKER,
    },
    ({ row }) => run(row),
  );

/** Symmy's own worker with its clocks shortened: still renewed every third of its lease and bounded far past a drain. */
const LEASE_MS = 3000;
const importWorker = (handle: (jobId: string) => Effect.Effect<void>) =>
  defineOutboxWorker({ ...executeSymmyJobWorker.descriptor, leaseDurationMs: LEASE_MS }, ({ jobId }) => handle(jobId));

type ImportingWorker = ReturnType<typeof importWorker> | ReturnType<typeof projectionWorker>;

const noteTime = (times: Map<string, number>, jobId: string) =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) => times.set(jobId, now)),
    Effect.asVoid,
  );

/** The Outbox Worker host of `release`: `loops` polling loops over the runtime's own claim, renewal and settlement. */
const runHost = Effect.fn('releaseDuringImportHost')(function* runHost(
  runtime: CoreDbExecutor,
  release: SymmyRelease,
  loops: readonly (readonly ImportingWorker[])[],
) {
  const repository = makeOutboxRepository(runtime, yield* SecureRandom.SecureRandom);
  const authority = makeActiveApplicationCompositionService(Effect.succeed(release.snapshot));
  const outbox = makeOutboxRuntime(repository);
  const { revision } = release.snapshot.composition;
  yield* Effect.forEach(
    loops,
    (registrations, index) =>
      withWorkerRuntimeBinding(
        { authority, expectedDeployment: release.contract.deployment, registrations },
        outbox
          .runCycle({
            claimOwner: `${release.contract.deployment.buildMarker}-${String(index)}`,
            compositionRevision: revision,
            maxDeliveries: 1,
            registrations,
            subscriptions: extractOutboxWorkerSubscriptions(registrations),
          })
          .pipe(
            // A refused admission or a lost claim ends the cycle, not the loop, as in `runOutboxPollingLoop`.
            Effect.matchCause({ onFailure: () => 0, onSuccess: ({ claimed }) => claimed }),
            Effect.flatMap((claimed) => (claimed === 0 ? Effect.sleep('250 millis') : Effect.void)),
            Effect.forever,
          ),
      ).pipe(Effect.provideService(ActiveApplicationCompositionService, authority)),
    { concurrency: 'unbounded', discard: true },
  );
});

it.layer(services, { excludeTestServices: true })('the STABLE Symmy release deadlock of 17 December 2026', (suite) => {
  suite.effect('counts unrelated work even when its id resembles a transferable message', () =>
    Effect.gen(function* distinguishOwnerWork() {
      const f = yield* fixture('due');
      const next = yield* symmyRelease(`${FIXTURE_NAME}-mixed`, symmyWorker(Effect.void), 7200);
      const successor = yield* releaseOutboxSubscriptions(next.snapshot);
      expect(yield* readDrainBlockerGroups(f.admin.executor, successor)).toEqual([]);
      const originalRevision = f.retiring.snapshot.composition.revision;
      yield* f.admin.executor.insert(applicationCompositionDurableWork).values([
        { originalRevision, ownerModuleKey: SYMMY, workId: 'outbox:not-a-uuid:integration.symmy' },
        { originalRevision, ownerModuleKey: SYMMY, workId: `outbox:${f.messageIds[0]}:another.consumer` },
      ]);
      const blockers = yield* f.admin.executor.transaction((transaction) => countDrainBlockers(transaction, successor));
      expect(blockers).toEqual({ deliveries: 0, durable: 2, unmatched: 0 });
      expect(yield* readDrainBlockerGroups(f.admin.executor, successor)).toEqual([
        { blocked: 2, kind: 'durable', owner: SYMMY },
      ]);
    }),
  );

  suite.effect('the database refuses unrelated work even when its ID contains a real message UUID', () =>
    Effect.gen(function* rejectStrayWork() {
      const f = yield* fixture('due');
      const next = yield* symmyRelease(`${FIXTURE_NAME}-stray`, symmyWorker(Effect.void), 7200);
      const originalRevision = f.retiring.snapshot.composition.revision;
      const refusedMove = yield* f.admin.executor
        .transaction((tx) =>
          Effect.gen(function* tryMove() {
            yield* lockApplicationCompositionPublication(tx);
            yield* tx.insert(applicationCompositionDurableWork).values({
              originalRevision,
              ownerModuleKey: SYMMY,
              workId: `outbox:${f.messageIds[0]}:another.consumer`,
            });
            yield* tx.update(applicationCompositionAuthority).set({ revision: next.snapshot.composition.revision });
            yield* tx.execute(sql`select core.carry_over_outbox_completion_debt(${originalRevision})`, 'objects');
          }),
        )
        .pipe(Effect.flip);
      expect(Option.getOrUndefined(findPostgresFailure(refusedMove))?.code).toBe('55000');
      expect((yield* f.durableWork).map(({ revision }) => revision)).toEqual(f.messageIds.map(() => originalRevision));
    }),
  );

  suite.effect('moves the STABLE backlog by identity and leaves historical messages alone', () =>
    Effect.gen(function* moveBacklog() {
      const f = yield* fixture('due');
      const next = yield* symmyRelease(`${FIXTURE_NAME}-backlog`, symmyWorker(Effect.void), 7200);
      // A freshly promoted revision has no work in planner statistics. Populate history and ANALYZE
      // before publishing, as on STABLE when the old nested loop exhausted statement_timeout.
      const pending = 434;
      const history = 12_000;
      yield* f.admin.executor.execute(
        sql`
        with added as (
          insert into core.outbox_messages (tenant_id, domain_event_id, producer_module_key, topic,
            matched_at, completion_consumer_module_key, completion_original_revision)
          select tenant_id, domain_event_id, producer_module_key, topic, matched_at,
            case when n <= ${pending - f.messageIds.length} then completion_consumer_module_key end,
            case when n <= ${pending - f.messageIds.length} then completion_original_revision end
          from core.outbox_messages cross join generate_series(1, ${history + pending - f.messageIds.length}::int) n
          where outbox_message_id = ${f.messageIds[0]}
          returning outbox_message_id, completion_consumer_module_key
        )
        insert into core.outbox_deliveries (outbox_message_id, worker_key, consumer_module_key)
        select outbox_message_id, ${SYMMY_JOB_WORKER}, completion_consumer_module_key from added
        where completion_consumer_module_key is not null`,
        'objects',
      );
      yield* f.admin.executor.execute(
        sql`analyze core.application_composition_durable_work, core.outbox_messages`,
        'objects',
      );
      yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void).pipe(
        Effect.provideContext(f.context),
      );
      const [counts] = yield* f.admin.executor.execute<{ readonly moved: number; readonly untouched: number }>(
        sql`
        select count(*) filter (where completion_original_revision = ${next.snapshot.composition.revision})::int as moved,
               count(*) filter (where completion_original_revision is null)::int as untouched
        from core.outbox_messages`,
        'objects',
      );
      expect(counts).toEqual({ moved: pending, untouched: history });
      const work = yield* f.durableWork;
      expect(work).toHaveLength(pending);
      expect(work.every(({ revision }) => revision === next.snapshot.composition.revision)).toBe(true);
    }),
  );

  for (const kind of ['replacement', 'restart', 'renewal'] as const) {
    suite.effect(`lets a late reader through a contended ${kind} fence and publishes once in the same boot`, () =>
      contendedDemoFence(kind),
    );
  }

  suite.effect('interrupts a live demo import only on commit and rejects its stale acknowledgement', () =>
    Effect.gen(function* interruptOnDemo() {
      const f = yield* fixture('due');
      const worker = symmyWorker(Effect.void);
      const next = yield* symmyRelease(`${FIXTURE_NAME}-demo`, worker, 7200);
      const repository = makeOutboxRepository(f.runtime, yield* SecureRandom.SecureRandom);
      const authority = makeActiveApplicationCompositionService(Effect.succeed(f.retiring.snapshot));
      const claim = Effect.gen(function* oldWorkerClaim() {
        return yield* withWorkerRuntimeBinding(
          { authority, expectedDeployment: f.retiring.contract.deployment, registrations: [worker] },
          repository.claimNext(
            [worker],
            FIXTURE_NAME,
            yield* DateTime.nowAsDate,
            f.retiring.snapshot.composition.revision,
          ),
        ).pipe(Effect.provideService(ActiveApplicationCompositionService, authority));
      });
      const owned = Option.getOrThrow(yield* claim);
      const refusal = yield* publishApplicationCompositionAuthoritySnapshot(
        next.snapshot,
        Effect.fail('refused'),
        Effect.void,
        'demo',
      ).pipe(Effect.provideContext(f.context), Effect.flip);
      expect(refusal).toBe('refused');
      expect((yield* f.deliveries).find((row) => row.status === 'processing')?.claimedBy).toBe(owned.claimId);
      const [held] = yield* f.admin.executor
        .select({ claimExpiresAt: outboxDeliveries.claimExpiresAt })
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxDeliveryId, owned.deliveryId));
      yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void, 'demo').pipe(
        Effect.provideContext(f.context),
      );
      expect((yield* f.deliveries).find((row) => row.attemptRows === 1)).toMatchObject({
        attemptsCount: 1,
        claimedBy: null,
        debtRevision: next.snapshot.composition.revision,
        status: 'pending',
      });
      const [attempt] = yield* f.admin.executor.select().from(outboxAttempts);
      expect(attempt?.finishedAt).toBeTruthy();
      expect(attempt?.errorMessage).toContain('interrupted by demo release');
      yield* repository.complete(owned, yield* DateTime.nowAsDate).pipe(Effect.flip);
      // The interrupted handler may still run until its lease ends, so the next release waits for that and runs the rest.
      const [waiting] = yield* f.admin.executor
        .select({ availableAt: outboxDeliveries.availableAt })
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxDeliveryId, owned.deliveryId));
      expect(waiting?.availableAt.getTime()).toBe((held?.claimExpiresAt?.getTime() ?? 0) + 10_000);
      yield* runHostCycle(f.runtime, next, worker);
      const afterFirstCycle = yield* f.deliveries;
      expect(afterFirstCycle.filter((row) => row.status === 'done')).toHaveLength(2);
      expect(afterFirstCycle.find((row) => row.outboxDeliveryId === owned.deliveryId)?.status).toBe('pending');
      yield* passInterruptedLease(f.admin);
      yield* runHostCycle(f.runtime, next, worker);
      expect((yield* f.deliveries).every((row) => row.status === 'done')).toBe(true);
      expect(yield* f.durableWork).toEqual([]);
    }),
  );

  suite.effect(
    'publishes while the retiring host works off a projection queue and holds a Symmy job longer than any drain',
    () =>
      Effect.gen(function* releaseDuringImport() {
        // Half a minute of work for the retiring host's three loops: far more than this publication may take.
        const ROWS = 600;
        const projected: number[] = [];
        const record = (row: number) => Effect.sync(() => projected.push(row)).pipe(Effect.asVoid);
        const project = projectionWorker((row) => Effect.sleep('150 millis').pipe(Effect.andThen(record(row))));
        const projectNext = projectionWorker(record);
        const f = yield* fixture('due', [project]);
        const next = yield* symmyRelease(`${FIXTURE_NAME}-during-import`, symmyWorker(Effect.void), 7200, [
          projectNext,
        ]);
        yield* f.admin.executor.execute(
          sql`
          with added as (
            insert into core.outbox_messages (tenant_id, domain_event_id, producer_module_key, topic, payload_json, matched_at)
            select tenant_id, domain_event_id, producer_module_key, ${PROJECTION_TOPIC}, jsonb_build_object('row', n), matched_at
            from core.outbox_messages cross join generate_series(1, ${ROWS}::int) n
            where outbox_message_id = ${f.messageIds[0]} returning outbox_message_id
          )
          insert into core.outbox_deliveries (outbox_message_id, worker_key, consumer_module_key)
          select outbox_message_id, ${PROJECTION_WORKER}, ${SYMMY} from added`,
          'objects',
        );

        // The retiring host: three loops project rows, one runs a Symmy job whose handler never ends by itself.
        const started = yield* Deferred.make<string>();
        const stoppedAt = new Map<string, number>();
        const hung = importWorker((jobId) =>
          Deferred.succeed(started, jobId).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => noteTime(stoppedAt, jobId)),
          ),
        );
        const old = yield* runHost(f.runtime, f.retiring, [[project], [project], [project], [hung]]).pipe(
          Effect.forkScoped,
        );
        const job = yield* Deferred.await(started);

        yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void, 'demo').pipe(
          Effect.provideContext(f.context),
          Effect.timeout('15 seconds'),
        );
        // The queue crossed instead of being worked off first.
        expect(projected.length).toBeLessThan(ROWS);

        // The next release's host starts at once, beside a retiring host that has not noticed yet.
        const finished = new Map<string, number>();
        const working = importWorker((jobId) => noteTime(finished, jobId));
        const fresh = yield* runHost(f.runtime, next, [[projectNext], [projectNext], [projectNext], [working]]).pipe(
          Effect.forkScoped,
        );
        const unfinished = f.admin.executor.execute<{ readonly left: number }>(
          sql`select count(*)::int as left from core.outbox_deliveries where status <> 'done'`,
          'objects',
        );
        yield* unfinished.pipe(
          Effect.repeat({ schedule: Schedule.spaced('200 millis'), until: ([row]) => row?.left === 0 }),
          Effect.timeout('90 seconds'),
        );
        yield* Fiber.interrupt(fresh);
        yield* Fiber.interrupt(old);

        // Nobody ran the job again before the old handler had stopped, and every job ran to its end exactly once.
        expect(finished.size).toBe(f.messageIds.length);
        expect(stoppedAt.get(job)).toBeLessThan(finished.get(job) ?? 0);
        const rows = yield* f.deliveries;
        expect(rows.every(({ status }) => status === 'done')).toBe(true);
        expect(rows.filter(({ attemptRows }) => attemptRows === 2)).toHaveLength(1);
        // The interrupted attempt cost the job nothing of its budget beyond having been tried.
        expect(rows.every(({ attemptsCount }) => attemptsCount <= 2)).toBe(true);
        expect(projected.toSorted((left, right) => left - right)).toEqual(
          Array.from({ length: ROWS }, (_, index) => index + 1),
        );
        expect(yield* f.durableWork).toEqual([]);
      }),
    180_000,
  );

  suite.effect('takes back an import the retiring host claimed after the release began to drain', () =>
    Effect.gen(function* interruptWhileDraining() {
      const f = yield* fixture('due');
      const worker = symmyWorker(Effect.void);
      const next = yield* symmyRelease(`${FIXTURE_NAME}-late-claim`, worker, 7200);
      const [late] = yield* f.deliveries;
      const deliveryId = Option.getOrThrow(Option.fromUndefinedOr(late)).outboxDeliveryId;
      // An owner's durable workflow forces the drain; it ends, and once the phase is `draining` an import is claimed.
      yield* f.admin.executor.insert(applicationCompositionDurableWork).values({
        originalRevision: f.retiring.snapshot.composition.revision,
        ownerModuleKey: 'fixture.owner',
        workId: 'late-claim',
      });
      const authority = f.admin.executor.select().from(applicationCompositionAuthority);
      yield* authority.pipe(
        Effect.repeat({
          schedule: Schedule.spaced('50 millis'),
          until: ([row]) => row?.durableWorkAdmission === 'closed',
        }),
        Effect.andThen(
          f.admin.executor
            .delete(applicationCompositionDurableWork)
            .where(eq(applicationCompositionDurableWork.workId, 'late-claim')),
        ),
        Effect.forkScoped,
      );
      let claims = 0;
      const claimLate = Effect.gen(function* claimLateEffect() {
        const [row] = yield* authority;
        if (row?.phase === 'draining') {
          claims += 1;
          yield* f.admin.executor
            .update(outboxDeliveries)
            .set({
              attemptsCount: 1,
              claimedAt: sql`clock_timestamp()`,
              claimedBy: 'retiring-host',
              claimExpiresAt: sql`clock_timestamp() + interval '3 minutes'`,
              status: 'processing',
            })
            .where(eq(outboxDeliveries.outboxDeliveryId, deliveryId));
          yield* f.admin.executor.insert(outboxAttempts).values({ outboxDeliveryId: deliveryId });
        }
      });
      yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, claimLate, 'demo').pipe(
        Effect.provideContext(f.context),
        Effect.timeout('15 seconds'),
      );
      expect(claims).toBe(1);
      expect((yield* f.deliveries).find((row) => row.outboxDeliveryId === deliveryId)).toMatchObject({
        attemptsCount: 1,
        claimedBy: null,
        debtRevision: next.snapshot.composition.revision,
        status: 'pending',
      });
    }),
  );

  for (const cutover of ['demo', 'drain'] as const) {
    suite.effect(`a release whose deploy ran out of time leaves the running one serving (${cutover})`, () =>
      Effect.gen(function* lostDeploy() {
        const f = yield* fixture('due');
        const worker = symmyWorker(Effect.void);
        const next = yield* symmyRelease(`${FIXTURE_NAME}-lost-${cutover}`, worker, 7200);
        const attempt = (journal: Effect.Effect<void>, closesInMs: number) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              publishApplicationCompositionAuthoritySnapshot(
                next.snapshot,
                journal,
                Effect.void,
                cutover,
                now + closesInMs,
              ),
            ),
            Effect.provideContext(f.context),
          );
        // Already too late, and too late only once the takeover is about to commit.
        for (const [journal, closesInMs] of [
          [Effect.void, 0],
          [Effect.sleep('4 seconds'), 3000],
        ] as const) {
          const failure = yield* attempt(journal, closesInMs).pipe(Effect.flip);
          expect(Schema.is(ApplicationCompositionAuthorityError)(failure) ? failure.reason : failure).toContain(
            'The deploy of this release ran out of time',
          );
          const [row] = yield* f.admin.executor.select().from(applicationCompositionAuthority);
          expect(row).toMatchObject({
            durableWorkAdmission: 'open',
            phase: 'active',
            revision: f.retiring.snapshot.composition.revision,
          });
        }
        // The running release still works its own jobs, and the next deploy takes over as usual.
        yield* runHostCycle(f.runtime, f.retiring, worker);
        expect((yield* f.deliveries).every(({ status }) => status === 'done')).toBe(true);
        yield* attempt(Effect.void, 60_000);
        const [taken] = yield* f.admin.executor.select().from(applicationCompositionAuthority);
        expect(taken?.revision).toBe(next.snapshot.composition.revision);
      }),
    );
  }

  suite.effect('drains a Search projection without waiting for a simultaneous demo import', () =>
    Effect.gen(function* mixedDemoHandover() {
      const f = yield* fixture('due');
      const worker = symmyWorker(Effect.void);
      const next = yield* symmyRelease(`${FIXTURE_NAME}-projection`, worker, 7200);
      const repository = makeOutboxRepository(f.runtime, yield* SecureRandom.SecureRandom);
      const authority = makeActiveApplicationCompositionService(Effect.succeed(f.retiring.snapshot));
      const owned = Option.getOrThrow(
        yield* withWorkerRuntimeBinding(
          { authority, expectedDeployment: f.retiring.contract.deployment, registrations: [worker] },
          repository.claimNext(
            [worker],
            FIXTURE_NAME,
            yield* DateTime.nowAsDate,
            f.retiring.snapshot.composition.revision,
          ),
        ).pipe(Effect.provideService(ActiveApplicationCompositionService, authority)),
      );
      const projection = 'commerce.search.observe-catalog-variant-axes-changed';
      yield* f.runtime
        .insert(tenantModuleStates)
        .values({ moduleKey: 'commerce.search', state: 'active', tenantId: f.tenantId });
      yield* f.admin.executor.execute(
        sql`
        with added as (
          insert into core.outbox_messages (tenant_id, domain_event_id, producer_module_key, topic, matched_at)
          select tenant_id, domain_event_id, 'commerce.catalog', 'commerce.catalog.variant-axes-changed.v1', matched_at
          from core.outbox_messages where outbox_message_id = ${f.messageIds[0]} returning outbox_message_id
        )
        insert into core.outbox_deliveries (outbox_message_id, worker_key, consumer_module_key)
        select outbox_message_id, ${projection}, 'commerce.search' from added`,
        'objects',
      );
      // The Search consumer finishes its own work after admission closes. Symmy never acknowledges.
      let completed = false;
      const finishProjection = Effect.gen(function* finishProjection() {
        const [row] = yield* f.admin.executor.select().from(applicationCompositionAuthority);
        if (row?.phase === 'active' && row.durableWorkAdmission === 'closed') {
          expect((yield* f.deliveries).every(({ status }) => status === 'pending')).toBe(true);
          const updated = yield* f.admin.executor
            .update(outboxDeliveries)
            .set({ status: 'done' })
            .where(sql`${outboxDeliveries.workerKey} = ${projection} and ${outboxDeliveries.status} = 'pending'`)
            .returning({ id: outboxDeliveries.outboxDeliveryId });
          expect(updated).toHaveLength(1);
          completed = true;
        }
      });
      yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, finishProjection, 'demo').pipe(
        Effect.provideContext(f.context),
        Effect.timeout('10 seconds'),
      );
      expect(completed).toBe(true);
      expect(
        (yield* f.deliveries).every(({ debtRevision }) => debtRevision === next.snapshot.composition.revision),
      ).toBe(true);
      yield* repository.complete(owned, yield* DateTime.nowAsDate).pipe(Effect.flip);
      yield* passInterruptedLease(f.admin);
      yield* runHostCycle(f.runtime, next, worker);
      expect(yield* f.durableWork).toEqual([]);
    }),
  );

  suite.effect('does not reserve a delivery underneath an admitted worker before acquiring the claim fence', () =>
    Effect.gen(function* reserveOnlyAfterClaimFence() {
      const f = yield* fixture('due');
      const next = yield* symmyRelease(`${FIXTURE_NAME}-lock-order`, symmyWorker(Effect.void), 7200);
      const admitted = yield* Deferred.make<true>();
      const worker = f.runtime.transaction((tx) =>
        Effect.gen(function* admittedWorker() {
          yield* lockApplicationCompositionAuthority(tx, f.retiring.snapshot.composition.revision, 'worker');
          yield* Deferred.succeed(admitted, true);
          yield* tx
            .execute<{ readonly blocked: boolean }>(
              sql`select exists (select 1 from pg_locks where locktype = 'advisory'
              and not granted and mode = 'ExclusiveLock' and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked`,
              'objects',
            )
            .pipe(Effect.repeat({ schedule: Schedule.spaced('10 millis'), until: publicationQueued }));
          // The publisher is queued behind this worker. None of its long-lived KEY SHARE reservations may
          // precede the fence: the worker still has the right to claim any of these rows until it commits.
          const free = yield* tx
            .select({ id: outboxDeliveries.outboxDeliveryId })
            .from(outboxDeliveries)
            .where(eq(outboxDeliveries.status, 'pending'))
            .for('update', { skipLocked: true });
          expect(free).toHaveLength(f.messageIds.length);
        }),
      );
      const publish = Deferred.await(admitted).pipe(
        Effect.andThen(publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void)),
        Effect.provideContext(f.context),
      );
      yield* Effect.all([worker, publish], { concurrency: 2 }).pipe(Effect.timeout('10 seconds'));
      expect(
        (yield* f.deliveries).every(({ debtRevision }) => debtRevision === next.snapshot.composition.revision),
      ).toBe(true);
    }),
  );

  suite.effect('finishes in-flight work but excludes transferable jobs from the old host at both fences', () =>
    Effect.gen(function* claimDuringHandover() {
      const f = yield* fixture('due');
      const worker = symmyWorker(Effect.void);
      const next = yield* symmyRelease(`${FIXTURE_NAME}-racing`, worker, 7200);
      const repository = makeOutboxRepository(f.runtime, yield* SecureRandom.SecureRandom);
      const authority = makeActiveApplicationCompositionService(Effect.succeed(f.retiring.snapshot));
      const claim = Effect.gen(function* oldWorkerClaim() {
        return yield* withWorkerRuntimeBinding(
          { authority, expectedDeployment: f.retiring.contract.deployment, registrations: [worker] },
          repository.claimNext(
            [worker],
            FIXTURE_NAME,
            yield* DateTime.nowAsDate,
            f.retiring.snapshot.composition.revision,
          ),
        ).pipe(Effect.provideService(ActiveApplicationCompositionService, authority));
      });
      const owned = Option.getOrThrow(yield* claim);
      yield* Effect.sleep('500 millis').pipe(
        Effect.andThen(DateTime.nowAsDate),
        Effect.flatMap((now) => repository.complete(owned, now)),
        Effect.forkScoped,
      );
      const phases: string[] = [];
      const verify = Effect.gen(function* raceOldWorker() {
        const [row] = yield* f.admin.executor.select().from(applicationCompositionAuthority);
        phases.push(row?.phase ?? 'absent');
        expect(Option.isNone(yield* claim)).toBe(true);
      });
      yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, verify).pipe(
        Effect.provideContext(f.context),
      );
      expect(phases).toEqual(['active', 'draining']);
      const rows = yield* f.deliveries;
      expect(rows.filter((row) => row.status === 'done')).toHaveLength(1);
      expect(rows.filter((row) => row.status === 'pending')).toMatchObject([
        { attemptsCount: 0, debtRevision: next.snapshot.composition.revision },
        { attemptsCount: 0, debtRevision: next.snapshot.composition.revision },
      ]);
      yield* runHostCycle(f.runtime, next, worker);
      for (const row of yield* f.deliveries) {
        expect(row).toMatchObject({ attemptRows: 1, attemptsCount: 1, status: 'done' });
      }
      expect(yield* f.durableWork).toEqual([]);
    }),
  );

  suite.effect('releases reserved jobs to the retiring worker when publication rolls back', () =>
    Effect.gen(function* rollbackHandover() {
      const f = yield* fixture('due');
      const worker = symmyWorker(Effect.void);
      const next = yield* symmyRelease(`${FIXTURE_NAME}-rollback`, worker, 7200);
      const failure = yield* publishApplicationCompositionAuthoritySnapshot(
        next.snapshot,
        Effect.fail('provider refused'),
        Effect.void,
      ).pipe(Effect.provideContext(f.context), Effect.flip);
      expect(failure).toBe('provider refused');
      const [row] = yield* f.admin.executor.select().from(applicationCompositionAuthority);
      expect(row).toMatchObject({
        durableWorkAdmission: 'open',
        phase: 'active',
        revision: f.retiring.snapshot.composition.revision,
      });
      yield* runHostCycle(f.runtime, f.retiring, worker);
      for (const delivery of yield* f.deliveries) {
        expect(delivery).toMatchObject({ attemptRows: 1, attemptsCount: 1, status: 'done' });
      }
      expect(yield* f.durableWork).toEqual([]);
    }),
  );

  suite.effect('moves due Symmy jobs with their debt before their first claim', () =>
    Effect.gen(function* publishDueJobs() {
      const f = yield* fixture('due');
      const worker = symmyWorker(Effect.void);
      const next = yield* symmyRelease(`${FIXTURE_NAME}-due`, worker, 7200);
      yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void).pipe(
        Effect.provideContext(f.context),
      );
      const rows = yield* f.deliveries;
      expect(rows).toHaveLength(f.messageIds.length);
      for (const row of rows) {
        expect(row).toMatchObject({
          attemptRows: 0,
          attemptsCount: 0,
          debtRevision: next.snapshot.composition.revision,
          status: 'pending',
        });
      }
      yield* runHostCycle(f.runtime, next, worker);
      for (const row of yield* f.deliveries) {
        expect(row).toMatchObject({ attemptRows: 1, attemptsCount: 1, status: 'done' });
      }
      expect(yield* f.durableWork).toEqual([]);
    }),
  );

  suite.effect(
    'publishes the next release over the real 93a8c77fa3 authority, and its host runs each job exactly once more',
    () =>
      Effect.gen(function* publishesOverStableAuthority() {
        const f = yield* fixture('backoff');
        const nextWorker = symmyWorker(Effect.void);
        const next = yield* symmyRelease(`${FIXTURE_NAME}-next`, nextWorker, 7200);

        // The app host's own publication entry, as it runs at boot.
        yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void).pipe(
          Effect.provideContext(f.context),
        );
        const [authority] = yield* f.admin.executor.select().from(applicationCompositionAuthority);
        expect(authority).toMatchObject({
          durableWorkAdmission: 'open',
          phase: 'active',
          revision: next.snapshot.composition.revision,
        });
        // Nothing ran during the publication, and the debt moved with its deliveries.
        for (const row of yield* f.deliveries) {
          expect(row).toMatchObject({
            attemptRows: 1,
            attemptsCount: STABLE_ATTEMPTS,
            claimedBy: null,
            debtRevision: next.snapshot.composition.revision,
            status: 'pending',
          });
        }
        expect((yield* f.durableWork).map(({ revision }) => revision)).toEqual(
          STABLE_BACKOFF_SECONDS.map(() => next.snapshot.composition.revision),
        );

        // Before `available_at` the next release's host leaves them alone.
        yield* runHostCycle(f.runtime, next, nextWorker);
        for (const row of yield* f.deliveries) {
          expect(row).toMatchObject({ attemptRows: 1, attemptsCount: STABLE_ATTEMPTS, status: 'pending' });
        }

        // The backoffs end: the next release's host runs each exactly once more, and the debt settles. A second in
        // the past, since the claim compares in whole milliseconds against the database's microseconds.
        yield* f.admin.executor
          .update(outboxDeliveries)
          .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
          .where(inArray(outboxDeliveries.outboxMessageId, f.messageIds));
        yield* runHostCycle(f.runtime, next, nextWorker);
        for (const row of yield* f.deliveries) {
          expect(row).toMatchObject({ attemptRows: 2, attemptsCount: STABLE_ATTEMPTS + 1, status: 'done' });
        }
        expect(yield* f.durableWork).toEqual([]);
        // The drain needed no budget: the publication never waited for the half-hour backoffs.
        expect(APPLICATION_COMPOSITION_PUBLICATION_BUDGETS.drainMs).toBeLessThan(STABLE_BACKOFF_SECONDS[0] * 1000);
      }),
  );

  suite.effect('still refuses when the next release changes the Symmy payload schema, naming exactly that', () =>
    Effect.gen(function* refusesChangedPayloadSchema() {
      const f = yield* fixture('backoff');
      const changed = defineOutboxWorker(
        {
          ...executeSymmyJobWorker.descriptor,
          payloadSchema: Schema.Struct({ jobId: SymmyJobIdSchema, page: Schema.Int }),
        },
        () => Effect.void,
      );
      const next = yield* symmyRelease(`${FIXTURE_NAME}-changed`, changed, 7200);
      const failure = yield* publishApplicationCompositionAuthoritySnapshot(
        next.snapshot,
        Effect.void,
        Effect.void,
      ).pipe(Effect.provideContext(f.context), Effect.flip);
      const reason = Schema.is(ApplicationCompositionAuthorityError)(failure) ? failure.reason : '';
      expect(reason).toContain('drain was not started: durable admission is unchanged');
      expect(reason).toContain(`--worker-key ${SYMMY_JOB_WORKER}`);
      expect(reason).toContain(
        `not carried over: payload schema hash differs: ${outboxDeliveryContractOf(executeSymmyJobWorker.descriptor).payloadSchemaSha256} vs ${outboxDeliveryContractOf(changed.descriptor).payloadSchemaSha256}`,
      );
      // The debt stays with the revision that still holds the authority.
      for (const row of yield* f.deliveries) {
        expect(row).toMatchObject({ debtRevision: f.retiring.snapshot.composition.revision, status: 'pending' });
      }
    }),
  );
});
