import { PgClient } from '@effect/sql-pg';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import type { Context } from 'effect';
import { Clock, DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Redacted, Schema, Tracer, pipe } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { isSqlError, LockTimeoutError } from 'effect/sql/SqlError';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import {
  applicationCompositionAuthority,
  domainEvents,
  outboxAttempts,
  outboxDeliveries,
  outboxMessages,
  tenantModuleStates,
  tenants,
} from '../../src/db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../../src/db/types.ts';
import { findPostgresFailure } from '../../src/database/postgres-failure.ts';
import {
  ApplicationCompositionAuthorityError,
  lockApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
} from '../../src/modules/application-composition-authority.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import {
  readWorkerModuleOperationRequirement,
  requireModuleOperation,
} from '../../src/modules/module-operation-requirement.ts';
import { OntosOperationContractSchema } from '../../src/modules/manifest.ts';
import { defineOutboxWorker, extractOutboxWorkerSubscriptions } from '../../src/outbox/definition.ts';
import type { AnyOutboxWorkerRegistration, OutboxWorkerHandlerContext } from '../../src/outbox/definition.ts';
import type { OutboxClaim, OutboxRepositoryService } from '../../src/outbox/repository.ts';
import { OutboxClaimLostError, OutboxWorkerDeferred } from '../../src/outbox/errors.ts';
import { makeOutboxRepository as makeNativeOutboxRepository, makeOutboxWake } from '../../src/outbox/repository.ts';
import { makeNativeOutboxWorkerFixture } from '../support/outbox-worker-native-fixture.ts';
import { makeOutboxRuntime } from '../../src/outbox/runtime.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';
import {
  awaitTestCoreOutboxMessageLock,
  matchTestCoreOutbox,
  testCoreDatabase,
} from '../../src/testing/owner-evidence.ts';
import { purgeFixtureRows } from '../support/fixture-cleanup.ts';

const MessageKeySchema = Schema.String.pipe(Schema.brand('MessageKey'));
const payloadSchema = Schema.Struct({ messageKey: MessageKeySchema });
/** The job a wake-primitive message names; the wake matches it by payload equality. */
const WakeJobIdSchema = Schema.String.pipe(Schema.brand('OutboxWakeJobId'));
const dateAt = (instant: string): Date => DateTime.toDateUtc(DateTime.makeUnsafe(instant));
const advanceDate = (date: Date, milliseconds: number): Date =>
  DateTime.makeUnsafe(date).pipe(DateTime.add({ milliseconds }), DateTime.toDateUtc);
const makeWorker = (
  workerKey: string,
  options: {
    readonly consumerModuleKey?: string;
    readonly maxAttempts?: number;
    readonly topic?: string;
  } = {},
) =>
  defineOutboxWorker(
    {
      consumerModuleKey: options.consumerModuleKey ?? 'consumer.fixture',
      entrypoint: defineTenantModuleEntrypoint({
        access: 'background',
        authorization: { kind: 'owner_local_background' },
        entrypointKey: workerKey,
        moduleKey: options.consumerModuleKey ?? 'consumer.fixture',
        role: 'worker',
      }),
      leaseDurationMs: 1000,
      payloadSchema,
      producerModuleKey: 'producer.fixture',
      retryPolicy: {
        initialBackoffMs: 1000,
        maxAttempts: options.maxAttempts ?? 3,
        maxBackoffMs: 4000,
        multiplier: 2,
      },
      topic: options.topic ?? 'producer.fixture.message-created',
      workerKey,
    },
    () => Effect.void,
  );
const makeOutboxRepository = (
  database: CoreDatabaseExecutor,
  crypto: SecureRandom.SecureRandom['Service'],
  fixture?: ReturnType<typeof makeNativeOutboxWorkerFixture>,
): OutboxRepositoryService => {
  const repository = makeNativeOutboxRepository(database, crypto);
  return fixture === undefined
    ? repository
    : {
        ...repository,
        // These direct repository tests prove native claiming. Handler lease tests hold the entire process binding.
        claimNext: (registrations, ...claimArguments) =>
          fixture.bind(registrations, repository.claimNext(registrations, ...claimArguments)),
      };
};
const publishAuthority = Effect.fn(function* publishAuthority(
  database: CoreDatabaseExecutor,
  registrations: readonly AnyOutboxWorkerRegistration[],
  options: {
    readonly buildSuffix?: string;
    readonly phase?: 'active' | 'draining';
    readonly validUntil?: Date;
  } = {},
) {
  const fixture = makeNativeOutboxWorkerFixture(registrations, options);
  const now = yield* DateTime.nowAsDate;
  const values = {
    authorityKey: 'active',
    phase: options.phase ?? 'active',
    revision: fixture.revision,
    subscriptionsJson: extractOutboxWorkerSubscriptions(registrations),
    updatedAt: now,
    validUntil: options.validUntil ?? advanceDate(now, 3_600_000),
  };
  // Fixture state is replaced, never transitioned: an update from a draining row of the same revision back to
  // active is refused unless a drain abandonment is recorded.
  yield* database
    .delete(applicationCompositionAuthority)
    .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
  yield* database.insert(applicationCompositionAuthority).values(values);
  return fixture;
});
const insertTenant = (database: CoreDatabaseExecutor) =>
  Effect.gen(function* insertTenantEffect() {
    const tenantId = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
    yield* database.insert(tenants).values({
      defaultLocale: 'en',
      name: 'Outbox Runtime Integration',
      slug: `outbox-runtime-${tenantId}`,
      status: 'active',
      tenantId,
    });
    return tenantId;
  });
const activateConsumer = (
  database: CoreDatabaseExecutor,
  tenantId: string,
  state = 'active',
  moduleKey = 'consumer.fixture',
) =>
  database.insert(tenantModuleStates).values({
    moduleKey,
    state,
    tenantId,
  });
const insertMessage = (
  database: CoreDatabaseExecutor,
  tenantId: string,
  topic = 'producer.fixture.message-created',
  invalidPayload = false,
  jobId?: string,
) =>
  Effect.gen(function* insertMessageEffect() {
    const messageKey = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
    const payload = { messageKey: invalidPayload ? 42 : messageKey };
    const payloadJson = jobId === undefined ? payload : { ...payload, jobId };
    const event = Option.getOrThrow(
      Option.fromNullishOr(
        (yield* database
          .insert(domainEvents)
          .values({
            eventType: topic,
            payloadJson,
            producerModuleKey: 'producer.fixture',
            subjectModuleKey: 'producer.fixture',
            subjectResourceId: messageKey,
            subjectResourceType: 'outbox-test',
            tenantId,
          })
          .returning({
            domainEventId: domainEvents.domainEventId,
            tenantSequenceNo: domainEvents.tenantSequenceNo,
          }))[0],
      ),
    );
    expect(event).toBeDefined();
    const message = Option.getOrThrow(
      Option.fromNullishOr(
        (yield* database
          .insert(outboxMessages)
          .values({
            domainEventId: event.domainEventId,
            payloadJson,
            producerModuleKey: 'producer.fixture',
            tenantId,
            topic,
          })
          .returning({ messageId: outboxMessages.outboxMessageId }))[0],
      ),
    );
    expect(message).toBeDefined();
    return { ...event, ...message };
  });
const cleanupTenant = (database: CoreDatabaseExecutor, tenantId: string) =>
  Effect.gen(function* cleanupTenantEffect() {
    const messageRows = yield* database
      .select({ messageId: outboxMessages.outboxMessageId })
      .from(outboxMessages)
      .where(eq(outboxMessages.tenantId, tenantId));
    const messageIds = messageRows.map(({ messageId }) => messageId);
    const deliveries = yield* database
      .select({ deliveryId: outboxDeliveries.outboxDeliveryId })
      .from(outboxDeliveries)
      .where(inArray(outboxDeliveries.outboxMessageId, messageIds));
    yield* database.delete(outboxAttempts).where(
      inArray(
        outboxAttempts.outboxDeliveryId,
        deliveries.map(({ deliveryId }) => deliveryId),
      ),
    );
    yield* database.delete(outboxDeliveries).where(inArray(outboxDeliveries.outboxMessageId, messageIds));
    yield* purgeFixtureRows([
      database.delete(outboxMessages).where(eq(outboxMessages.tenantId, tenantId)),
      database.delete(domainEvents).where(eq(domainEvents.tenantId, tenantId)),
      database.delete(tenantModuleStates).where(eq(tenantModuleStates.tenantId, tenantId)),
      database.delete(tenants).where(eq(tenants.tenantId, tenantId)),
    ]);
  });
/** Each test owns the database and tenant until its scoped finalizers complete. */
const tenantFixture = Effect.gen(function* tenantFixture() {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'stabilization-1234-outbox-clock',
  });
  yield* isolated.migrateCoreSchema();
  const configuration = isolated.connections;
  const { executor: database } = yield* makeCoreDatabase(configuration.runtime, DATABASE_POOLS.worker);
  const { executor: adminDatabase } = yield* makeCoreDatabase(configuration.admin, DATABASE_POOLS.operator);
  yield* Effect.acquireRelease(Effect.void, () =>
    adminDatabase
      .delete(applicationCompositionAuthority)
      .where(eq(applicationCompositionAuthority.authorityKey, 'active'))
      .pipe(Effect.orDie),
  );
  const tenantId = yield* Effect.acquireRelease(insertTenant(database), (id) =>
    cleanupTenant(database, id).pipe(Effect.orDie),
  );
  return { adminDatabase, configuration, database, tenantId };
});

/** Seed and match one worker against a clock advanced beyond its pending rows. */
const matchedWorker = Effect.fn(function* matchedWorker(
  adminDatabase: CoreDatabaseExecutor,
  database: CoreDatabaseExecutor,
  tenantId: string,
  workerKey: string,
  options: Parameters<typeof makeWorker>[1] & {
    readonly invalidLastPayload?: boolean;
    readonly messages?: number;
  } = {},
) {
  yield* activateConsumer(database, tenantId, 'active', options.consumerModuleKey);
  const messages = yield* Effect.forEach(Array.from({ length: options.messages ?? 1 }), (_value, index) =>
    insertMessage(
      database,
      tenantId,
      'producer.fixture.message-created',
      options.invalidLastPayload === true && index === (options.messages ?? 1) - 1,
    ),
  );
  const registration = makeWorker(workerKey, options);
  const claimFixture = yield* publishAuthority(adminDatabase, [registration]);
  const compositionRevision = claimFixture.revision;
  const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom, claimFixture);
  const now = advanceDate(yield* DateTime.nowAsDate, 1000);
  yield* repository.matchUnmatched(compositionRevision, now);
  return { claimFixture, compositionRevision, messages, now, registration, repository };
});

const observeClaims = (
  repository: OutboxRepositoryService,
  entered: Deferred.Deferred<OutboxClaim>,
): OutboxRepositoryService => ({
  ...repository,
  claimNext: (...args) =>
    repository
      .claimNext(...args)
      .pipe(Effect.tap((option) => (Option.isSome(option) ? Deferred.succeed(entered, option.value) : Effect.void))),
});

/** Whether this renewal is refused because its claim no longer owns the delivery. */
const refusesRenewal = (renewal: ReturnType<OutboxRepositoryService['renew']>) =>
  Effect.flip(renewal).pipe(Effect.map(Schema.is(OutboxClaimLostError)));

/** The SQL text of every statement `effect` runs. */
const statementsOf = <Value, Failure>(effect: Effect.Effect<Value, Failure>) =>
  Effect.gen(function* traceStatements() {
    const spans: Tracer.Span[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const exit = yield* Effect.exit(effect.pipe(Effect.provideService(Tracer.Tracer, tracer)));
    const statements = spans.flatMap((span) =>
      Option.toArray(Schema.decodeUnknownOption(Schema.String)(span.attributes.get('db.query.text'))),
    );
    return { exit, statements };
  });
/** Runs `effect` while another session holds the row locks of the Tenant's `held` earliest pending deliveries. */
const whileDueWorkIsHeld = <Value, Failure>(
  adminDatabase: CoreDatabaseExecutor,
  tenantId: string,
  held: number,
  effect: Effect.Effect<Value, Failure>,
) =>
  adminDatabase.transaction((transaction) =>
    transaction
      .execute(
        sql`select d.outbox_delivery_id from core.outbox_deliveries d join core.outbox_messages m using (outbox_message_id)
          where m.tenant_id = ${tenantId} and d.status = 'pending' order by d.available_at limit ${held} for update of d`,
        'objects',
      )
      .pipe(Effect.andThen(effect)),
  );
/** Whether these statements took the composition fence. */
const fenced = (statements: readonly string[]) =>
  statements.some(
    (statement) =>
      statement.includes('pg_advisory_xact_lock_shared') || statement.includes('application_composition_authority'),
  );

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

const prepareWorkerFact = Effect.fn(function* prepareWorkerFact(
  worker: AnyOutboxWorkerRegistration,
  requirementKey: string,
  messages = 1,
) {
  const { adminDatabase, database, tenantId } = yield* tenantFixture;
  const operation = yield* Schema.decodeUnknownEffect(OntosOperationContractSchema)({
    apiKey: 'provider.leaf.proof-api',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'read',
      authorization: { kind: 'authenticated_principal' },
      entrypointKey: 'provider.leaf.current-proof',
      moduleKey: 'provider.leaf',
      role: 'api',
    }),
    operationKey: 'current-proof',
    schemaVersion: '1',
  });
  const claimFixture = makeNativeOutboxWorkerFixture([worker], {
    additionalModules: [{ moduleId: 'provider.leaf', operationContracts: [operation] }],
    requirements: {
      'consumer.fixture': {
        coreCapabilities: [],
        intrinsic: [],
        operations: [
          {
            condition: 'consumer.fixture.current-worker-proof',
            entrypointKey: worker.descriptor.entrypoint.entrypointKey,
            evidence: ['provider.leaf.current-proof'],
            key: requirementKey,
            provider: {
              entrypointKey: operation.entrypoint.entrypointKey,
              moduleId: 'provider.leaf',
              schemaVersion: '1',
            },
          },
        ],
        schemaVersion: '1',
      },
    },
  });
  yield* activateConsumer(database, tenantId);
  yield* database.insert(tenantModuleStates).values({ moduleKey: 'provider.leaf', state: 'active', tenantId });
  yield* Effect.forEach(Array.from({ length: messages }), () => insertMessage(database, tenantId));
  const now = advanceDate(yield* DateTime.nowAsDate, 1000);
  yield* adminDatabase.insert(applicationCompositionAuthority).values({
    authorityKey: 'active',
    phase: 'active',
    revision: claimFixture.revision,
    subscriptionsJson: extractOutboxWorkerSubscriptions([worker]),
    validUntil: advanceDate(now, 3_600_000),
  });
  const repository = makeNativeOutboxRepository(database, yield* SecureRandom.SecureRandom);
  yield* repository.matchUnmatched(claimFixture.revision, now);
  return { claimFixture, now, repository };
});

