import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Clock, Context, DateTime, Effect, Exit, Fiber, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { PersistenceFailure } from '../../src/database/persistence-failure.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineOutboxWorker } from '../../src/outbox/definition.ts';
import { OutboxDueBoard, outboxDueBoardLayer } from '../../src/outbox/due-board.ts';
import type { OutboxDueBoardService, WatchedOutboxWorker } from '../../src/outbox/due-board.ts';
import { runOutboxPollingLoop } from '../../src/outbox/poller.ts';
import type { OutboxCycleRunner } from '../../src/outbox/poller.ts';
import { makeOutboxRepository } from '../../src/outbox/repository.ts';
import { makeTestDatabase } from '../support/database.ts';
import { makeNativeOutboxWorkerFixture } from '../support/outbox-worker-native-fixture.ts';

const workerOf = (moduleKey: string) =>
  defineOutboxWorker(
    {
      consumerModuleKey: moduleKey,
      entrypoint: defineTenantModuleEntrypoint({
        access: 'background',
        authorization: { kind: 'owner_local_background' },
        entrypointKey: `${moduleKey}.worker`,
        moduleKey,
        role: 'worker',
      }),
      leaseDurationMs: 30_000,
      payloadSchema: Schema.Struct({ value: Schema.Literal('expected') }),
      producerModuleKey: 'producer.core',
      retryPolicy: { initialBackoffMs: 1000, maxAttempts: 5, maxBackoffMs: 60_000, multiplier: 2 },
      topic: 'producer.core.message-created',
      workerKey: `${moduleKey}.worker`,
    },
    () => Effect.void,
  );

const idle = {
  claimed: 0,
  dead: 0,
  deliveriesCreated: 0,
  failed: 0,
  messagesMatched: 0,
  retried: 0,
  succeeded: 0,
} as const;

const LOOPS = 14;
const workers = Array.from({ length: LOOPS }, (_, index) => workerOf(`consumer.number-${index}`));
type Worker = (typeof workers)[number];
const watch = (registration: Worker): readonly WatchedOutboxWorker[] => [{ claimable: sql`true`, registration }];
const testBoard = Layer.build(outboxDueBoardLayer(1000)).pipe(
  Effect.map((context) => context.pipe(Context.get(OutboxDueBoard), Option.getOrThrow)),
);

/** Starts every loop at its own phase; a poll the board sends on takes its work once, as the claim itself decides. */
const hostedLoops = Effect.fnUntraced(function* hostedLoops(
  board: OutboxDueBoardService,
  read: Parameters<OutboxDueBoardService['anyDue']>[1],
  take: (worker: Worker, now: number) => boolean,
) {
  const startLoop = (worker: Worker, index: number) => {
    const runCycle: OutboxCycleRunner<Worker, never> = () =>
      Effect.gen(function* boardCycle() {
        const taken = (yield* board.anyDue(watch(worker), read)) && take(worker, yield* Clock.currentTimeMillis);
        return taken ? { ...idle, claimed: 1, succeeded: 1 } : idle;
      });
    return runOutboxPollingLoop(
      {
        admitComposition: Effect.succeed('a'.repeat(64)),
        config: { claimOwner: `consumer-${index}:test`, maxDeliveries: 10, pollIntervalMs: 1000 },
        registrations: [worker],
        subscriptions: [worker.descriptor],
      },
      runCycle,
    ).pipe(Effect.delay(index * 137), Effect.forkChild);
  };
  return yield* Effect.forEach(workers, startLoop, { concurrency: 1 });
});

it.effect('idle loops of one host share at most one statement a second, whatever phase they started in', () =>
  Effect.gen(function* sharedIdleAnswer() {
    const board = yield* testBoard;
    let reads = 0;
    const fibers = yield* hostedLoops(
      board,
      () =>
        Effect.sync(() => {
          reads += 1;
          return new Set<string>();
        }),
      () => false,
    );
    yield* TestClock.adjust('5 seconds');
    reads = 0;
    yield* TestClock.adjust('60 seconds');
    yield* Fiber.interruptAll(fibers);
    // Each loop polls every two seconds: 14 loops asking for themselves would be 420 statements.
    expect(reads).toBeGreaterThanOrEqual(30);
    expect(reads).toBeLessThanOrEqual(60);
  }),
);

