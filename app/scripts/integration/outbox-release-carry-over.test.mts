/**
 * STABLE on 17 December 2026: a tenant module's delivery that failed and backs off for half an hour blocked every
 * release, including the one that fixes it, because the drain waited for an attempt due after its budget.
 *
 * A delivery that is merely waiting out a retry backoff is idle, not in flight. Under a worker descriptor the next
 * release ships unchanged (and a versioned topic), it crosses the release boundary: the publication proceeds and the
 * next release's own Outbox host runs its next attempt, once, at `available_at`. Under a changed descriptor the
 * publication is still refused before durable admission closes, with the supported action named. A claimed delivery
 * is in flight on the retiring release and is drained exactly as before.
 */
import { createHash } from 'node:crypto';

import { applicationCompositionContentRevision, DATABASE_POOLS } from '@app/core-runtime';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { Clock, DateTime, Deferred, Duration, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CoreDatabase, makeCoreDatabase } from '../../packages/core-runtime/src/db/client.ts';
import type { CoreDbExecutor } from '../../packages/core-runtime/src/db/types.ts';
import {
  applicationCompositionAuthority,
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
/** Half an hour, as the Symmy job worker backs off: far beyond the five-minute drain budget. */
const BACKOFF_MS = 1_800_000;

class CarryOverFixtureFailure extends Schema.TaggedError<CarryOverFixtureFailure>()('CarryOverFixtureFailure', {
  reason: Schema.String,
}) {}

/** The worker as a release ships it: same descriptor in both releases unless the topic changes. */
const workerFor = (topic: string, outcome: 'fails' | 'succeeds') =>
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
      payloadSchema: Schema.Struct({ id: Schema.String }),
      producerModuleKey: producer,
      retryPolicy: { initialBackoffMs: BACKOFF_MS, maxAttempts: 60, maxBackoffMs: BACKOFF_MS, multiplier: 2 },
      topic,
      workerKey: WORKER_KEY,
    },
    () =>
      outcome === 'fails'
        ? Effect.fail(new CarryOverFixtureFailure({ reason: 'workload_binding_not_active' }))
        : Effect.void,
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
 * Its message carries no completion debt, as the Symmy job message does not.
 */
const fixture = Effect.gen(function* carryOverFixture() {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'publication-release-carry-over',
  });
  yield* isolated.migrateCoreSchema();
  const retiring = yield* releaseWith(`${FIXTURE_NAME}-old`, [workerFor(TOPIC_V1, 'fails')], 3600);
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
  const owners = Layer.succeed(LegacyCompletionPublication, {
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
          payloadJson: { id: tenantId },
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
    delivery,
    layer: Layer.merge(owners, Layer.succeed(CoreDatabase, admin)),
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
    coreSystemConsumers: sets.liveCoreSystemConsumers,
    idleCarriedOverWorkerKeys: sets.idleCarriedOverWorkerKeys,
  });
  const blockers = yield* f.admin.executor.transaction((transaction) => countDrainBlockers(transaction, successor));
  return {
    blockers: blockers.deliveries,
    outcome: row === undefined ? undefined : classifyDrainWork(row).outcome,
    sets,
  };
});

it.layer(services, { excludeTestServices: true })('a tenant-module delivery backing off across a release', (suite) => {
  suite.effect(
    'carries over under an identical descriptor: the release publishes and its host runs the next attempt once',
    () =>
      Effect.gen(function* carriesOverIdleDelivery() {
        const f = yield* fixture;
        const next = yield* releaseWith(`${FIXTURE_NAME}-new`, [workerFor(TOPIC_V1, 'succeeds')], 7200);
        const view = yield* drainView(f, next.snapshot);
        expect(view.sets.idleCarriedOverWorkerKeys).toContain(WORKER_KEY);
        expect(view).toMatchObject({ blockers: 0, outcome: 'carry-over' });

        yield* publishApplicationCompositionAuthoritySnapshot(next.snapshot, Effect.void, Effect.void).pipe(
          Effect.provide(f.layer),
        );
        expect((yield* f.authority)[0]).toMatchObject({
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
          .set({ availableAt: sql`clock_timestamp()` })
          .where(eq(outboxDeliveries.outboxDeliveryId, carried.outboxDeliveryId));
        yield* runHostCycle(f.runtime, next);
        expect(yield* f.delivery).toMatchObject({ attemptRows: 2, attemptsCount: 2, status: 'done' });
      }),
  );

  suite.effect('still refuses before admission closes when the next release changed the descriptor', () =>
    Effect.gen(function* refusesChangedDescriptor() {
      const f = yield* fixture;
      const next = yield* releaseWith(`${FIXTURE_NAME}-changed`, [workerFor(TOPIC_V2, 'succeeds')], 7200);
      const view = yield* drainView(f, next.snapshot);
      expect(view.sets.idleCarriedOverWorkerKeys).not.toContain(WORKER_KEY);
      expect(view).toMatchObject({ blockers: 1, outcome: 'block' });

      const failure = yield* publishApplicationCompositionAuthoritySnapshot(
        next.snapshot,
        Effect.void,
        Effect.void,
      ).pipe(Effect.provide(f.layer), Effect.flip);
      expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
      const reason = Schema.is(ApplicationCompositionAuthorityError)(failure) ? failure.reason : '';
      expect(reason).toContain('drain was not started: durable admission is unchanged');
      expect(reason).toContain(
        `scheduled-beyond-budget: --tenant-id ${f.tenantId} --message-id ${f.messageId} --worker-key ${WORKER_KEY}`,
      );
      // The refusal names the supported action, not just the row.
      expect(reason).toContain('its worker descriptor differs between the two releases');
      expect(reason).toContain('outbox-retry-pending-delivery.mts');
      expect((yield* f.authority)[0]).toMatchObject({
        durableWorkAdmission: 'open',
        phase: 'active',
        revision: f.retiring.snapshot.composition.revision,
      });
      expect(yield* f.delivery).toMatchObject({ attemptRows: 1, attemptsCount: 1, status: 'pending' });
    }),
  );

  suite.effect('drains a claimed delivery on the retiring release as before', () =>
    Effect.gen(function* drainsClaimedDelivery() {
      const f = yield* fixture;
      const next = yield* releaseWith(`${FIXTURE_NAME}-new`, [workerFor(TOPIC_V1, 'succeeds')], 7200);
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
      // Once it settles back into its backoff, it is idle again and carries over.
      yield* f.admin.executor
        .update(outboxDeliveries)
        .set({
          availableAt: sql`clock_timestamp() + interval '30 minutes'`,
          claimedAt: null,
          claimedBy: null,
          claimExpiresAt: null,
          status: 'pending',
        })
        .where(eq(outboxDeliveries.outboxDeliveryId, carried.outboxDeliveryId));
      expect(yield* drainView(f, next.snapshot)).toMatchObject({ blockers: 0, outcome: 'carry-over' });
    }),
  );
});