it.layer(nativeServices, { excludeTestServices: true })('outbox runtime', (suite) => {
  suite.effect(
    'keeps transitive intrinsic delivery pending in one native claim query and admits the exact live worker revision',
    () =>
      Effect.gen(function* nativeIntrinsicClaimAndExecution() {
        const { adminDatabase, database, tenantId } = yield* tenantFixture;
        const requirementKey = 'consumer.fixture.require-current-proof';
        const observed: string[] = [];
        const retainedHandler = yield* Deferred.make<{
          readonly context: OutboxWorkerHandlerContext;
          readonly services: Context.Context<never>;
        }>();
        const worker = defineOutboxWorker(
          makeWorker('consumer.fixture.intrinsic-proof').descriptor,
          (_payload, context) =>
            Effect.gen(function* observeNativeProof() {
              yield* requireModuleOperation(requirementKey);
              const fact = yield* readWorkerModuleOperationRequirement(requirementKey, context);
              expect(Object.isFrozen(fact)).toBe(true);
              expect(fact).toEqual({
                compositionRevision: context.compositionRevision,
                consumerEntrypointKey: 'consumer.fixture.intrinsic-proof',
                kind: 'worker',
                providerAppId: 'provider-leaf',
                providerEntrypointKey: 'provider.leaf.current-proof',
                providerModuleId: 'provider.leaf',
                providerSchemaVersion: '1',
                requirementKey,
                tenantId,
                workerKey: context.workerKey,
              });
              expect(Object.hasOwn(fact, 'consumerSchemaVersion')).toBe(false);
              expect(
                (yield* Effect.flip(readWorkerModuleOperationRequirement(requirementKey, { ...context }))).code,
              ).toBe('module_operation_requirement_unavailable');
              yield* Deferred.succeed(retainedHandler, { context, services: yield* Effect.context() });
              observed.push(context.compositionRevision);
              expect(context.actorPrincipalId).toBeUndefined();
            }),
        );
        const operation = yield* Schema.decodeUnknownEffect(OntosOperationContractSchema, {
          onExcessProperty: 'error',
        })({
          apiKey: 'provider.leaf.proof-api',
          entrypoint: defineTenantModuleEntrypoint({
            access: 'read',
            authorization: { kind: 'authenticated_principal' },
            entrypointKey: 'provider.leaf.current-proof',
            moduleKey: 'provider.leaf',
            role: 'api',
          }),
          operationKey: 'current-proof',
          schemaVersion: '1',
        });
        const claimFixture = makeNativeOutboxWorkerFixture([worker], {
          additionalModules: [
            {
              moduleId: 'provider.middle',
              requirements: {
                coreCapabilities: [],
                intrinsic: [{ moduleId: 'provider.leaf', requiredOperations: [] }],
                operations: [],
                schemaVersion: '1',
              },
            },
            { moduleId: 'provider.leaf', operationContracts: [operation] },
          ],
          requirements: {
            'consumer.fixture': {
              coreCapabilities: [],
              intrinsic: [{ moduleId: 'provider.middle', requiredOperations: [] }],
              operations: [
                {
                  condition: 'consumer.fixture.report-proof',
                  entrypointKey: worker.descriptor.entrypoint.entrypointKey,
                  evidence: ['provider.leaf.current-proof'],
                  key: requirementKey,
                  provider: {
                    entrypointKey: operation.entrypoint.entrypointKey,
                    moduleId: 'provider.leaf',
                    schemaVersion: '1',
                  },
                },
              ],
              schemaVersion: '1',
            },
          },
        });
        const compositionRevision = claimFixture.revision;
        yield* activateConsumer(database, tenantId);
        yield* database.insert(tenantModuleStates).values({ moduleKey: 'provider.middle', state: 'active', tenantId });
        const { messageId } = yield* insertMessage(database, tenantId);
        const now = advanceDate(yield* DateTime.nowAsDate, 1000);
        yield* adminDatabase.insert(applicationCompositionAuthority).values({
          authorityKey: 'active',
          phase: 'active',
          revision: compositionRevision,
          subscriptionsJson: extractOutboxWorkerSubscriptions([worker]),
          validUntil: advanceDate(now, 3_600_000),
        });
        const repository = makeNativeOutboxRepository(database, yield* SecureRandom.SecureRandom);
        yield* repository.matchUnmatched(compositionRevision, now);
        for (const leafState of ['missing', 'suspended'] as const) {
          if (leafState === 'suspended') {
            yield* database
              .insert(tenantModuleStates)
              .values({ moduleKey: 'provider.leaf', state: leafState, tenantId });
          }
          const spans: Tracer.Span[] = [];
          const tracer = Tracer.make({
            span: (options) => {
              const span = new Tracer.NativeSpan(options);
              spans.push(span);
              return span;
            },
          });
          const claim = yield* claimFixture
            .bind([worker], repository.claimNext([worker], `blocked-${leafState}`, now, compositionRevision))
            .pipe(Effect.provideService(Tracer.Tracer, tracer));
          expect(Option.isNone(claim)).toBe(true);
          const stateQueries = spans.flatMap((span) => {
            const statement = Schema.decodeUnknownOption(Schema.String)(span.attributes.get('db.query.text'));
            return Option.toArray(statement.pipe(Option.filter((text) => text.includes('tenant_module_states'))));
          });
          // A delivery held back by an inactive intrinsic provider is not work: the unlocked probe, which checks
          // every intrinsic provider like the claim, answers no, so the poll never takes the fence.
          expect(stateQueries).toHaveLength(1);
          expect(stateQueries[0]).toContain('outbox_deliveries');
          expect(stateQueries[0]).not.toContain('skip locked');
          expect(
            spans.some((span) =>
              Option.exists(Schema.decodeUnknownOption(Schema.String)(span.attributes.get('db.query.text')), (text) =>
                text.includes('pg_advisory_xact_lock_shared'),
              ),
            ),
          ).toBe(false);
          const [delivery] = yield* database
            .select()
            .from(outboxDeliveries)
            .where(eq(outboxDeliveries.outboxMessageId, messageId));
          expect(delivery?.status).toBe('pending');
          expect(delivery?.attemptsCount).toBe(0);
          expect(
            yield* database
              .select()
              .from(outboxAttempts)
              .where(
                eq(outboxAttempts.outboxDeliveryId, Option.getOrThrow(Option.fromNullishOr(delivery)).outboxDeliveryId),
              ),
          ).toEqual([]);
        }
        yield* database
          .update(tenantModuleStates)
          .set({ state: 'active' })
          .where(and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, 'provider.leaf')));
        const callerRevision = makeNativeOutboxWorkerFixture([worker], {
          buildSuffix: 'different-caller-build',
        }).revision;
        const wrongRevision = yield* Effect.exit(
          claimFixture.bind([worker], repository.claimNext([worker], 'wrong-revision', now, callerRevision)),
        );
        expect(Exit.isFailure(wrongRevision)).toBe(true);
        const result = yield* claimFixture.bind(
          [worker],
          Effect.gen(function* nativeHandlerLeaseLifetime() {
            const completed = yield* makeOutboxRuntime(repository).runCycle({
              claimOwner: 'genuine-intrinsic-worker',
              compositionRevision,
              maxDeliveries: 1,
              now,
              registrations: [worker],
              subscriptions: extractOutboxWorkerSubscriptions([worker]),
            });
            expect(completed.succeeded).toBe(1);
            const retained = yield* Deferred.await(retainedHandler);
            const closed = yield* Effect.flip(
              readWorkerModuleOperationRequirement(requirementKey, retained.context).pipe(
                Effect.provide(retained.services),
              ),
            );
            expect(closed.code).toBe('module_operation_requirement_unavailable');
            return completed;
          }),
        );
        expect(result.claimed).toBe(1);
        expect(result.succeeded).toBe(1);
        expect(observed).toEqual([compositionRevision]);
        const [done] = yield* database
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.outboxMessageId, messageId));
        expect(done?.status).toBe('done');
        expect(done?.attemptsCount).toBe(1);
      }),
  );
  suite.effect('separates worker facts for concurrent actual native handler contexts', () =>
    Effect.gen(function* concurrentNativeWorkerFacts() {
      const requirementKey = 'consumer.fixture.require-current-worker';
      const contexts: OutboxWorkerHandlerContext[] = [];
      const bothEntered = yield* Deferred.make<null>();
      const completedContexts = new Set<string>();
      const worker = defineOutboxWorker(
        { ...makeWorker('consumer.fixture.concurrent-facts').descriptor, leaseDurationMs: 30_000 },
        (_payload, context) =>
          Effect.gen(function* concurrentWorkerFactHandler() {
            contexts.push(context);
            if (contexts.length === 2) {
              yield* Deferred.succeed(bothEntered, null);
            }
            yield* Deferred.await(bothEntered);
            const peer = Option.getOrThrow(Option.fromNullishOr(contexts[0] === context ? contexts[1] : contexts[0]));
            const fact = yield* readWorkerModuleOperationRequirement(requirementKey, context);
            expect(fact.kind).toBe('worker');
            expect(fact.workerKey).toBe(context.workerKey);
            expect(fact.tenantId).toBe(context.tenantId);
            expect(Object.isFrozen(fact)).toBe(true);
            expect(Object.hasOwn(fact, 'consumerSchemaVersion')).toBe(false);
            expect((yield* Effect.flip(readWorkerModuleOperationRequirement(requirementKey, peer))).code).toBe(
              'module_operation_requirement_unavailable',
            );
            completedContexts.add(context.deliveryId);
          }),
      );
      const { claimFixture, now, repository } = yield* prepareWorkerFact(worker, requirementKey, 2);
      const results = yield* claimFixture.bind(
        [worker],
        Effect.all(
          ['native-concurrent-first', 'native-concurrent-second'].map((claimOwner) =>
            makeOutboxRuntime(repository).runCycle({
              claimOwner,
              compositionRevision: claimFixture.revision,
              maxDeliveries: 1,
              now,
              registrations: [worker],
              subscriptions: extractOutboxWorkerSubscriptions([worker]),
            }),
          ),
          { concurrency: 2 },
        ),
      );
      expect(results.map((result) => result.succeeded)).toEqual([1, 1]);
      expect(completedContexts.size).toBe(2);
      expect(new Set(contexts.map((context) => context.claimId)).size).toBe(2);
    }),
  );
  suite.effect('closes worker facts when the native process binding exits during a genuine handler lease', () =>
    Effect.gen(function* nativeProcessBindingClosesWorkerFact() {
      const requirementKey = 'consumer.fixture.require-process-proof';
      const entered = yield* Deferred.make<null>();
      const release = yield* Deferred.make<null>();
      const rejected: string[] = [];
      const worker = defineOutboxWorker(
        { ...makeWorker('consumer.fixture.process-facts').descriptor, leaseDurationMs: 30_000 },
        (_payload, context) =>
          Effect.gen(function* suspendedNativeWorkerFactHandler() {
            expect((yield* readWorkerModuleOperationRequirement(requirementKey, context)).kind).toBe('worker');
            yield* Deferred.succeed(entered, null);
            yield* Deferred.await(release);
            rejected.push((yield* Effect.flip(readWorkerModuleOperationRequirement(requirementKey, context))).code);
          }),
      );
      const { claimFixture, now, repository } = yield* prepareWorkerFact(worker, requirementKey);
      const running = yield* claimFixture.bind(
        [worker],
        Effect.gen(function* startActualNativeHandler() {
          const fiber = yield* makeOutboxRuntime(repository)
            .runCycle({
              claimOwner: 'native-closed-process',
              compositionRevision: claimFixture.revision,
              maxDeliveries: 1,
              now,
              registrations: [worker],
              subscriptions: extractOutboxWorkerSubscriptions([worker]),
            })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(entered);
          return fiber;
        }),
      );
      yield* Deferred.succeed(release, null);
      expect((yield* Fiber.join(running)).succeeded).toBe(1);
      expect(rejected).toEqual(['module_operation_requirement_unavailable']);
    }),
  );
  suite.effect('does not accept a copied native claim as operation authority', () =>
    Effect.gen(function* copiedClaimCannotBorrowExecution() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const failures: string[] = [];
      const recordFailure = (error: { readonly code: string }) =>
        Effect.sync(() => {
          failures.push(error.code);
        });
      const worker = defineOutboxWorker(makeWorker('consumer.fixture.copy-proof').descriptor, () =>
        requireModuleOperation('consumer.fixture.unavailable-copy-proof').pipe(
          Effect.tapError(recordFailure),
          Effect.asVoid,
        ),
      );
      const claimFixture = yield* publishAuthority(adminDatabase, [worker]);
      yield* activateConsumer(database, tenantId);
      yield* insertMessage(database, tenantId);
      const repository = makeNativeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const now = advanceDate(yield* DateTime.nowAsDate, 1000);
      yield* repository.matchUnmatched(claimFixture.revision, now);
      const copiedClaims: OutboxRepositoryService = {
        ...repository,
        claimNext: (...claimArguments) =>
          repository.claimNext(...claimArguments).pipe(Effect.map(Option.map((claim) => ({ ...claim })))),
      };
      const result = yield* claimFixture.bind(
        [worker],
        makeOutboxRuntime(copiedClaims).runCycle({
          claimOwner: 'copied-native-claim',
          compositionRevision: claimFixture.revision,
          maxDeliveries: 1,
          now,
          registrations: [worker],
          subscriptions: extractOutboxWorkerSubscriptions([worker]),
        }),
      );
      expect(result.failed).toBe(1);
      expect(result.succeeded).toBe(0);
      expect(failures).toEqual(['module_operation_requirement_unavailable']);
    }),
  );
  suite.effect('hands off the exact admitted message when another matcher owns its uncommitted delivery', () =>
    Effect.gen(function* handsOffConcurrentMatch() {
      const { adminDatabase, configuration, database, tenantId } = yield* tenantFixture;
      const url = Redacted.make(configuration.runtime.connectionString);
      const reactivity = yield* Reactivity.make;
      const session = PgClient.make({ maxConnections: 1, url }).pipe(
        Effect.provideService(Reactivity.Reactivity, reactivity),
      );
      const matcherClient = yield* session;
      const observerClient = yield* session;
      const topic = 'producer.fixture.message-created';
      const jobId = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
      const { messageId } = yield* insertMessage(database, tenantId, topic, false, jobId);
      const workerKey = 'consumer.fixture.handoff';
      const { revision } = yield* publishAuthority(adminDatabase, [makeWorker(workerKey, { topic })]);
      const delivery = (client: PgClient.PgClient) =>
        client`select worker_key from core.outbox_deliveries where outbox_message_id=${messageId} and worker_key=${workerKey}`;
      const handoff = awaitTestCoreOutboxMessageLock({ jobId, tenantId, topic }).pipe(
        Effect.provideService(PgClient.PgClient, observerClient),
      );
      const staged = yield* Deferred.make<null>();
      const commit = yield* Deferred.make<null>();
      const matcher = yield* matcherClient
        .withTransaction(
          Effect.gen(function* stageMatch() {
            yield* matchTestCoreOutbox(revision).pipe(Effect.provideService(PgClient.PgClient, matcherClient));
            expect(yield* delivery(matcherClient)).toEqual([{ worker_key: workerKey }]);
            yield* Deferred.succeed(staged, null);
            yield* Deferred.await(commit);
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.raceFirst(Deferred.await(staged), Fiber.join(matcher).pipe(Effect.asVoid));
      yield* matchTestCoreOutbox(revision).pipe(Effect.provideService(PgClient.PgClient, observerClient));
      expect(yield* delivery(observerClient)).toEqual([]);
      // PostgreSQL itself proves that the handoff waits, without a timing-based fiber observation.
      const blocked = yield* observerClient
        .withTransaction(
          Effect.gen(function* observeLockConflict() {
            yield* observerClient`set local lock_timeout = '250ms'`;
            yield* handoff;
          }),
        )
        .pipe(Effect.flip);
      expect(isSqlError(blocked) && Schema.is(LockTimeoutError)(blocked.reason)).toBe(true);
      yield* Deferred.succeed(commit, null);
      yield* handoff;
      expect(yield* delivery(observerClient)).toEqual([{ worker_key: workerKey }]);
      yield* Fiber.join(matcher);
    }),
  );
  suite.effect('matches zero, one, or multiple exact workers once without historical backfill', () =>
    Effect.gen(function* matchesZeroOneOrMultiple() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* insertMessage(database, tenantId);
      yield* insertMessage(database, tenantId, 'producer.fixture.unmatched');
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const workers = [makeWorker('consumer.fixture.alpha'), makeWorker('consumer.fixture.beta')];
      const claimFixture = yield* publishAuthority(adminDatabase, workers);
      const compositionRevision = claimFixture.revision;
      const firstMatch = yield* repository.matchUnmatched(compositionRevision, dateAt('2026-08-03T10:00:00Z'));
      expect(
        firstMatch.deliveriesCreated,
        `Initial matcher batch processed ${firstMatch.messagesMatched} unmatched messages`,
      ).toBe(2);
      expect(firstMatch.messagesMatched >= 2).toBe(true);
      const repeatMatch = yield* repository.matchUnmatched(compositionRevision, dateAt('2026-08-03T10:01:00Z'));
      expect(repeatMatch.deliveriesCreated).toBe(0);
      const promoted = yield* publishAuthority(adminDatabase, [...workers, makeWorker('consumer.fixture.late')], {
        buildSuffix: 'promoted',
      });
      const promotedCompositionRevision = promoted.revision;
      const lateWorkerMatch = yield* repository.matchUnmatched(
        promotedCompositionRevision,
        dateAt('2026-08-03T10:02:00Z'),
      );
      expect(lateWorkerMatch.deliveriesCreated).toBe(0);
      const deliveries = yield* database
        .select()
        .from(outboxDeliveries)
        .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(deliveries).toHaveLength(2);
      expect(deliveries.map((row) => row.outbox_deliveries.workerKey).toSorted()).toEqual([
        'consumer.fixture.alpha',
        'consumer.fixture.beta',
      ]);
      const messages = yield* database
        .select({ matchedAt: outboxMessages.matchedAt })
        .from(outboxMessages)
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(messages.every(({ matchedAt }) => matchedAt !== null)).toBe(true);
    }),
  );
  suite.effect('matches a full hundred-message batch with one delivery insert and one message update', () =>
    Effect.gen(function* batchMatchStatements() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* Effect.forEach(Array.from({ length: 100 }), () => insertMessage(database, tenantId), {
        concurrency: 1,
        discard: true,
      });
      const claimFixture = yield* publishAuthority(adminDatabase, [makeWorker('consumer.fixture.batch')]);
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const match = yield* statementsOf(
        repository.matchUnmatched(claimFixture.revision, dateAt('2026-08-03T10:00:00Z')),
      );
      expect(match.exit).toStrictEqual(Exit.succeed({ deliveriesCreated: 100, messagesMatched: 100 }));
      const writes = match.statements.filter((statement) => /^\s*(?:insert|update)\b/iu.test(statement));
      expect(writes, 'The hundred-message batch writes in two statements instead of two per message').toHaveLength(2);
      expect(
        writes.filter((statement) => /\binsert\s+into\b[\s\S]*\boutbox_deliveries\b/iu.test(statement)),
      ).toHaveLength(1);
      expect(writes.filter((statement) => /\bupdate\b[\s\S]*\boutbox_messages\b/iu.test(statement))).toHaveLength(1);
    }),
  );
  suite.effect('marks every message matched with one update and no insert when no subscription matches', () =>
    Effect.gen(function* emptySubscriptionBatch() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* Effect.forEach(Array.from({ length: 25 }), () => insertMessage(database, tenantId), {
        concurrency: 1,
        discard: true,
      });
      const claimFixture = yield* publishAuthority(adminDatabase, []);
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const match = yield* statementsOf(
        repository.matchUnmatched(claimFixture.revision, dateAt('2026-08-03T10:00:00Z')),
      );
      expect(match.exit).toStrictEqual(Exit.succeed({ deliveriesCreated: 0, messagesMatched: 25 }));
      const writes = match.statements.filter((statement) => /^\s*(?:insert|update)\b/iu.test(statement));
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatch(/^\s*update\b[\s\S]*\boutbox_messages\b/iu);
      const messages = yield* database
        .select({ matchedAt: outboxMessages.matchedAt })
        .from(outboxMessages)
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(messages).toHaveLength(25);
      expect(messages.every(({ matchedAt }) => matchedAt !== null)).toBe(true);
      const deliveries = yield* database
        .select({ deliveryId: outboxDeliveries.outboxDeliveryId })
        .from(outboxDeliveries)
        .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(deliveries).toEqual([]);
    }),
  );
  suite.effect('batches more than one thousand fan-out deliveries without duplicating or losing rows', () =>
    Effect.gen(function* batchesWideFanout() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* Effect.forEach(Array.from({ length: 100 }), () => insertMessage(database, tenantId), {
        concurrency: 1,
        discard: true,
      });
      const workers = Array.from({ length: 12 }, (_, index) =>
        makeWorker(`consumer.fixture.fanout-${String(index).padStart(2, '0')}`),
      );
      const claimFixture = yield* publishAuthority(adminDatabase, workers);
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const before = yield* database
        .select({ messageId: outboxMessages.outboxMessageId })
        .from(outboxMessages)
        .where(eq(outboxMessages.tenantId, tenantId))
        .orderBy(asc(outboxMessages.outboxMessageId));
      const match = yield* statementsOf(
        repository.matchUnmatched(claimFixture.revision, dateAt('2026-08-03T10:00:00Z')),
      );
      expect(match.exit).toStrictEqual(Exit.succeed({ deliveriesCreated: 1200, messagesMatched: 100 }));
      const writes = match.statements.filter((statement) => /^\s*(?:insert|update)\b/iu.test(statement));
      expect(writes).toHaveLength(3);
      expect(
        writes.filter((statement) => /\binsert\s+into\b[\s\S]*\boutbox_deliveries\b/iu.test(statement)),
      ).toHaveLength(2);
      expect(writes.filter((statement) => /\bupdate\b[\s\S]*\boutbox_messages\b/iu.test(statement))).toHaveLength(1);
      const after = yield* database
        .select({ matchedAt: outboxMessages.matchedAt, messageId: outboxMessages.outboxMessageId })
        .from(outboxMessages)
        .where(eq(outboxMessages.tenantId, tenantId))
        .orderBy(asc(outboxMessages.outboxMessageId));
      expect(after.map(({ messageId }) => messageId)).toEqual(before.map(({ messageId }) => messageId));
      expect(after.every(({ matchedAt }) => matchedAt !== null)).toBe(true);
      const deliveries = yield* database
        .select({ messageId: outboxDeliveries.outboxMessageId, workerKey: outboxDeliveries.workerKey })
        .from(outboxDeliveries)
        .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(deliveries).toHaveLength(1200);
      const workersByMessage = new Map<string, string[]>();
      for (const delivery of deliveries) {
        const existing = workersByMessage.get(delivery.messageId);
        if (existing === undefined) {
          workersByMessage.set(delivery.messageId, [delivery.workerKey]);
        } else {
          existing.push(delivery.workerKey);
        }
      }
      const expectedWorkers = workers.map(({ descriptor }) => descriptor.workerKey).toSorted();
      expect([...workersByMessage.keys()].toSorted()).toEqual(before.map(({ messageId }) => messageId).toSorted());
      for (const workersForMessage of workersByMessage.values()) {
        expect(workersForMessage.toSorted()).toEqual(expectedWorkers);
      }
    }),
  );
  suite.effect('counts only newly inserted deliveries when a batched message already has a matching delivery', () =>
    Effect.gen(function* duplicateDeliveryBatch() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const messages = yield* Effect.forEach(Array.from({ length: 3 }), () => insertMessage(database, tenantId), {
        concurrency: 1,
      });
      const firstMessage = Option.getOrThrow(Option.fromNullishOr(messages[0]));
      const workers = [makeWorker('consumer.fixture.duplicate-alpha'), makeWorker('consumer.fixture.duplicate-beta')];
      const claimFixture = yield* publishAuthority(adminDatabase, workers);
      const existingWorker = Option.getOrThrow(Option.fromNullishOr(workers[0]));
      yield* database.insert(outboxDeliveries).values({
        consumerModuleKey: existingWorker.descriptor.consumerModuleKey,
        outboxMessageId: firstMessage.messageId,
        workerKey: existingWorker.descriptor.workerKey,
      });
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const match = yield* statementsOf(
        repository.matchUnmatched(claimFixture.revision, dateAt('2026-08-03T10:00:00Z')),
      );
      expect(match.exit).toStrictEqual(Exit.succeed({ deliveriesCreated: 5, messagesMatched: 3 }));
      const writes = match.statements.filter((statement) => /^\s*(?:insert|update)\b/iu.test(statement));
      expect(writes).toHaveLength(2);
      const deliveries = yield* database
        .select({ messageId: outboxDeliveries.outboxMessageId, workerKey: outboxDeliveries.workerKey })
        .from(outboxDeliveries)
        .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(deliveries).toHaveLength(6);
      expect(deliveries.filter(({ messageId }) => messageId === firstMessage.messageId)).toHaveLength(2);
      const messagesAfter = yield* database
        .select({ matchedAt: outboxMessages.matchedAt })
        .from(outboxMessages)
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(messagesAfter.every(({ matchedAt }) => matchedAt !== null)).toBe(true);
    }),
  );
  suite.effect('lets concurrent matchers partition a batch without losing or duplicating deliveries', () =>
    Effect.gen(function* concurrentMatchersPartition() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* Effect.forEach(Array.from({ length: 10 }), () => insertMessage(database, tenantId), {
        concurrency: 1,
        discard: true,
      });
      const workers = [makeWorker('consumer.fixture.concurrent-alpha'), makeWorker('consumer.fixture.concurrent-beta')];
      const claimFixture = yield* publishAuthority(adminDatabase, workers);
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const matches = yield* Effect.all(
        [
          repository.matchUnmatched(claimFixture.revision, dateAt('2026-08-03T10:00:00Z')),
          repository.matchUnmatched(claimFixture.revision, dateAt('2026-08-03T10:00:00Z')),
        ],
        { concurrency: 2 },
      );
      expect(matches.reduce((total, { deliveriesCreated }) => total + deliveriesCreated, 0)).toBe(20);
      expect(matches.reduce((total, { messagesMatched }) => total + messagesMatched, 0)).toBe(10);
      const deliveries = yield* database
        .select({ deliveryId: outboxDeliveries.outboxDeliveryId })
        .from(outboxDeliveries)
        .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(deliveries).toHaveLength(20);
      const messages = yield* database
        .select({ matchedAt: outboxMessages.matchedAt })
        .from(outboxMessages)
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(messages).toHaveLength(10);
      expect(messages.every(({ matchedAt }) => matchedAt !== null)).toBe(true);
    }),
  );
  suite.effect(
    'rolls back earlier insert batches after a later delivery lock timeout and succeeds on retry',
    () =>
      Effect.gen(function* rollbackAndRetryWideFanout() {
        const { adminDatabase, configuration, database, tenantId } = yield* tenantFixture;
        yield* Effect.forEach(Array.from({ length: 100 }), () => insertMessage(database, tenantId), {
          concurrency: 1,
          discard: true,
        });
        const workers = Array.from({ length: 12 }, (_, index) =>
          makeWorker(`consumer.fixture.retry-${String(index).padStart(2, '0')}`),
        );
        const claimFixture = yield* publishAuthority(adminDatabase, workers);
        const orderedMessages = yield* database
          .select({ messageId: outboxMessages.outboxMessageId })
          .from(outboxMessages)
          .where(eq(outboxMessages.tenantId, tenantId))
          .orderBy(asc(outboxMessages.createdAt), asc(outboxMessages.outboxMessageId));
        expect(orderedMessages).toHaveLength(100);
        const blockedMessage = Option.getOrThrow(Option.fromNullishOr(orderedMessages[83]));
        const blockedWorker = Option.getOrThrow(Option.fromNullishOr(workers[4]));
        // A committed delivery that another session has deleted and not committed. An insert of the same message and
        // worker waits for that session, as the unique key requires. Deleting a delivery locks no message, unlike
        // inserting one: its foreign key check holds KEY SHARE on the message, and the matcher's SKIP LOCKED would
        // then leave that message out instead of meeting the conflict.
        const [conflicting] = yield* database
          .insert(outboxDeliveries)
          .values({
            consumerModuleKey: blockedWorker.descriptor.consumerModuleKey,
            outboxMessageId: blockedMessage.messageId,
            workerKey: blockedWorker.descriptor.workerKey,
          })
          .returning({ deliveryId: outboxDeliveries.outboxDeliveryId });
        const { deliveryId: conflictingId } = Option.getOrThrow(Option.fromUndefinedOr(conflicting));
        const staged = yield* Deferred.make<null>();
        const release = yield* Deferred.make<null>();
        const blocker = yield* database
          .transaction((transaction) =>
            Effect.gen(function* holdSecondBatchConflict() {
              const removed = yield* transaction
                .delete(outboxDeliveries)
                .where(eq(outboxDeliveries.outboxDeliveryId, conflictingId))
                .returning({ deliveryId: outboxDeliveries.outboxDeliveryId });
              yield* Deferred.succeed(staged, null);
              yield* Deferred.await(release);
              return removed;
            }),
          )
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(staged);

        const reactivity = yield* Reactivity.make;
        const matcherClient = yield* PgClient.make({
          maxConnections: 1,
          url: Redacted.make(configuration.runtime.connectionString),
        }).pipe(Effect.provideService(Reactivity.Reactivity, reactivity));
        yield* matcherClient`set statement_timeout = '2s'`;
        yield* matcherClient`set lock_timeout = '250ms'`;
        const matcherExecutor = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, matcherClient));
        // The matcher's session can reserve every message, the one with the conflicting delivery included.
        const reservable = yield* matcherExecutor.transaction((transaction) =>
          transaction
            .select({ messageId: outboxMessages.outboxMessageId })
            .from(outboxMessages)
            .where(eq(outboxMessages.tenantId, tenantId))
            .for('update', { skipLocked: true }),
        );
        expect(reservable).toHaveLength(100);
        const repository = makeOutboxRepository(matcherExecutor, yield* SecureRandom.SecureRandom);
        const failed = yield* statementsOf(
          repository.matchUnmatched(claimFixture.revision, dateAt('2026-08-03T10:00:00Z')),
        );
        expect(Exit.isFailure(failed.exit)).toBe(true);
        // 55P03 is the lock timeout; the statement timeout set beside it would answer 57014.
        expect(Option.map(Exit.getCause(failed.exit), (cause) => findPostgresFailure(cause))).toEqual(
          Option.some(Option.some({ code: '55P03' })),
        );
        expect(
          failed.statements.filter((statement) => /\binsert\s+into\b[\s\S]*\boutbox_deliveries\b/iu.test(statement)),
        ).toHaveLength(2);
        expect(
          failed.statements.filter((statement) => /\bupdate\b[\s\S]*\boutbox_messages\b/iu.test(statement)),
        ).toHaveLength(0);
        yield* Deferred.succeed(release, null);
        // The blocker commits its removal, so any delivery found below would be one the failed match left behind.
        expect(yield* Fiber.join(blocker)).toStrictEqual(Exit.succeed([{ deliveryId: conflictingId }]));
        yield* matcherClient`set statement_timeout = 0`;
        yield* matcherClient`set lock_timeout = 0`;

        const messagesAfterFailure = yield* database
          .select({ matchedAt: outboxMessages.matchedAt })
          .from(outboxMessages)
          .where(eq(outboxMessages.tenantId, tenantId));
        expect(messagesAfterFailure).toHaveLength(100);
        expect(messagesAfterFailure.every(({ matchedAt }) => matchedAt === null)).toBe(true);
        const deliveriesAfterFailure = yield* database
          .select({ deliveryId: outboxDeliveries.outboxDeliveryId })
          .from(outboxDeliveries)
          .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
          .where(eq(outboxMessages.tenantId, tenantId));
        expect(deliveriesAfterFailure).toEqual([]);

        const retry = yield* repository.matchUnmatched(claimFixture.revision, dateAt('2026-08-03T10:01:00Z'));
        expect(retry).toStrictEqual({ deliveriesCreated: 1200, messagesMatched: 100 });
        const deliveriesAfterRetry = yield* database
          .select({ deliveryId: outboxDeliveries.outboxDeliveryId })
          .from(outboxDeliveries)
          .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
          .where(eq(outboxMessages.tenantId, tenantId));
        expect(deliveriesAfterRetry).toHaveLength(1200);
      }),
    { timeout: 60_000 },
  );
  suite.effect('matches complete authority subscriptions while owner-local consumer processes are offline', () =>
    Effect.gen(function* matchesTheCompleteSubscriptionCatalog() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* activateConsumer(database, tenantId);
      yield* database.insert(tenantModuleStates).values({
        moduleKey: 'reporting.fixture',
        state: 'active',
        tenantId,
      });
      const { messageId } = yield* insertMessage(database, tenantId);
      const consumerWorker = makeWorker('consumer.fixture.local');
      const reportingWorker = makeWorker('reporting.fixture.local', {
        consumerModuleKey: 'reporting.fixture',
      });
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const claimFixture = yield* publishAuthority(adminDatabase, [consumerWorker, reportingWorker]);
      const compositionRevision = claimFixture.revision;
      const boundRepository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom, claimFixture);
      const matched = yield* repository.matchUnmatched(compositionRevision, dateAt('2026-08-03T10:00:00Z'));
      expect(
        matched.deliveriesCreated,
        `Catalog matcher batch processed ${matched.messagesMatched} unmatched messages`,
      ).toBe(2);
      const pendingDeliveries = yield* database
        .select({ availableAt: outboxDeliveries.availableAt })
        .from(outboxDeliveries)
        .where(and(eq(outboxDeliveries.outboxMessageId, messageId), eq(outboxDeliveries.status, 'pending')))
        .orderBy(asc(outboxDeliveries.availableAt));
      const { availableAt } = Option.getOrThrow(Option.fromNullishOr(pendingDeliveries.at(-1)));
      // PostgreSQL retains sub-millisecond precision beyond the decoded JavaScript Date.
      const claimAt = advanceDate(availableAt, 1);
      const consumerClaim = Option.getOrNull(
        yield* boundRepository.claimNext([consumerWorker], 'consumer-process', claimAt, compositionRevision),
      );
      const reportingClaim = Option.getOrNull(
        yield* boundRepository.claimNext([reportingWorker], 'reporting-process', claimAt, compositionRevision),
      );
      expect(consumerClaim?.workerKey).toBe('consumer.fixture.local');
      expect(reportingClaim?.workerKey).toBe('reporting.fixture.local');
    }),
  );
  suite.effect('an idle poll does not take the composition fence; waiting work still requires it', () =>
    Effect.gen(function* idlePollSkipsFence() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* activateConsumer(database, tenantId);
      const registration = makeWorker('consumer.fixture.idle-probe');
      const claimFixture = yield* publishAuthority(adminDatabase, [registration]);
      const unapproved = 'f'.repeat(64);
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom, claimFixture);
      const now = advanceDate(yield* DateTime.nowAsDate, 1000);
      // Nothing waits: one unfenced statement each. Matching never reaches the fence, so even an unapproved revision is
      // answered with "nothing to do"; the claim still admits its revision in process before any SQL.
      const idleMatch = yield* statementsOf(repository.matchUnmatched(unapproved, now));
      expect(idleMatch.exit).toStrictEqual(Exit.succeed({ deliveriesCreated: 0, messagesMatched: 0 }));
      expect(idleMatch.statements).toHaveLength(1);
      const idleClaim = yield* statementsOf(
        repository.claimNext([registration], 'idle-worker', now, claimFixture.revision),
      );
      expect(idleClaim.exit).toStrictEqual(Exit.succeed(Option.none()));
      expect(idleClaim.statements).toHaveLength(1);
      expect(fenced(idleClaim.statements)).toBe(false);
      const unadmitted = yield* statementsOf(repository.claimNext([registration], 'stale-worker', now, unapproved));
      expect(Exit.isFailure(unadmitted.exit)).toBe(true);
      expect(unadmitted.statements).toEqual([]);

      yield* insertMessage(database, tenantId);
      expect(
        Schema.is(ApplicationCompositionAuthorityError)(yield* Effect.flip(repository.matchUnmatched(unapproved, now))),
      ).toBe(true);
      const match = yield* statementsOf(repository.matchUnmatched(claimFixture.revision, now));
      expect(match.exit).toStrictEqual(Exit.succeed({ deliveriesCreated: 1, messagesMatched: 1 }));
      expect(fenced(match.statements)).toBe(true);
      // A delivery that is not yet due is not work either.
      const early = yield* statementsOf(
        repository.claimNext([registration], 'early-worker', advanceDate(now, -60_000), claimFixture.revision),
      );
      expect(early.exit).toStrictEqual(Exit.succeed(Option.none()));
      expect(fenced(early.statements)).toBe(false);
      const claim = yield* statementsOf(
        repository.claimNext([registration], 'current-worker', now, claimFixture.revision),
      );
      expect(Exit.isSuccess(claim.exit) && Option.isSome(claim.exit.value)).toBe(true);
      expect(fenced(claim.statements)).toBe(true);
    }),
  );
  suite.effect('keeps messages unmatched while authority is missing, expired, or superseded and resumes safely', () =>
    Effect.gen(function* preservesMessagesWithoutCurrentAuthority() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { messageId } = yield* insertMessage(database, tenantId);
      const workers = [makeWorker('consumer.fixture.authority'), makeWorker('consumer.fixture.offline')];
      const compositionRevision = makeNativeOutboxWorkerFixture(workers).revision;
      const promotedCompositionRevision = makeNativeOutboxWorkerFixture(workers, { buildSuffix: 'promoted' }).revision;
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      yield* adminDatabase
        .delete(applicationCompositionAuthority)
        .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
      const expiredAt = advanceDate(yield* DateTime.nowAsDate, -60_000);
      for (const unavailable of ['missing', 'expired', 'superseded'] as const) {
        if (unavailable === 'expired') {
          yield* publishAuthority(adminDatabase, workers, { validUntil: expiredAt });
        } else if (unavailable === 'superseded') {
          yield* publishAuthority(adminDatabase, workers, { buildSuffix: 'promoted' });
        }
        // The caller's old operation clock must not make an expired authority valid.
        const failure = yield* Effect.flip(
          repository.matchUnmatched(compositionRevision, dateAt('2000-01-01T00:00:00Z')),
        );
        expect(Schema.is(ApplicationCompositionAuthorityError)(failure)).toBe(true);
        const [message] = yield* database
          .select({ matchedAt: outboxMessages.matchedAt })
          .from(outboxMessages)
          .where(eq(outboxMessages.outboxMessageId, messageId));
        expect(message?.matchedAt).toBeNull();
        const deliveries = yield* database
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.outboxMessageId, messageId));
        expect(deliveries).toEqual([]);
      }
      const matched = yield* repository.matchUnmatched(promotedCompositionRevision, yield* DateTime.nowAsDate);
      expect(matched.deliveriesCreated).toBe(2);
      const deliveries = yield* database
        .select({ workerKey: outboxDeliveries.workerKey })
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxMessageId, messageId));
      expect(deliveries.map(({ workerKey }) => workerKey).toSorted()).toEqual([
        'consumer.fixture.authority',
        'consumer.fixture.offline',
      ]);
      expect(
        (yield* repository.matchUnmatched(promotedCompositionRevision, yield* DateTime.nowAsDate)).deliveriesCreated,
      ).toBe(0);
    }),
  );
  suite.effect('matches a complete empty authority once without backfilling a later installed consumer', () =>
    Effect.gen(function* preservesEmptyAuthorityMatching() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { messageId } = yield* insertMessage(database, tenantId);
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const emptyFixture = yield* publishAuthority(adminDatabase, []);
      const compositionRevision = emptyFixture.revision;
      const matched = yield* repository.matchUnmatched(compositionRevision, yield* DateTime.nowAsDate);
      expect(matched.messagesMatched).toBe(1);
      expect(matched.deliveriesCreated).toBe(0);
      const [message] = yield* database
        .select({ matchedAt: outboxMessages.matchedAt })
        .from(outboxMessages)
        .where(eq(outboxMessages.outboxMessageId, messageId));
      expect(Option.isSome(Option.fromNullishOr(message?.matchedAt))).toBe(true);
      const promoted = yield* publishAuthority(adminDatabase, [makeWorker('consumer.fixture.late')], {
        buildSuffix: 'promoted',
      });
      const promotedCompositionRevision = promoted.revision;
      const promotedMatch = yield* repository.matchUnmatched(promotedCompositionRevision, yield* DateTime.nowAsDate);
      expect(promotedMatch.messagesMatched).toBe(0);
      const deliveries = yield* database
        .select()
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxMessageId, messageId));
      expect(deliveries).toEqual([]);
    }),
  );
  suite.effect('materializes every old subscription during draining before owner-local delivery execution', () =>
    Effect.gen(function* preservesDrainingBacklog() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* activateConsumer(database, tenantId);
      const { messageId } = yield* insertMessage(database, tenantId);
      const workers = [
        makeWorker('consumer.fixture.draining'),
        makeWorker('reporting.fixture.draining', { consumerModuleKey: 'reporting.fixture' }),
      ];
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const claimFixture = yield* publishAuthority(adminDatabase, workers, { phase: 'draining' });
      const compositionRevision = claimFixture.revision;
      const matched = yield* repository.matchUnmatched(compositionRevision, yield* DateTime.nowAsDate);
      expect(matched.deliveriesCreated).toBe(2);
      const deliveries = yield* database
        .select({
          availableAt: outboxDeliveries.availableAt,
          consumerModuleKey: outboxDeliveries.consumerModuleKey,
          status: outboxDeliveries.status,
        })
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxMessageId, messageId))
        .orderBy(asc(outboxDeliveries.availableAt));
      expect(deliveries.map(({ consumerModuleKey }) => consumerModuleKey).toSorted()).toEqual([
        'consumer.fixture',
        'reporting.fixture',
      ]);
      expect(deliveries.every(({ status }) => status === 'pending')).toBe(true);
      expect((yield* repository.matchUnmatched(compositionRevision, yield* DateTime.nowAsDate)).deliveriesCreated).toBe(
        0,
      );
      const { availableAt } = Option.getOrThrow(Option.fromNullishOr(deliveries.at(-1)));
      const claimAt = advanceDate(availableAt, 1);
      const boundRepository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom, claimFixture);
      expect(
        Option.isSome(
          yield* boundRepository.claimNext(
            [Option.getOrThrow(Option.fromNullishOr(workers[0]))],
            'draining-consumer',
            claimAt,
            compositionRevision,
          ),
        ),
      ).toBe(true);
    }),
  );
  suite.effect('prevents the application runtime from publishing or changing composition authority', () =>
    Effect.gen(function* enforcesAuthorityPublicationOwnership() {
      const { adminDatabase, database } = yield* tenantFixture;
      const initial = yield* publishAuthority(adminDatabase, []);
      const compositionRevision = initial.revision;
      const promotedCompositionRevision = makeNativeOutboxWorkerFixture([], { buildSuffix: 'promoted' }).revision;
      const attemptedPublication = yield* database
        .insert(applicationCompositionAuthority)
        .values({
          authorityKey: 'active',
          phase: 'active',
          revision: promotedCompositionRevision,
          subscriptionsJson: [],
          validUntil: advanceDate(yield* DateTime.nowAsDate, 3_600_000),
        })
        .onConflictDoUpdate({
          set: { revision: promotedCompositionRevision },
          target: applicationCompositionAuthority.authorityKey,
        })
        .pipe(Effect.exit);
      expect(Exit.isFailure(attemptedPublication)).toBe(true);
      const [authority] = yield* database
        .select({ revision: applicationCompositionAuthority.revision })
        .from(applicationCompositionAuthority)
        .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
      expect(authority?.revision).toBe(compositionRevision);
    }),
  );
  suite.effect('serializes matching behind promotion and rejects the superseded matcher before message mutation', () =>
    Effect.gen(function* serializesMatchingWithPromotion() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* activateConsumer(database, tenantId);
      const { messageId } = yield* insertMessage(database, tenantId);
      const registration = makeWorker('consumer.fixture.serialized');
      const claimFixture = yield* publishAuthority(adminDatabase, [registration]);
      const compositionRevision = claimFixture.revision;
      const promoted = makeNativeOutboxWorkerFixture([registration], { buildSuffix: 'promoted' });
      const promotedCompositionRevision = promoted.revision;
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom, claimFixture);
      const promotedRepository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom, promoted);
      const startMatcher = yield* Deferred.make<null>();
      // Fork before entering the publisher transaction so the matcher owns a separate connection.
      const matcher = yield* Deferred.await(startMatcher).pipe(
        Effect.flatMap(() => repository.matchUnmatched(compositionRevision, dateAt('2026-08-03T10:00:00Z'))),
        Effect.forkScoped,
      );
      yield* adminDatabase.transaction(
        Effect.fn(function* holdPromotionFence(transaction: CoreTransaction) {
          yield* transaction.execute(
            sql`select pg_advisory_xact_lock(hashtextextended('ontos.application-composition-authority', 0))`,
            'objects',
          );
          const [publisher] = yield* transaction.execute<{ readonly pid: number }>(
            sql`select pg_backend_pid() as pid`,
            'objects',
          );
          const publisherPid = Option.getOrThrow(Option.fromNullishOr(publisher)).pid;
          yield* Deferred.succeed(startMatcher, null);
          // Observe the native blocked lock, rather than guessing ordering from elapsed time.
          let blocked = false;
          for (let observation = 0; observation < 1000 && !blocked; observation += 1) {
            const [status] = yield* transaction.execute<{ readonly blocked: boolean }>(
              sql`select exists (
                select 1 from pg_locks
                where locktype = 'advisory' and not granted
                  and ${publisherPid} = any(pg_blocking_pids(pid))
              ) as blocked`,
              'objects',
            );
            blocked = status?.blocked === true;
          }
          expect(blocked).toBe(true);
          yield* transaction
            .update(applicationCompositionAuthority)
            .set({ revision: promotedCompositionRevision })
            .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
        }),
      );
      expect(Schema.is(ApplicationCompositionAuthorityError)(yield* matcher.pipe(Fiber.join, Effect.flip))).toBe(true);
      const [message] = yield* database
        .select({ matchedAt: outboxMessages.matchedAt })
        .from(outboxMessages)
        .where(eq(outboxMessages.outboxMessageId, messageId));
      expect(message?.matchedAt).toBeNull();
      const deliveries = yield* database
        .select()
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxMessageId, messageId));
      expect(deliveries).toEqual([]);
      expect(
        (yield* repository.matchUnmatched(promotedCompositionRevision, yield* DateTime.nowAsDate)).deliveriesCreated,
      ).toBe(1);
      const [pendingDelivery] = yield* database
        .select({ availableAt: outboxDeliveries.availableAt })
        .from(outboxDeliveries)
        .where(
          and(
            eq(outboxDeliveries.outboxMessageId, messageId),
            eq(outboxDeliveries.workerKey, registration.descriptor.workerKey),
          ),
        );
      const { availableAt } = Option.getOrThrow(Option.fromNullishOr(pendingDelivery));
      // PostgreSQL retains sub-millisecond precision beyond the decoded JavaScript Date.
      const dueAt = advanceDate(availableAt, 1);
      expect(
        Option.isNone(
          yield* promotedRepository.claimNext(
            [registration],
            'not-yet-due-worker',
            advanceDate(availableAt, -1),
            promotedCompositionRevision,
          ),
        ),
      ).toBe(true);
      expect(
        Schema.is(ApplicationCompositionAuthorityError)(
          yield* Effect.flip(repository.claimNext([registration], 'stale-worker', dueAt, compositionRevision)),
        ),
      ).toBe(true);
      expect(
        Option.isSome(
          yield* promotedRepository.claimNext([registration], 'current-worker', dueAt, promotedCompositionRevision),
        ),
      ).toBe(true);
    }),
  );
  suite.effect('rejects snapshot isolation for matching and publication before changing durable state', () =>
    Effect.gen(function* rejectsSnapshotIsolation() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { messageId } = yield* insertMessage(database, tenantId);
      const registration = makeWorker('consumer.fixture.isolation-proof');
      const claimFixture = yield* publishAuthority(adminDatabase, [registration]);
      const compositionRevision = claimFixture.revision;
      for (const isolation of [
        sql`set transaction isolation level repeatable read`,
        sql`set transaction isolation level serializable`,
      ]) {
        const matchingFailure = yield* Effect.flip(
          database.transaction(
            Effect.fn(function* matchWithSnapshotIsolation(transaction: CoreTransaction) {
              yield* transaction.execute(isolation, 'objects');
              return yield* lockApplicationCompositionAuthority(transaction, compositionRevision, 'match');
            }),
          ),
        );
        expect(Schema.is(ApplicationCompositionAuthorityError)(matchingFailure)).toBe(true);
        const publicationFailure = yield* Effect.flip(
          adminDatabase.transaction(
            Effect.fn(function* publishWithSnapshotIsolation(transaction: CoreTransaction) {
              yield* transaction.execute(isolation, 'objects');
              return yield* lockApplicationCompositionPublication(transaction);
            }),
          ),
        );
        expect(Schema.is(ApplicationCompositionAuthorityError)(publicationFailure)).toBe(true);
      }
      const [message] = yield* database
        .select({ matchedAt: outboxMessages.matchedAt })
        .from(outboxMessages)
        .where(eq(outboxMessages.outboxMessageId, messageId));
      expect(message?.matchedAt).toBeNull();
      const deliveries = yield* database
        .select()
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxMessageId, messageId));
      expect(deliveries).toEqual([]);
      const [authority] = yield* database
        .select({ revision: applicationCompositionAuthority.revision })
        .from(applicationCompositionAuthority)
        .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
      expect(authority?.revision).toBe(compositionRevision);
      expect(
        (yield* makeOutboxRepository(database, yield* SecureRandom.SecureRandom).matchUnmatched(
          compositionRevision,
          yield* DateTime.nowAsDate,
        )).deliveriesCreated,
      ).toBe(1);
    }),
  );
  suite.effect('gates claims on every non-active consumer state and permits one concurrent live claim', () =>
    Effect.gen(function* gatesClaimsOnEveryNonactive() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      yield* insertMessage(database, tenantId);
      const registration = makeWorker('consumer.fixture.module-gated');
      const claimFixture = yield* publishAuthority(adminDatabase, [registration]);
      const compositionRevision = claimFixture.revision;
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom, claimFixture);
      const matched = yield* repository.matchUnmatched(compositionRevision, dateAt('2026-08-03T11:00:00Z'));
      expect(
        matched.deliveriesCreated,
        `Module-gated matcher batch processed ${matched.messagesMatched} unmatched messages`,
      ).toBe(1);
      const claimAt = advanceDate(yield* DateTime.nowAsDate, 1000);
      expect(
        Option.getOrNull(yield* repository.claimNext([registration], 'runtime-a', claimAt, compositionRevision)),
      ).toBeNull();
      yield* activateConsumer(database, tenantId, 'inactive');
      yield* pipe(
        ['inactive', 'read_only', 'suspended', 'quarantined', 'deprecated', 'archived'] as const,
        Effect.forEach((state) =>
          Effect.gen(function* checksInactiveState() {
            yield* database
              .update(tenantModuleStates)
              .set({ state })
              .where(
                and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, 'consumer.fixture')),
              );
            expect(
              Option.getOrNull(
                yield* repository.claimNext([registration], `runtime-${state}`, claimAt, compositionRevision),
              ),
            ).toBeNull();
          }),
        ),
      );
      yield* database
        .update(tenantModuleStates)
        .set({ state: 'active' })
        .where(and(eq(tenantModuleStates.tenantId, tenantId), eq(tenantModuleStates.moduleKey, 'consumer.fixture')));
      const claimOptions = yield* Effect.all(
        [
          repository.claimNext([registration], 'runtime-a', claimAt, compositionRevision),
          repository.claimNext([registration], 'runtime-b', claimAt, compositionRevision),
        ],
        { concurrency: 'unbounded' },
      );
      const claims = claimOptions.map(Option.getOrNull);
      expect(claims.filter((candidate) => candidate !== null)).toHaveLength(1);
      const claimed = Option.getOrThrow(Option.fromNullishOr(claims.find((candidate) => candidate !== null)));
      expect(claimed).toBeDefined();
      const attempt = Option.getOrThrow(
        Option.fromNullishOr(
          (yield* database
            .select()
            .from(outboxAttempts)
            .where(eq(outboxAttempts.outboxDeliveryId, claimed.deliveryId)))[0],
        ),
      );
      expect(attempt).toBeDefined();
      expect(attempt.finishedAt).toBeNull();
    }),
  );
  suite.effect('reclaims only expired leases, abandons the old attempt, and rejects stale finalization', () =>
    Effect.gen(function* reclaimsOnlyExpiredLeasesAbandons() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const {
        compositionRevision,
        now: started,
        registration,
        repository,
      } = yield* matchedWorker(adminDatabase, database, tenantId, 'consumer.fixture.lease-proof');
      const first = Option.getOrThrow(
        yield* repository.claimNext([registration], 'runtime-a', started, compositionRevision),
      );
      expect(first).toBeDefined();
      expect(
        Option.getOrNull(
          yield* repository.claimNext([registration], 'runtime-b', advanceDate(started, 999), compositionRevision),
        ),
      ).toBeNull();
      const second = Option.getOrThrow(
        yield* repository.claimNext([registration], 'runtime-b', advanceDate(started, 1001), compositionRevision),
      );
      expect(second).toBeDefined();
      expect(second.claimId).not.toBe(first.claimId);
      expect(
        Schema.is(OutboxClaimLostError)(yield* Effect.flip(repository.complete(first, advanceDate(started, 1002)))),
      ).toBe(true);
      const attempts = yield* database
        .select()
        .from(outboxAttempts)
        .where(eq(outboxAttempts.outboxDeliveryId, first.deliveryId))
        .orderBy(asc(outboxAttempts.startedAt));
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.errorMessage).toMatch(/\S/u);
      expect(Option.isSome(Option.fromNullishOr(attempts[0]?.finishedAt))).toBe(true);
      expect(attempts[1]?.finishedAt).toBeNull();
    }),
  );
  suite.effect(
    'renews only the current claim, so a renewed delivery is reclaimed one lease after its last renewal',
    () =>
      Effect.gen(function* renewsOnlyTheCurrentClaim() {
        const { adminDatabase, database, tenantId } = yield* tenantFixture;
        const {
          compositionRevision,
          now: started,
          registration,
          repository,
        } = yield* matchedWorker(adminDatabase, database, tenantId, 'consumer.fixture.lease-renewal');
        const claimAt = (owner: string, offsetMs: number) =>
          repository.claimNext([registration], owner, advanceDate(started, offsetMs), compositionRevision);
        const first = Option.getOrThrow(yield* claimAt('runtime-a', 0));
        yield* repository.renew(first, 1000, advanceDate(started, 900));
        expect(Option.isNone(yield* claimAt('runtime-b', 1899))).toBe(true);
        const [renewed] = yield* database
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.outboxDeliveryId, first.deliveryId));
        expect(renewed?.claimedAt).toEqual(started);
        expect(renewed?.claimExpiresAt).toEqual(advanceDate(started, 1900));
        expect(renewed?.attemptsCount).toBe(1);

        const second = Option.getOrThrow(yield* claimAt('runtime-b', 1900));
        expect(yield* refusesRenewal(repository.renew(first, 1000, advanceDate(started, 1901)))).toBe(true);
        yield* repository.complete(second, advanceDate(started, 1902));
        expect(yield* refusesRenewal(repository.renew(second, 1000, advanceDate(started, 1903)))).toBe(true);
        const [settled] = yield* database
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.outboxDeliveryId, first.deliveryId));
        expect(settled?.status).toBe('done');
        expect(settled?.claimExpiresAt).toBeNull();
      }),
  );
  suite.effect('resumes an abandoned final attempt across restarts without spending another retry', () =>
    Effect.gen(function* finishesAnAbandonedFinalAttempt() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const {
        compositionRevision,
        now: started,
        registration,
        repository,
      } = yield* matchedWorker(adminDatabase, database, tenantId, 'consumer.fixture.final-lease', {
        maxAttempts: 1,
      });
      const claim = Option.getOrThrow(
        yield* repository.claimNext([registration], 'runtime-a', started, compositionRevision),
      );
      const resume = (owner: string, offset: number) =>
        repository.claimNext([registration], owner, advanceDate(started, offset), compositionRevision);
      const second = Option.getOrThrow(yield* resume('runtime-b', 1001));
      const third = Option.getOrThrow(yield* resume('runtime-c', 2002));
      expect([second.attemptNumber, third.attemptNumber]).toEqual([1, 1]);
      expect(third.deliveryId).toBe(claim.deliveryId);
      yield* repository.complete(third, advanceDate(started, 2003));
      const [delivery] = yield* database
        .select()
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxDeliveryId, claim.deliveryId));
      expect(delivery).toMatchObject({ attemptsCount: 1, status: 'done' });
      const attempts = yield* database
        .select()
        .from(outboxAttempts)
        .where(eq(outboxAttempts.outboxDeliveryId, claim.deliveryId))
        .orderBy(asc(outboxAttempts.startedAt));
      expect(attempts).toHaveLength(3);
      expect(attempts.every(({ finishedAt }) => finishedAt !== null)).toBe(true);
      expect(attempts[0]?.errorMessage).toMatch(/lease expired/u);
      expect(attempts[1]?.errorMessage).toMatch(/lease expired/u);
      expect(attempts[2]?.errorMessage).toBeNull();
    }),
  );
  suite.effect('quarantines five consecutive lost claims without spending five retries', () =>
    Effect.gen(function* stopsCrashLoop() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { compositionRevision, now, registration, repository } = yield* matchedWorker(
        adminDatabase,
        database,
        tenantId,
        'consumer.fixture.crash-loop',
        { maxAttempts: 1 },
      );
      const take = (n: number) =>
        repository.claimNext([registration], `runtime-${String(n)}`, advanceDate(now, n * 1001), compositionRevision);
      const first = Option.getOrThrow(yield* take(0));
      for (const n of [1, 2, 3, 4]) {
        expect(Option.getOrThrow(yield* take(n)).attemptNumber).toBe(1);
      }
      expect(Option.isNone(yield* take(5))).toBe(true);
      const [row] = yield* database
        .select()
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxDeliveryId, first.deliveryId));
      expect(row).toMatchObject({ attemptsCount: 1, claimedBy: null, status: 'dead' });
    }),
  );
  suite.effect(
    'six maximum-length claims persist six continuations without a crash or retry charge',
    () =>
      Effect.gen(function* continueAtBound() {
        const { adminDatabase, database, tenantId } = yield* tenantFixture;
        yield* activateConsumer(database, tenantId);
        const message = yield* insertMessage(database, tenantId);
        const worker = defineOutboxWorker(
          { ...makeWorker('consumer.fixture.bounded', { maxAttempts: 1 }).descriptor, maxClaimDurationMs: 1100 },
          () => Effect.never,
        );
        const fixture = yield* publishAuthority(adminDatabase, [worker]);
        const runtime = makeOutboxRuntime(makeOutboxRepository(database, yield* SecureRandom.SecureRandom, fixture));
        yield* runtime.matchMessages({ compositionRevision: fixture.revision });
        for (let n = 0; n < 6; n += 1) {
          expect(
            yield* runtime.runCycle({
              claimOwner: `runtime-${String(n)}`,
              compositionRevision: fixture.revision,
              maxDeliveries: 1,
              registrations: [worker],
              subscriptions: [worker.descriptor],
            }),
          ).toMatchObject({ claimed: 1, dead: 0, failed: 0 });
          const [waiting] = yield* database
            .select()
            .from(outboxDeliveries)
            .where(eq(outboxDeliveries.outboxMessageId, message.messageId));
          expect(waiting?.availableAt.getTime()).toBe(
            (waiting?.updatedAt.getTime() ?? 0) + worker.descriptor.leaseDurationMs + 10_000,
          );
          yield* adminDatabase
            .update(outboxDeliveries)
            .set({ availableAt: sql`clock_timestamp() - interval '1 second'` })
            .where(eq(outboxDeliveries.outboxMessageId, message.messageId));
        }
        const [row] = yield* database
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.outboxMessageId, message.messageId));
        expect(row).toMatchObject({ attemptsCount: 0, claimedBy: null, status: 'pending' });
        const attempts = yield* database.select().from(outboxAttempts);
        expect(attempts).toHaveLength(6);
        expect(attempts.every((attempt) => attempt.finishedAt !== null)).toBe(true);
      }),
    { timeout: 60_000 },
  );
  suite.effect('four abandoned payment recovery claims followed by progress reset the crash guard', () =>
    Effect.gen(function* resetCrashLoop() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { compositionRevision, now, registration, repository } = yield* matchedWorker(
        adminDatabase,
        database,
        tenantId,
        'payment.core.recover-gateway-operation',
        { consumerModuleKey: 'payment.core', maxAttempts: 1 },
      );
      const take = (n: number) =>
        repository
          .claimNext([registration], `runtime-${String(n)}`, advanceDate(now, n * 1001), compositionRevision)
          .pipe(Effect.map((row) => Option.getOrThrow(row)));
      for (const n of [0, 1, 2, 3]) {
        expect((yield* take(n)).attemptNumber).toBe(1);
      }
      const progress = yield* take(4);
      const end = advanceDate(now, 5004);
      yield* repository.fail(progress, 'continuing', end, end);
      for (const n of [5, 6, 7, 8, 9]) {
        expect((yield* take(n)).attemptNumber).toBe(1);
      }
    }),
  );
  suite.effect('an expired delivery missing its open attempt cannot block the next delivery', () =>
    Effect.gen(function* isolateBrokenAttempt() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { compositionRevision, now, registration, repository } = yield* matchedWorker(
        adminDatabase,
        database,
        tenantId,
        'consumer.fixture.broken-attempt',
        { messages: 2 },
      );
      const first = Option.getOrThrow(yield* repository.claimNext([registration], 'old', now, compositionRevision));
      yield* database
        .update(outboxAttempts)
        .set({ finishedAt: now })
        .where(eq(outboxAttempts.outboxAttemptId, first.attemptId));
      const poll = repository.claimNext([registration], 'new', advanceDate(now, 1001), compositionRevision);
      expect(Option.isNone(yield* poll)).toBe(true);
      expect(Option.getOrThrow(yield* poll).deliveryId).not.toBe(first.deliveryId);
    }),
  );
  suite.effect('claims by due time, then tenant sequence, and an expired lease in its own place', () =>
    Effect.gen(function* claimsInOrder() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { compositionRevision, messages, now, registration, repository } = yield* matchedWorker(
        adminDatabase,
        database,
        tenantId,
        'consumer.fixture.claim-order',
        { messages: 6 },
      );
      const dueAt = (index: number, instant: SQL, status: SQL = sql`'pending'`) =>
        adminDatabase.execute(
          sql`with prepared as (update core.outbox_deliveries set available_at = ${instant}, status = ${status},
              attempts_count = case when ${status} = 'processing' then 1 else 0 end,
              claim_expires_at = case when ${status} = 'processing' then ${instant} + interval '1 second' end
            where outbox_message_id = ${messages[index]?.messageId} returning outbox_delivery_id, status)
            insert into core.outbox_attempts (outbox_delivery_id, started_at)
            select outbox_delivery_id, ${instant} from prepared where status = 'processing'`,
          'objects',
        );
      const early = sql`timestamptz '2026-01-01 00:00:00.123456+00'`;
      const late = sql`timestamptz '2026-01-01 00:00:00.123457+00'`;
      // One microsecond apart: a due time cut to milliseconds would match no row or mix the two instants.
      yield* dueAt(0, late);
      yield* dueAt(1, late, sql`'processing'`);
      yield* dueAt(2, early);
      yield* dueAt(3, early);
      yield* dueAt(4, sql`timestamptz '2025-12-31 00:00:00+00'`, sql`'processing'`);
      yield* dueAt(5, sql`timestamptz '2025-12-30 00:00:00+00'`);
      const claims = yield* Effect.forEach(
        messages,
        () => repository.claimNext([registration], 'runtime', now, compositionRevision),
        { concurrency: 1 },
      );
      expect(claims.map((claim) => Option.getOrThrow(claim).messageId)).toEqual(
        [5, 4, 2, 3, 1, 0].map((index) => messages[index]?.messageId),
      );
    }),
  );
  suite.effect('a claim steps over every instant other sessions hold in a fixed number of statements', () =>
    Effect.gen(function* stepsOverHeldInstants() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { compositionRevision, messages, now, registration, repository } = yield* matchedWorker(
        adminDatabase,
        database,
        tenantId,
        'consumer.fixture.held-instants',
        { messages: 12 },
      );
      yield* adminDatabase.execute(
        sql`update core.outbox_deliveries d set available_at = timestamptz '2026-01-01' + e.tenant_sequence_no * interval '1 second'
          from core.outbox_messages m join core.domain_events e using (domain_event_id)
          where m.outbox_message_id = d.outbox_message_id and m.tenant_id = ${tenantId}`,
        'objects',
      );
      const claim = statementsOf(repository.claimNext([registration], 'runtime', now, compositionRevision));
      const behindOne = yield* whileDueWorkIsHeld(adminDatabase, tenantId, 1, claim);
      const behindTen = yield* whileDueWorkIsHeld(adminDatabase, tenantId, 10, claim);
      const messageOf = (exit: typeof behindOne.exit) =>
        exit.pipe(Exit.getSuccess, Option.flatten, Option.getOrThrow).messageId;
      expect(messageOf(behindOne.exit)).toBe(messages[1]?.messageId);
      expect(messageOf(behindTen.exit)).toBe(messages[11]?.messageId);
      expect(behindTen.statements).toHaveLength(behindOne.statements.length);
    }),
  );
  suite.effect('claims a running tenant behind a longer queue of a paused tenant, and polls idle without it', () =>
    Effect.gen(function* passesPausedTenant() {
      const { adminDatabase, database, tenantId: pausedTenant } = yield* tenantFixture;
      const { compositionRevision, now, registration, repository } = yield* matchedWorker(
        adminDatabase,
        database,
        pausedTenant,
        'consumer.fixture.paused-tenant',
      );
      // More than the probe looks up one by one, so it must find the running tenant in the rest.
      yield* adminDatabase.execute(
        sql`with source as (select * from core.outbox_messages where tenant_id = ${pausedTenant}),
          event as (insert into core.domain_events (tenant_id, producer_module_key, event_type, subject_module_key, subject_resource_type, subject_resource_id, payload_json)
            select tenant_id, producer_module_key, topic, producer_module_key, 'outbox-test', n::text, payload_json from source, generate_series(1, 150) n returning domain_event_id),
          message as (insert into core.outbox_messages (tenant_id, domain_event_id, producer_module_key, topic, payload_json, matched_at)
            select tenant_id, event.domain_event_id, producer_module_key, topic, payload_json, matched_at from source, event returning outbox_message_id)
          insert into core.outbox_deliveries (outbox_message_id, worker_key, consumer_module_key, available_at)
            select outbox_message_id, ${registration.descriptor.workerKey}, 'consumer.fixture', timestamptz '2026-01-01' from message`,
        'objects',
      );
      yield* database
        .update(tenantModuleStates)
        .set({ state: 'suspended' })
        .where(eq(tenantModuleStates.tenantId, pausedTenant));
      const runningTenant = yield* Effect.acquireRelease(insertTenant(database), (id) =>
        cleanupTenant(database, id).pipe(Effect.orDie),
      );
      yield* activateConsumer(database, runningTenant);
      const claim = repository.claimNext([registration], 'runtime', now, compositionRevision);
      const idle = yield* statementsOf(claim);
      expect(Exit.getSuccess(idle.exit)).toEqual(Option.some(Option.none()));
      expect(fenced(idle.statements)).toBe(false);
      const message = yield* insertMessage(database, runningTenant);
      yield* repository.matchUnmatched(compositionRevision, now);
      expect(Option.getOrThrow(yield* claim).messageId).toBe(message.messageId);
      expect(Option.isNone(yield* claim)).toBe(true);
    }),
  );
  suite.effect('a completion waits for no lifecycle change and for no completion of the previous release', () =>
    Effect.gen(function* completionBesideOtherSessions() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { compositionRevision, now, registration, repository } = yield* matchedWorker(
        adminDatabase,
        database,
        tenantId,
        'consumer.fixture.mixed-completion',
        { messages: 3 },
      );
      const claim = repository
        .claimNext([registration], 'runtime', now, compositionRevision)
        .pipe(Effect.map((claimed) => Option.getOrThrow(claimed)));
      const [first, second, third] = [yield* claim, yield* claim, yield* claim];
      // The latest first: neither waits for the other either.
      const completions = Effect.all(
        [repository.complete(third, advanceDate(now, 2)), repository.complete(first, advanceDate(now, 2))],
        { concurrency: 'unbounded', discard: true },
      );
      yield* adminDatabase.transaction((transaction) =>
        Effect.gen(function* previousReleaseCompletes() {
          // The Tenant lock of a lifecycle change, which a completion of the previous release also shares, and that
          // release's lock on the stream.
          yield* transaction
            .select({ tenantId: tenants.tenantId })
            .from(tenants)
            .where(eq(tenants.tenantId, tenantId))
            .for('update');
          const stream = ['core.outbox-checkpoint', tenantId, second.workerKey, second.producerModuleKey, second.topic];
          yield* transaction.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${stream.join(':')}, 0))`,
            'objects',
          );
          yield* transaction
            .update(outboxAttempts)
            .set({ finishedAt: now })
            .where(eq(outboxAttempts.outboxAttemptId, second.attemptId));
          yield* transaction
            .update(outboxDeliveries)
            .set({ claimedAt: null, claimedBy: null, claimExpiresAt: null, status: 'done' })
            .where(eq(outboxDeliveries.outboxDeliveryId, second.deliveryId));
          yield* completions.pipe(Effect.timeout('5 seconds'));
        }),
      );
      const settled = yield* database
        .select({ claimedBy: outboxDeliveries.claimedBy, status: outboxDeliveries.status })
        .from(outboxDeliveries)
        .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(settled).toEqual(Array.from({ length: 3 }, () => ({ claimedBy: null, status: 'done' })));
      const attempts = yield* database.select({ finishedAt: outboxAttempts.finishedAt }).from(outboxAttempts);
      expect(attempts.filter(({ finishedAt }) => finishedAt === null)).toEqual([]);
    }),
  );
  suite.effect(
    'schedules bounded retry, dead-letters exhaustion, stores safe errors, and never checkpoints failure',
    () =>
      Effect.gen(function* schedulesBoundedRetryDeadlettersExhaustion() {
        const { adminDatabase, database, tenantId } = yield* tenantFixture;
        const { compositionRevision, now, registration, repository } = yield* matchedWorker(
          adminDatabase,
          database,
          tenantId,
          'consumer.fixture.retry-proof',
          {
            maxAttempts: 2,
          },
        );
        const first = Option.getOrThrow(
          yield* repository.claimNext([registration], 'runtime-a', now, compositionRevision),
        );
        expect(first).toBeDefined();
        expect(yield* repository.fail(first, ' safe\nretry\tmessage ', advanceDate(now, 1))).toBe('pending');
        expect(
          Option.getOrNull(
            yield* repository.claimNext([registration], 'runtime-b', advanceDate(now, 999), compositionRevision),
          ),
        ).toBeNull();
        const second = Option.getOrThrow(
          yield* repository.claimNext([registration], 'runtime-b', advanceDate(now, 1001), compositionRevision),
        );
        expect(second).toBeDefined();
        expect(yield* repository.fail(second, 'terminal safe failure', advanceDate(now, 1002))).toBe('dead');
        const [delivery] = yield* database
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.outboxDeliveryId, second.deliveryId));
        expect(delivery?.status).toBe('dead');
        expect(delivery?.attemptsCount).toBe(2);
        const attempts = yield* database
          .select()
          .from(outboxAttempts)
          .where(eq(outboxAttempts.outboxDeliveryId, second.deliveryId))
          .orderBy(asc(outboxAttempts.startedAt));
        expect(attempts.map(({ errorMessage }) => errorMessage)).toEqual([
          'safe retry message',
          'terminal safe failure',
        ]);
      }),
  );
  suite.effect(
    'keeps a durable worker wake pending beyond the retry budget and claims it at its due time after restart',
    () =>
      Effect.gen(function* resumesDurableWorkerWake() {
        const { adminDatabase, database, tenantId } = yield* tenantFixture;
        yield* activateConsumer(database, tenantId);
        const message = yield* insertMessage(database, tenantId);
        const now = advanceDate(yield* DateTime.nowAsDate, 1000);
        const dueAt = advanceDate(now, 86_400_000);
        const attemptNumbers: number[] = [];
        const worker = defineOutboxWorker(
          {
            ...makeWorker('consumer.fixture.durable-wake', { maxAttempts: 1 }).descriptor,
            maxDeferralMs: 86_400_000,
          },
          (_payload, context) =>
            Effect.suspend(() => {
              attemptNumbers.push(context.attemptNumber);
              return attemptNumbers.length === 1
                ? Effect.fail(new OutboxWorkerDeferred({ wakeAtMs: dueAt.getTime() }))
                : Effect.void;
            }),
        );
        const claimFixture = yield* publishAuthority(adminDatabase, [worker], {
          validUntil: advanceDate(dueAt, 3_600_000),
        });
        const crypto = yield* SecureRandom.SecureRandom;
        const createRuntime = () => makeOutboxRuntime(makeOutboxRepository(database, crypto, claimFixture));
        const input = {
          compositionRevision: claimFixture.revision,
          maxDeliveries: 1,
          registrations: [worker],
          subscriptions: [worker.descriptor],
        };
        const first = createRuntime();
        yield* first.matchMessages({ compositionRevision: claimFixture.revision, now });
        expect(yield* first.runCycle({ ...input, claimOwner: 'original-worker', now })).toMatchObject({
          claimed: 1,
          dead: 0,
          failed: 0,
          retried: 1,
        });
        const [pending] = yield* database
          .select()
          .from(outboxDeliveries)
          .where(eq(outboxDeliveries.outboxMessageId, message.messageId));
        expect(pending).toMatchObject({ attemptsCount: 0, availableAt: dueAt, status: 'pending' });
        const completedWake = yield* database
          .select({ errorMessage: outboxAttempts.errorMessage, finishedAt: outboxAttempts.finishedAt })
          .from(outboxAttempts)
          .innerJoin(outboxDeliveries, eq(outboxAttempts.outboxDeliveryId, outboxDeliveries.outboxDeliveryId))
          .where(eq(outboxDeliveries.outboxMessageId, message.messageId));
        expect(completedWake).toEqual([
          {
            errorMessage: expect.stringMatching(/\S/u),
            finishedAt: now,
          },
        ]);
        const restarted = createRuntime();
        expect(
          yield* restarted.runCycle({ ...input, claimOwner: 'replacement-worker', now: advanceDate(dueAt, -1) }),
        ).toMatchObject({ claimed: 0 });
        expect(yield* restarted.runCycle({ ...input, claimOwner: 'replacement-worker', now: dueAt })).toMatchObject({
          claimed: 1,
          succeeded: 1,
        });
        expect(attemptNumbers).toEqual([1, 1]);
      }),
  );

  suite.effect(
    'advances a pending wake earliest-first without creating work and keeps a wake requested during a claim',
    () =>
      Effect.gen(function* advancesDurableWake() {
        const { adminDatabase, database, tenantId } = yield* tenantFixture;
        yield* activateConsumer(database, tenantId);
        const jobId = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
        const message = yield* insertMessage(database, tenantId, undefined, false, jobId);
        const now = advanceDate(yield* DateTime.nowAsDate, 1000);
        const dueAt = advanceDate(now, 86_400_000);
        const worker = defineOutboxWorker(
          {
            ...makeWorker('consumer.fixture.wake-primitive', { maxAttempts: 1 }).descriptor,
            maxDeferralMs: 86_400_000,
            // The message names its job, and a payload is decoded without unknown members.
            payloadSchema: Schema.Struct({ jobId: WakeJobIdSchema, messageKey: MessageKeySchema }),
          },
          () => Effect.fail(new OutboxWorkerDeferred({ wakeAtMs: dueAt.getTime() })),
        );
        const claimFixture = yield* publishAuthority(adminDatabase, [worker], {
          validUntil: advanceDate(dueAt, 3_600_000),
        });
        const crypto = yield* SecureRandom.SecureRandom;
        const repository = makeOutboxRepository(database, crypto, claimFixture);
        const runtime = makeOutboxRuntime(repository);
        yield* runtime.matchMessages({ compositionRevision: claimFixture.revision, now });
        yield* runtime.runCycle({
          claimOwner: 'original-worker',
          compositionRevision: claimFixture.revision,
          maxDeliveries: 1,
          now,
          registrations: [worker],
          subscriptions: [worker.descriptor],
        });
        const wake = makeOutboxWake(database);
        const request = {
          consumerModuleKey: 'consumer.fixture',
          payloadEquals: { jobId },
          producerModuleKey: 'producer.fixture',
          tenantId,
          topic: 'producer.fixture.message-created',
          workerKey: worker.descriptor.workerKey,
        };
        const deliveries = () =>
          database.select().from(outboxDeliveries).where(eq(outboxDeliveries.outboxMessageId, message.messageId));
        const sooner = advanceDate(now, 5000);
        expect(yield* wake.advance({ ...request, wakeAt: sooner })).toBe(1);
        expect((yield* deliveries()).map(({ availableAt, status }) => ({ availableAt, status }))).toEqual([
          { availableAt: sooner, status: 'pending' },
        ]);
        // Earliest wins, and a payload that names another seller or job never matches.
        expect(yield* wake.advance({ ...request, wakeAt: advanceDate(now, 10_000) })).toBe(0);
        expect(yield* wake.advance({ ...request, payloadEquals: { jobId: 'another' }, wakeAt: now })).toBe(0);
        expect((yield* deliveries()).map(({ availableAt }) => availableAt)).toEqual([sooner]);
        // A wake requested while the delivery is claimed survives that claim's own later deferral.
        const claim = Option.getOrThrow(
          yield* repository.claimNext([worker], 'wake-owner', sooner, claimFixture.revision),
        );
        const hint = advanceDate(sooner, 2000);
        expect(yield* wake.advance({ ...request, wakeAt: hint })).toBe(1);
        const later = advanceDate(sooner, 600_000);
        yield* repository.fail(claim, 'deferred', advanceDate(sooner, 500), later);
        expect((yield* deliveries()).map(({ availableAt, status }) => ({ availableAt, status }))).toEqual([
          { availableAt: hint, status: 'pending' },
        ]);
        expect(yield* database.select().from(outboxMessages).where(eq(outboxMessages.tenantId, tenantId))).toHaveLength(
          1,
        );
      }),
  );

  suite.effect('a long sequential production cycle persists each full lease and completion instant', () =>
    Effect.gen(function* sequentialNativeClock() {
      const { adminDatabase, configuration, database, tenantId } = yield* tenantFixture;
      const {
        claimFixture,
        compositionRevision,
        now,
        registration: descriptorWorker,
        repository,
      } = yield* matchedWorker(adminDatabase, database, tenantId, 'consumer.fixture.operation-clock', { messages: 5 });
      const clock = yield* TestClock.make();
      yield* clock.setTime(now.getTime());
      const { executor: competitorExecutor } = yield* makeCoreDatabase(configuration.runtime, DATABASE_POOLS.worker);
      const competitor = makeOutboxRuntime(
        makeOutboxRepository(competitorExecutor, yield* SecureRandom.SecureRandom, claimFixture),
      );
      const originalMessages = yield* database
        .select()
        .from(outboxMessages)
        .where(eq(outboxMessages.tenantId, tenantId));
      const originalEvents = yield* database.select().from(domainEvents).where(eq(domainEvents.tenantId, tenantId));
      let handled = 0;
      const registration = defineOutboxWorker(
        { ...descriptorWorker.descriptor, leaseDurationMs: 30_000 },
        (_payload, context) =>
          Effect.gen(function* timedNativeHandler() {
            const claimedAt = yield* clock.currentTimeMillis;
            const [delivery] = yield* database
              .select()
              .from(outboxDeliveries)
              .where(eq(outboxDeliveries.outboxDeliveryId, context.deliveryId));
            expect(delivery?.claimedAt?.getTime()).toBe(claimedAt);
            expect(delivery?.updatedAt.getTime()).toBe(claimedAt);
            expect(delivery?.claimExpiresAt?.getTime()).toBe(claimedAt + 30_000);
            handled += 1;
            if (handled === 5) {
              const competing = yield* competitor
                .runCycle({
                  claimOwner: 'same-owner-instance-b',
                  compositionRevision,
                  maxDeliveries: 1,
                  registrations: [descriptorWorker],
                  subscriptions: [descriptorWorker.descriptor],
                })
                .pipe(Effect.provideService(Clock.Clock, clock));
              expect(competing.claimed).toBe(0);
            }
            yield* clock.adjust('8 seconds');
          }),
      );
      const result = yield* makeOutboxRuntime(repository)
        .runCycle({
          claimOwner: 'same-owner-instance-a',
          compositionRevision,
          maxDeliveries: 5,
          registrations: [registration],
          subscriptions: [registration.descriptor],
        })
        .pipe(Effect.provideService(Clock.Clock, clock));
      expect(result.succeeded).toBe(5);
      expect(yield* database.select().from(outboxMessages).where(eq(outboxMessages.tenantId, tenantId))).toEqual(
        originalMessages,
      );
      expect(yield* database.select().from(domainEvents).where(eq(domainEvents.tenantId, tenantId))).toEqual(
        originalEvents,
      );
      const attempts = yield* database
        .select()
        .from(outboxAttempts)
        .innerJoin(outboxDeliveries, eq(outboxDeliveries.outboxDeliveryId, outboxAttempts.outboxDeliveryId))
        .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
        .where(eq(outboxMessages.tenantId, tenantId))
        .orderBy(asc(outboxAttempts.startedAt));
      expect(attempts.map((row) => row.outbox_attempts.startedAt.getTime() - now.getTime())).toEqual([
        0, 8000, 16_000, 24_000, 32_000,
      ]);
      expect(attempts.map((row) => row.outbox_attempts.finishedAt?.getTime())).toEqual(
        [8000, 16_000, 24_000, 32_000, 40_000].map((offset) => now.getTime() + offset),
      );
      expect(attempts.map((row) => row.outbox_deliveries.updatedAt.getTime())).toEqual(
        [8000, 16_000, 24_000, 32_000, 40_000].map((offset) => now.getTime() + offset),
      );
    }),
  );

  for (const outcome of ['declared', 'defect', 'decode'] as const) {
    suite.effect(`a later production ${outcome} failure schedules native retry from failure time`, () =>
      Effect.gen(function* failureNativeClock() {
        const { adminDatabase, database, tenantId } = yield* tenantFixture;
        const {
          compositionRevision,
          now,
          registration: descriptorWorker,
          repository,
        } = yield* matchedWorker(adminDatabase, database, tenantId, 'consumer.fixture.failure-clock', {
          invalidLastPayload: outcome === 'decode',
          maxAttempts: 2,
          messages: 2,
        });
        const clock = yield* TestClock.make();
        yield* clock.setTime(now.getTime());
        let handled = 0;
        const registration = defineOutboxWorker(descriptorWorker.descriptor, () =>
          Effect.gen(function* delayedNativeFailure() {
            handled += 1;
            yield* clock.adjust(handled === 1 ? '8 seconds' : '1 second');
            if (handled === 2) {
              return yield* outcome === 'defect'
                ? Effect.die(new Error('private handler detail'))
                : Effect.fail(
                    new OutboxClaimLostError({ code: 'outbox_claim_lost', reason: 'private handler detail' }),
                  );
            }
            return yield* Effect.void;
          }),
        );
        const result = yield* makeOutboxRuntime(repository)
          .runCycle({
            claimOwner: 'failure-runtime',
            compositionRevision,
            maxDeliveries: 2,
            registrations: [registration],
            subscriptions: [registration.descriptor],
          })
          .pipe(Effect.provideService(Clock.Clock, clock));
        expect(result).toMatchObject({ failed: 1, retried: 1, succeeded: 1 });
        expect(handled).toBe(outcome === 'decode' ? 1 : 2);
        const failureOffset = outcome === 'decode' ? 8000 : 9000;
        const retryOffset = failureOffset + 1000;
        const [failed] = yield* database.select().from(outboxDeliveries).where(eq(outboxDeliveries.status, 'pending'));
        expect(failed?.updatedAt.getTime()).toBe(now.getTime() + failureOffset);
        expect(failed?.availableAt.getTime()).toBe(now.getTime() + retryOffset);
        expect(
          Option.isNone(
            yield* repository.claimNext(
              [registration],
              'retry-too-soon',
              advanceDate(now, retryOffset - 1),
              compositionRevision,
            ),
          ),
        ).toBe(true);
        const retried = Option.getOrThrow(
          yield* repository.claimNext(
            [registration],
            'retry-boundary',
            advanceDate(now, retryOffset),
            compositionRevision,
          ),
        );
        expect(retried.attemptNumber).toBe(2);
        expect(yield* repository.fail(retried, 'safe terminal failure', advanceDate(now, 11_000))).toBe('dead');
        const attempts = yield* database
          .select()
          .from(outboxAttempts)
          .where(eq(outboxAttempts.outboxDeliveryId, retried.deliveryId))
          .orderBy(asc(outboxAttempts.startedAt));
        expect(attempts[0]?.startedAt.getTime()).toBe(now.getTime() + 8000);
        expect(attempts[0]?.finishedAt?.getTime()).toBe(now.getTime() + failureOffset);
        const expectedReasons = {
          declared: 'The Outbox Worker handler returned a declared failure',
          decode: 'The Outbox Message payload does not match its published schema',
          defect: 'The Outbox Worker handler failed unexpectedly',
        };
        expect(attempts[0]?.errorMessage).toBe(expectedReasons[outcome]);
        expect(attempts[1]?.finishedAt?.getTime()).toBe(now.getTime() + 11_000);
      }),
    );
  }

  suite.effect('refunds an interrupted payment claim for owner recovery', () =>
    Effect.gen(function* providerInterrupted() {
      const { adminDatabase, database, tenantId } = yield* tenantFixture;
      const { compositionRevision, now, registration, repository } = yield* matchedWorker(
        adminDatabase,
        database,
        tenantId,
        'payment.core.execute-gateway-operation',
        { consumerModuleKey: 'payment.core' },
      );
      const entered = yield* Deferred.make<null>();
      const worker = defineOutboxWorker(registration.descriptor, () =>
        Deferred.succeed(entered, null).pipe(Effect.andThen(Effect.never)),
      );
      const running = yield* makeOutboxRuntime(repository)
        .runCycle({
          claimOwner: 'old',
          compositionRevision,
          maxDeliveries: 1,
          now,
          registrations: [worker],
          subscriptions: [worker.descriptor],
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(running);
      const [row] = yield* database
        .select()
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.workerKey, registration.descriptor.workerKey));
      expect(row).toMatchObject({ attemptsCount: 0, claimedBy: null, status: 'pending' });
      const next = Option.getOrThrow(yield* repository.claimNext([registration], 'new', now, compositionRevision));
      expect(next.attemptNumber).toBe(1);
    }),
  );
  suite.effect('planned stop returns a hung claim immediately and rejects both stale finalizers', () =>
    Effect.gen(function* nativeClockRestart() {
      const { adminDatabase, configuration, database, tenantId } = yield* tenantFixture;
      const {
        claimFixture,
        compositionRevision,
        now,
        registration: descriptorWorker,
        repository,
      } = yield* matchedWorker(adminDatabase, database, tenantId, 'consumer.fixture.restart-clock');
      const clock = yield* TestClock.make();
      yield* clock.setTime(now.getTime());
      const entered = yield* Deferred.make<Parameters<typeof repository.complete>[0]>();
      const effects = new Set<string>();
      const handlerEntered = yield* Deferred.make<null>();
      const registration = defineOutboxWorker(descriptorWorker.descriptor, (_payload, context) =>
        Effect.gen(function* restartableHandler() {
          effects.add(context.deliveryId);
          const stale = yield* Deferred.await(entered);
          expect(context.claimId).not.toBe(stale.claimId);
          const finishedAt = yield* DateTime.nowAsDate;
          expect(Schema.is(OutboxClaimLostError)(yield* Effect.flip(repository.complete(stale, finishedAt)))).toBe(
            true,
          );
          expect(
            Schema.is(OutboxClaimLostError)(yield* Effect.flip(repository.fail(stale, 'stale failure', finishedAt))),
          ).toBe(true);
          const [owned] = yield* database
            .select()
            .from(outboxDeliveries)
            .where(eq(outboxDeliveries.outboxDeliveryId, context.deliveryId));
          expect(owned?.status).toBe('processing');
          expect(owned?.claimedBy).toBe(context.claimId);
          const [attempt] = yield* database
            .select()
            .from(outboxAttempts)
            .where(eq(outboxAttempts.outboxDeliveryId, context.deliveryId))
            .orderBy(asc(outboxAttempts.startedAt));
          expect(attempt).toBeDefined();
        }),
      );
      const interruptedRegistration = defineOutboxWorker(registration.descriptor, (_payload, context) =>
        Effect.gen(function* interruptedNativeHandler() {
          effects.add(context.deliveryId);
          yield* Deferred.succeed(handlerEntered, null);
          return yield* Effect.never;
        }),
      );
      const first = yield* Effect.scoped(
        Effect.gen(function* firstRuntimeScope() {
          const { executor } = yield* makeCoreDatabase(configuration.runtime, DATABASE_POOLS.worker);
          const originalRepository = makeOutboxRepository(executor, yield* SecureRandom.SecureRandom, claimFixture);
          const probeRepository = observeClaims(originalRepository, entered);
          const running = yield* makeOutboxRuntime(probeRepository)
            .runCycle({
              claimOwner: 'before-restart',
              compositionRevision,
              maxDeliveries: 1,
              registrations: [interruptedRegistration],
              subscriptions: [interruptedRegistration.descriptor],
            })
            .pipe(Effect.provideService(Clock.Clock, clock), Effect.forkChild);
          const claimed = yield* Deferred.await(entered);
          yield* Deferred.await(handlerEntered);
          yield* Fiber.interrupt(running);
          return claimed;
        }),
      );
      const [returned] = yield* database
        .select()
        .from(outboxDeliveries)
        .where(eq(outboxDeliveries.outboxDeliveryId, first.deliveryId));
      expect(returned).toMatchObject({ attemptsCount: 0, claimedBy: null, status: 'pending' });
      const { executor: restartedExecutor } = yield* makeCoreDatabase(configuration.runtime, DATABASE_POOLS.worker);
      const restarted = makeOutboxRepository(restartedExecutor, yield* SecureRandom.SecureRandom, claimFixture);
      const input = {
        claimOwner: 'after-restart',
        compositionRevision,
        maxDeliveries: 1,
        registrations: [registration],
        subscriptions: [registration.descriptor],
      };
      yield* clock.setTime(now.getTime() + 1);
      const result = yield* makeOutboxRuntime(restarted)
        .runCycle(input)
        .pipe(Effect.provideService(Clock.Clock, clock));
      expect(result.succeeded).toBe(1);
      expect(
        Schema.is(OutboxClaimLostError)(yield* Effect.flip(repository.complete(first, advanceDate(now, 1001)))),
      ).toBe(true);
      expect(
        Schema.is(OutboxClaimLostError)(
          yield* Effect.flip(repository.fail(first, 'stale failure', advanceDate(now, 1001))),
        ),
      ).toBe(true);
      const attempts = yield* database
        .select()
        .from(outboxAttempts)
        .where(eq(outboxAttempts.outboxDeliveryId, first.deliveryId))
        .orderBy(asc(outboxAttempts.startedAt));
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.finishedAt?.getTime()).toBe(now.getTime());
      expect(attempts[1]?.startedAt.getTime()).toBe(now.getTime() + 1);
      expect(attempts[1]?.finishedAt?.getTime()).toBe(now.getTime() + 1);
      expect(effects.size).toBe(1);
    }),
  );
});