it.effect('work of any loop is found no later than the two-second idle cap after it becomes due', () =>
  Effect.gen(function* boundedLatency() {
    const board = yield* testBoard;
    const due = new Map<string, number>();
    const waits: number[] = [];
    const fibers = yield* hostedLoops(
      board,
      () => Effect.sync(() => new Set(due.keys())),
      ({ descriptor }, now) => {
        const dueAt = due.get(descriptor.workerKey);
        if (dueAt === undefined) {
          return false;
        }
        waits.push(now - dueAt);
        return due.delete(descriptor.workerKey);
      },
    );
    yield* TestClock.adjust('5 seconds');
    for (const [index, worker] of workers.entries()) {
      yield* TestClock.adjust(`${311 + index * 73} millis`);
      due.set(worker.descriptor.workerKey, yield* Clock.currentTimeMillis);
    }
    yield* TestClock.adjust('5 seconds');
    yield* Fiber.interruptAll(fibers);
    expect(waits).toHaveLength(LOOPS);
    expect(Math.max(...waits)).toBeLessThanOrEqual(2000);
  }),
);

it.effect('loops that asked together share one failure, and the next slot asks again', () =>
  Effect.gen(function* sharedFailure() {
    const board = yield* testBoard;
    let reads = 0;
    const read = () =>
      Effect.sleep('300 millis').pipe(
        Effect.andThen(
          Effect.suspend(() => {
            reads += 1;
            return reads === 1
              ? Effect.fail(new PersistenceFailure({ cause: 'controlled', reason: 'controlled test failure' }))
              : Effect.succeed(new Set(['consumer.number-1.worker']));
          }),
        ),
      );
    const [first, second] = [watch(workerOf('consumer.number-0')), watch(workerOf('consumer.number-1'))];
    // Both workers are known to the board before it answers, so its one statement covers them.
    const both = [...first, ...second];
    const asked = yield* Effect.all([Effect.exit(board.anyDue(both, read)), Effect.exit(board.anyDue(second, read))], {
      concurrency: 2,
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust('300 millis');
    expect((yield* Fiber.join(asked)).every(Exit.isFailure)).toBe(true);
    expect(reads).toBe(1);

    yield* TestClock.adjust('1 second');
    const next = yield* Effect.all([board.anyDue(first, read), board.anyDue(second, read)], { concurrency: 2 }).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust('300 millis');
    expect(yield* Fiber.join(next)).toEqual([false, true]);
    expect(reads).toBe(2);
  }),
);

it.effect('asks again after the clock was set back instead of keeping the later answer', () =>
  Effect.gen(function* clockSetBack() {
    const board = yield* testBoard;
    const worker = workerOf('consumer.number-0');
    let reads = 0;
    const ask = board.anyDue(watch(worker), () =>
      Effect.sync(() => {
        reads += 1;
        return new Set(reads === 1 ? [] : [worker.descriptor.workerKey]);
      }),
    );
    yield* TestClock.setTime(3_600_000);
    expect(yield* ask).toBe(false);
    yield* TestClock.setTime(1000);
    expect(yield* ask).toBe(true);
  }),
);

it.layer(NodeCrypto.layer)('outbox repository under a host board', (suite) => {
  suite.effect('one statement answers the idle claims of every owner; only the owner with work probes for itself', () =>
    Effect.gen(function* repositorySharesTheAnswer() {
      const owners = [workerOf('consumer.first'), workerOf('consumer.second')] as const;
      const fixture = makeNativeOutboxWorkerFixture(owners);
      const statements: { readonly params: readonly unknown[]; readonly sql: string }[] = [];
      let dueRows: readonly object[] = [];
      const database = yield* makeTestDatabase((statement, params) =>
        Effect.sync(() => {
          statements.push({ params, sql: statement });
          return statement.includes('::text from') ? [] : dueRows;
        }),
      );
      const repository = makeOutboxRepository(database, yield* SecureRandom.SecureRandom);
      const board = yield* testBoard;
      const claim = (owner: (typeof owners)[number]) =>
        fixture
          .bind(
            [owner],
            repository.claimNext([owner], 'board:test', DateTime.toDateUtc(DateTime.makeUnsafe(0)), fixture.revision),
          )
          .pipe(Effect.provideService(OutboxDueBoard, Option.some(board)));

      // The board learns each owner from its first poll; from the next slot on one statement covers both.
      yield* Effect.forEach(owners, claim, { concurrency: 1 });
      yield* TestClock.adjust('1 second');
      statements.length = 0;
      expect((yield* Effect.forEach(owners, claim, { concurrency: 1 })).every(Option.isNone)).toBe(true);
      expect(statements).toHaveLength(1);
      expect(statements[0]?.params).toEqual(
        expect.arrayContaining(['consumer.first.worker', 'consumer.second.worker']),
      );
      expect(statements[0]?.sql).not.toContain('for update');

      yield* TestClock.adjust('1 second');
      statements.length = 0;
      dueRows = [{ workerKey: 'consumer.second.worker' }];
      yield* Effect.forEach(owners, claim, { concurrency: 1 });
      expect(statements).toHaveLength(2);
      expect(statements[1]?.params).toContain('consumer.second.worker');
      expect(statements[1]?.params).not.toContain('consumer.first.worker');
    }),
  );
});
