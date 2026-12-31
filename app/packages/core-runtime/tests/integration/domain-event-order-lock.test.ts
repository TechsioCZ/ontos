/**
 * One Tenant's Domain Events commit in sequence order, whoever writes them, and writing one never stalls an insert that
 * references the Tenant. Every proof runs two or more PostgreSQL sessions against the migrated Core schema.
 *
 * Both sides of the current rollout use the event-order trigger. Keep the pre-trigger Action and completion
 * footprints too: their explicit FOR UPDATE is exercised in every ordered pair and under forced contention.
 */
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { queueSourceWrite } from '../../src/actions/source-write-queue.ts';
import {
  RegisteredGatewayWorkloadSchema,
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '../../src/auth/system-principal-context-provenance.ts';
import { DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { actionInvocations, auditEvents, coreRelations, domainEvents, tenants } from '../../src/db/schema.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import { changeTenantModuleStateAction } from '../../src/modules/actions/change-tenant-module-state.action.ts';
import { lockTenantForModuleStateChange } from '../../src/modules/tenant-module-state-service.ts';
import { persistOutboxWorkerCompletion } from '../../src/outbox/completion-publication.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';

const PRODUCER = 'producer.fixture';
const SESSIONS = 8;

const fixture = Effect.gen(function* eventOrderFixture() {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'stabilization-1234-outbox-clock',
  });
  yield* isolated.migrateCoreSchema();
  const { executor: observer } = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
  const database = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(isolated.connections.runtime.connectionString, { maxConnections: SESSIONS }),
    coreRelations,
  );
  const crypto = yield* SecureRandom.SecureRandom;
  const tenantId = yield* crypto.uuidV4();
  yield* database
    .insert(tenants)
    .values({ defaultLocale: 'en', name: 'Event order', slug: `event-order-${tenantId}`, status: 'active', tenantId });
  const [source] = yield* database
    .insert(actionInvocations)
    .values({ actionKey: 'producer.fixture.change', requestHash: 'a'.repeat(64), status: 'succeeded', tenantId })
    .returning({ actionInvocationId: actionInvocations.actionInvocationId });
  const sourceActionInvocationId = Option.getOrThrow(Option.fromUndefinedOr(source)).actionInvocationId;

  const audit = (transaction: CoreTransaction) =>
    transaction.insert(auditEvents).values({
      auditProfile: 'standard',
      authMethod: 'system',
      eventType: 'fixture',
      outcome: 'succeeded',
      outcomeCode: 'fixture',
      outcomeStage: 'execution',
      tenantId,
    });
  /** An insert that references the Tenant and refuses to wait for it. */
  const insertWithinMoment = database.transaction((transaction) =>
    transaction.execute(sql`set local lock_timeout = '300ms'`, 'objects').pipe(Effect.andThen(audit(transaction))),
  );
  const lockTenant = (transaction: CoreTransaction, mode: 'no key update' | 'update') =>
    transaction.select({ tenantId: tenants.tenantId }).from(tenants).where(eq(tenants.tenantId, tenantId)).for(mode);
  const event = Effect.fn(function* insertEvent(transaction: CoreTransaction) {
    const [row] = yield* transaction
      .insert(domainEvents)
      .values({
        eventType: 'producer.fixture.changed',
        producerModuleKey: PRODUCER,
        subjectModuleKey: PRODUCER,
        subjectResourceId: 'fixture',
        subjectResourceType: 'fixture',
        tenantId,
      })
      .returning({ sequence: domainEvents.tenantSequenceNo });
    return Option.getOrThrow(Option.fromUndefinedOr(row)).sequence;
  });
  const completion = Effect.fn(function* publishCompletion(transaction: CoreTransaction) {
    const completionId = yield* crypto.uuidV4();
    yield* persistOutboxWorkerCompletion(transaction)({
      completionId,
      eventType: 'producer.fixture.completed',
      legalEntityId: null,
      occurredAt: yield* DateTime.nowAsDate,
      payloadJson: {},
      producerModuleKey: PRODUCER,
      sourceActionInvocationId,
      subjectModuleKey: PRODUCER,
      subjectResourceId: 'fixture',
      subjectResourceType: 'fixture',
      tenantId,
      topic: 'producer.fixture.completed',
    });
    const [row] = yield* transaction
      .select({ sequence: domainEvents.tenantSequenceNo })
      .from(domainEvents)
      .where(eq(domainEvents.domainEventId, completionId));
    return Option.getOrThrow(Option.fromUndefinedOr(row)).sequence;
  });

  const principalId = yield* crypto.uuidV4();
  const incarnation = yield* crypto.uuidV4();
  const runReference = yield* crypto.uuidV4();
  const delivery = trustVerifiedGatewayPrincipalContext(
    yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authContextRef: `job:source-import:run:${runReference}`,
      authMethod: 'system',
      principalId,
      tenantId,
    }),
    'a'.repeat(64),
    undefined,
    undefined,
    yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: runReference,
      bindingIncarnation: incarnation,
      declarationKey: `${PRODUCER}.change`,
      entrypointKey: `${PRODUCER}.change`,
      jobKey: 'source-import',
      legalEntityScope: 'optional',
      originalOwnerBindingIncarnation: incarnation,
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: incarnation,
      originalWorkloadKey: 'integration.source-admit',
      runReference,
      schemaVersion: '1',
      sourceAppId: 'source-app',
      sourceBuildMarker: 'source-build',
      sourceMode: 'admission',
      workloadKey: 'producer.source-write',
    }),
  );
  const sourceScope = preserveSystemPrincipalContextTrust(delivery, { ...delivery, correlationId: 'source-import' });

  /** Each writes one event and answers its sequence number. */
  const writers = {
    /** An owner Action: the write lock of recheckWrite, its evidence, then its event. */
    action: (transaction: CoreTransaction) =>
      lockTenant(transaction, 'no key update').pipe(
        Effect.andThen(audit(transaction)),
        Effect.andThen(event(transaction)),
      ),
    /** The Worker completion publisher itself. */
    completion,
    /** An accepted invitation, in this release and the previous one: the evidence and the event, no lock of its own. */
    invitation: (transaction: CoreTransaction) => audit(transaction).pipe(Effect.andThen(event(transaction))),
    /** System entrypoints bypass the tenant-scope recheckWrite. Use the actual lifecycle lock, not an upgrade. */
    lifecycle: (transaction: CoreTransaction) =>
      lockTenantForModuleStateChange(transaction, tenantId).pipe(
        Effect.andThen(audit(transaction)),
        Effect.andThen(event(transaction)),
      ),
    /** The pre-trigger Action. */
    previousAction: (transaction: CoreTransaction) =>
      lockTenant(transaction, 'no key update').pipe(
        Effect.andThen(audit(transaction)),
        Effect.andThen(lockTenant(transaction, 'update')),
        Effect.andThen(event(transaction)),
      ),
    /** An owner Action an import runs: its turn among the imports, then all an owner Action does. */
    sourceAction: (transaction: CoreTransaction) =>
      queueSourceWrite(transaction, sourceScope).pipe(
        Effect.orDie,
        Effect.andThen(lockTenant(transaction, 'no key update')),
        Effect.andThen(audit(transaction)),
        Effect.andThen(event(transaction)),
      ),
    /** The pre-trigger Worker completion. */
    previousCompletion: (transaction: CoreTransaction) =>
      lockTenant(transaction, 'update').pipe(Effect.andThen(event(transaction))),
  };

  /** Runs `body` in its own session and holds the transaction open after it until `release`. */
  const hold = Effect.fn(function* holdTransaction<Value, Failure>(
    body: (transaction: CoreTransaction) => Effect.Effect<Value, Failure>,
  ) {
    const started = yield* Deferred.make<number>();
    const written = yield* Deferred.make<null>();
    const release = yield* Deferred.make<null>();
    const fiber = yield* database
      .transaction((transaction) =>
        Effect.gen(function* heldTransaction() {
          const [session] = yield* transaction.execute<{ readonly pid: number }>(
            sql`select pg_backend_pid() as pid`,
            'objects',
          );
          yield* Deferred.succeed(started, Option.getOrThrow(Option.fromUndefinedOr(session)).pid);
          const value = yield* body(transaction);
          yield* Deferred.succeed(written, null);
          yield* Deferred.await(release);
          return value;
        }),
      )
      .pipe(Effect.forkScoped);
    yield* Effect.addFinalizer(() => Deferred.succeed(release, null));
    return {
      commit: Deferred.succeed(release, null).pipe(Effect.andThen(Fiber.join(fiber))),
      pid: yield* Deferred.await(started),
      written: Effect.raceFirst(Deferred.await(written), Fiber.join(fiber)),
    };
  });
  const awaitBlocked = Effect.fn(function* awaitBlocked(blocker: number, waiter: number) {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const [row] = yield* observer.execute<{ readonly blocked: boolean }>(
        sql`select ${blocker}::integer = any(pg_blocking_pids(${waiter}::integer)) as blocked`,
        'objects',
      );
      if (row?.blocked === true) {
        return;
      }
    }
    expect.fail('The second session never waited for the first');
  });
  expect(changeTenantModuleStateAction.descriptor.entrypoint.scope).toBe('system');
  return { awaitBlocked, database, event, hold, insertWithinMoment, lockTenant, observer, tenantId, writers };
});
type WriterKey = keyof Effect.Success<typeof fixture>['writers'];
const WRITERS: readonly WriterKey[] = [
  'action',
  'completion',
  'invitation',
  'lifecycle',
  'previousAction',
  'previousCompletion',
];

const nativeServices = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.layer(nativeServices, { excludeTestServices: true })('domain event order lock', (suite) => {
  suite.effect('commits every pair of writers, of this release and the previous one, in sequence order', () =>
    Effect.gen(function* everyPairInOrder() {
      const { awaitBlocked, hold, writers } = yield* fixture;
      const pairs = WRITERS.flatMap((first) => WRITERS.map((second) => [first, second] as const));
      yield* Effect.forEach(
        pairs,
        Effect.fn(function* onePair([firstKey, secondKey]) {
          const first = yield* hold(writers[firstKey]);
          yield* first.written;
          const second = yield* hold(writers[secondKey]);
          yield* awaitBlocked(first.pid, second.pid);
          const firstSequence = yield* first.commit;
          yield* second.written;
          const secondSequence = yield* second.commit;
          expect({ firstKey, inOrder: firstSequence < secondSequence, secondKey }).toEqual({
            firstKey,
            inOrder: true,
            secondKey,
          });
        }, Effect.scoped),
        { concurrency: 1, discard: true },
      );
    }),
  );

  suite.effect(
    'a completion that meets a lifecycle change waits for the Tenant row, never holding the order lock',
    () =>
      Effect.gen(function* completionMeetsLifecycle() {
        const { awaitBlocked, event, hold, lockTenant, observer, writers } = yield* fixture;
        const writeEvent = yield* Deferred.make<null>();
        const locked = yield* Deferred.make<null>();
        const lifecycle = yield* hold((transaction) =>
          lockTenant(transaction, 'update').pipe(
            Effect.andThen(Deferred.succeed(locked, null)),
            Effect.andThen(Deferred.await(writeEvent)),
            Effect.andThen(event(transaction)),
          ),
        );
        yield* Deferred.await(locked);
        const completion = yield* hold(writers.completion);
        yield* awaitBlocked(lifecycle.pid, completion.pid);
        const [held] = yield* observer.execute<{ readonly advisory: number }>(
          sql`select count(*)::integer as advisory from pg_locks where locktype = 'advisory' and pid = ${completion.pid}::integer`,
          'objects',
        );
        expect(held?.advisory).toBe(0);
        // With the opposite lock order the lifecycle change would now wait for the completion that waits for it.
        yield* Deferred.succeed(writeEvent, null);
        yield* lifecycle.written;
        const lifecycleSequence = yield* lifecycle.commit;
        expect(lifecycleSequence < (yield* completion.commit)).toBe(true);
      }),
  );

  suite.effect('a customer write waits for one import write, however many imports came before it', () =>
    Effect.gen(function* customerAmongImports() {
      const { awaitBlocked, hold, writers } = yield* fixture;
      const running = yield* hold(writers.sourceAction);
      yield* running.written;
      const second = yield* hold(writers.sourceAction);
      yield* awaitBlocked(running.pid, second.pid);
      const third = yield* hold(writers.sourceAction);
      yield* awaitBlocked(running.pid, third.pid);
      const customer = yield* hold(writers.action);
      yield* awaitBlocked(running.pid, customer.pid);
      const runningSequence = yield* running.commit;
      // Next is the customer, who came last; the import whose turn it is waits for the row behind the customer.
      yield* customer.written;
      yield* awaitBlocked(customer.pid, second.pid);
      const customerSequence = yield* customer.commit;
      yield* second.written;
      const secondSequence = yield* second.commit;
      yield* third.written;
      const thirdSequence = yield* third.commit;
      expect([customerSequence, secondSequence, thirdSequence].map((sequence) => sequence - runningSequence)).toEqual([
        1n,
        2n,
        3n,
      ]);
    }),
  );

  suite.effect('imports and customers that write at once all commit', () =>
    Effect.gen(function* mixedImportsAndCustomers() {
      const { database, writers } = yield* fixture;
      const work = Array.from({ length: SESSIONS * 20 }, (_value, index) =>
        index % 4 === 0 ? writers.action : writers.sourceAction,
      );
      const sequences = yield* Effect.forEach(work, (writer) => database.transaction(writer), {
        concurrency: SESSIONS,
      });
      expect(new Set(sequences).size).toBe(work.length);
    }),
  );

  suite.effect('an insert that references the Tenant commits beside an uncommitted event', () =>
    Effect.gen(function* insertBesideEvent() {
      const { hold, insertWithinMoment, writers } = yield* fixture;
      const insertBeside = (writer: WriterKey) =>
        Effect.gen(function* besideOneWriter() {
          const held = yield* hold(writers[writer]);
          yield* held.written;
          const insert = yield* Effect.exit(insertWithinMoment);
          yield* held.commit;
          return Exit.isSuccess(insert);
        }).pipe(Effect.scoped);
      expect({
        action: yield* insertBeside('action'),
        completion: yield* insertBeside('completion'),
        invitation: yield* insertBeside('invitation'),
        previousAction: yield* insertBeside('previousAction'),
        previousCompletion: yield* insertBeside('previousCompletion'),
      }).toEqual({
        action: true,
        completion: true,
        invitation: true,
        previousAction: false,
        previousCompletion: false,
      });
    }),
  );

  suite.effect('no event appears behind one a reader already saw, and no mix of writers deadlocks', () =>
    Effect.gen(function* mixedWritersUnderAReader() {
      const { awaitBlocked, database, hold, observer, tenantId, writers } = yield* fixture;
      const rounds = 20;
      const done = yield* Deferred.make<null>();
      const reader = yield* Effect.gen(function* readForward() {
        let seen = 0;
        let highest = 0n;
        let late = 0;
        let finished = false;
        while (!finished) {
          // Read once more after the last commit.
          finished = yield* Deferred.isDone(done);
          const [row] = yield* observer.execute<{
            readonly behind: number;
            readonly highest: string;
            readonly total: number;
          }>(
            sql`select count(*)::integer as total, coalesce(max(tenant_sequence_no), 0)::text as highest,
              (count(*) filter (where tenant_sequence_no <= ${highest.toString()}::bigint))::integer as behind
              from core.domain_events where tenant_id = ${tenantId}::uuid`,
            'objects',
          );
          const read = Option.getOrThrow(Option.fromUndefinedOr(row));
          late += read.behind - seen;
          seen = read.total;
          highest = BigInt(read.highest);
        }
        return { late, seen };
      }).pipe(Effect.forkScoped);
      // Race the deployed writers freely, including the old direct FOR UPDATE completion. Neither side
      // of this rollout upgrades a Tenant row lock to order events.
      const direct = WRITERS.filter((key) => key !== 'previousAction');
      const work = Array.from(
        { length: SESSIONS * rounds },
        (_value, index) => direct[index % direct.length] ?? 'action',
      );
      yield* Effect.forEach(work, (writer) => database.transaction(writers[writer]), {
        concurrency: SESSIONS,
        discard: true,
      });
      // Exercise the historical upgrade with all eight sessions and the same reader. Force the three-way
      // contention on every round: the invitation holds KEY SHARE, the old Action holds NO KEY UPDATE
      // and waits for UPDATE, and a new Action queues behind it. The event lock must not invert that order.
      const contend = Effect.fn(function* contendWithUpgrade() {
        const invitation = yield* hold(writers.invitation);
        yield* invitation.written;
        const upgrading = yield* hold(writers.previousAction);
        yield* awaitBlocked(invitation.pid, upgrading.pid);
        const queued = yield* hold(writers.action);
        yield* awaitBlocked(upgrading.pid, queued.pid);
        const others = yield* Effect.forEach(direct, (key) => hold(writers[key]), { concurrency: 1 });
        expect(others.length + 3).toBe(SESSIONS);
        const [first, second, third] = yield* Effect.all(
          [invitation.commit, upgrading.commit, queued.commit, ...others.map((other) => other.commit)] as const,
          { concurrency: SESSIONS },
        );
        expect(first < second && second < third).toBe(true);
      }, Effect.scoped);
      yield* Effect.forEach(Array.from({ length: rounds }), () => contend(), { concurrency: 1, discard: true });
      yield* Deferred.succeed(done, null);
      expect(yield* Fiber.join(reader)).toEqual({ late: 0, seen: SESSIONS * rounds * 2 });
    }),
  );
});
