import { Clock, DateTime, Deferred, Effect, Fiber, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { TestClock } from 'effect/testing';

import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { ActiveApplicationCompositionUnavailableError } from '../../src/modules/active-application-composition-errors.ts';
import { defineOutboxWorker } from '../../src/outbox/definition.ts';
import { PersistenceFailure } from '../../src/database/persistence-failure.ts';
import { OutboxPollerConfigError } from '../../src/outbox/errors.ts';
import { parseOutboxPollingConfig, repeatWithIdleBackoff, runOutboxPollingLoop } from '../../src/outbox/poller.ts';
import type { OutboxCycleRunner } from '../../src/outbox/poller.ts';
import type { OutboxClaim, OutboxRepositoryService } from '../../src/outbox/repository.ts';
import { makeOutboxRuntime, OutboxRuntime } from '../../src/outbox/runtime.ts';

const registration = defineOutboxWorker(
  {
    consumerModuleKey: 'consumer',
    entrypoint: defineTenantModuleEntrypoint({
      access: 'background',
      authorization: { kind: 'owner_local_background' },
      entrypointKey: 'consumer.logger',
      moduleKey: 'consumer',
      role: 'worker',
    }),
    leaseDurationMs: 30_000,
    payloadSchema: Schema.Struct({
      messageKey: Schema.String.pipe(Schema.brand('MessageKey')),
    }),
    producerModuleKey: 'producer',
    retryPolicy: {
      initialBackoffMs: 1000,
      maxAttempts: 5,
      maxBackoffMs: 60_000,
      multiplier: 2,
    },
    topic: 'producer.message-created',
    workerKey: 'consumer.logger',
  },
  () => Effect.void,
);

const emptyResult = {
  claimed: 0,
  dead: 0,
  deliveriesCreated: 0,
  failed: 0,
  messagesMatched: 0,
  retried: 0,
  succeeded: 0,
} as const;

it.effect('uses safe one-second defaults and accepts bounded scalar overrides', () =>
  Effect.gen(function* validPollingConfiguration() {
    expect(
      yield* parseOutboxPollingConfig({
        claimOwnerPrefixes: ['consumer'],
        defaultProcessIdentity: '41:7',
        environment: {},
      }),
    ).toEqual([
      {
        claimOwner: 'consumer:41:7',
        maxDeliveries: 100,
        pollIntervalMs: 1000,
      },
    ]);

    expect(
      yield* parseOutboxPollingConfig({
        claimOwnerPrefixes: ['consumer'],
        defaultProcessIdentity: '41:7',
        environment: {
          OUTBOX_WORKER_MAX_DELIVERIES: '25',
          OUTBOX_WORKER_POLL_INTERVAL_MS: '250',
          OUTBOX_WORKER_PROCESS_IDENTITY: 'stage-host-a',
        },
      }),
    ).toEqual([
      {
        claimOwner: 'consumer:stage-host-a',
        maxDeliveries: 25,
        pollIntervalMs: 250,
      },
    ]);
  }),
);

it.effect('a process identity override keeps a distinct claim owner for every hosted loop', () =>
  Effect.gen(function* distinctClaimOwners() {
    const configs = yield* parseOutboxPollingConfig({
      claimOwnerPrefixes: ['billing-outbox-worker', 'ledger-outbox-worker'],
      defaultProcessIdentity: '41:7',
      environment: { OUTBOX_WORKER_PROCESS_IDENTITY: 'stage-host-a' },
    });
    expect(configs.map(({ claimOwner }) => claimOwner)).toEqual([
      'billing-outbox-worker:stage-host-a',
      'ledger-outbox-worker:stage-host-a',
    ]);
  }),
);

it.effect('rejects invalid polling values instead of falling back to a busy loop', () =>
  Effect.gen(function* invalidPollingConfiguration() {
    const error = yield* Effect.flip(
      parseOutboxPollingConfig({
        claimOwnerPrefixes: ['consumer'],
        defaultProcessIdentity: '41:7',
        environment: { OUTBOX_WORKER_POLL_INTERVAL_MS: '0' },
      }),
    );
    expect(Schema.is(OutboxPollerConfigError)(error)).toBe(true);
  }),
);

it.effect('rejects an empty host and a claim owner prefix hosted twice', () =>
  Effect.gen(function* invalidHostedLoops() {
    for (const claimOwnerPrefixes of [[], ['consumer', 'consumer'], ['']]) {
      const error = yield* Effect.flip(
        parseOutboxPollingConfig({ claimOwnerPrefixes, defaultProcessIdentity: '41:7', environment: {} }),
      );
      expect(Schema.is(OutboxPollerConfigError)(error)).toBe(true);
    }
  }),
);

it.effect('runs immediately, survives a typed cycle failure, and continues polling', () =>
  Effect.gen(function* pollingContinuesAfterFailure() {
    let calls = 0;
    const healthTransitions: string[] = [];
    const runCycle: OutboxCycleRunner<typeof registration, never> = () =>
      Effect.suspend(() => {
        calls += 1;
        return calls === 1
          ? Effect.fail(
              new PersistenceFailure({
                cause: 'controlled driver failure',
                reason: 'controlled test failure',
              }),
            )
          : Effect.succeed(emptyResult);
      });
    const running = yield* runOutboxPollingLoop(
      {
        admitComposition: Effect.succeed('a'.repeat(64)),
        config: {
          claimOwner: 'consumer:test',
          maxDeliveries: 10,
          pollIntervalMs: 10,
        },
        health: {
          cycleFailed: Effect.sync(() => healthTransitions.push('failed')),
          cycleSucceeded: Effect.sync(() => healthTransitions.push('ready')),
        },
        registrations: [registration],
        subscriptions: [registration.descriptor],
      },
      runCycle,
    ).pipe(Effect.forkChild);

    yield* TestClock.adjust('30 millis');
    yield* Fiber.interrupt(running);
    expect(calls, 'polling loop did not continue').toBe(3);
    expect(healthTransitions).toEqual(['failed', 'ready', 'ready']);
  }).pipe(Effect.scoped),
);

it.effect('admits every new cycle while preserving the revision already supplied to an earlier cycle', () =>
  Effect.gen(function* renewedCycleAdmission() {
    const firstCycle = yield* Deferred.make<null>();
    const cycleInputs: { readonly compositionRevision: string }[] = [];
    let admissions = 0;
    let activeRevision = 'a'.repeat(64);
    const runCycle: OutboxCycleRunner<typeof registration, never> = (input) =>
      Effect.sync(() => {
        cycleInputs.push(input);
        return emptyResult;
      }).pipe(Effect.tap(() => Deferred.succeed(firstCycle, null)));
    const running = yield* runOutboxPollingLoop(
      {
        admitComposition: Effect.sync(() => {
          admissions += 1;
          return activeRevision;
        }),
        config: { claimOwner: 'consumer:test', maxDeliveries: 10, pollIntervalMs: 10 },
        registrations: [registration],
        subscriptions: [registration.descriptor],
      },
      runCycle,
    ).pipe(Effect.forkChild);

    yield* Deferred.await(firstCycle);
    activeRevision = 'b'.repeat(64);
    yield* TestClock.adjust('30 millis');
    yield* Fiber.interrupt(running);

    expect(admissions).toBe(3);
    expect(cycleInputs.map(({ compositionRevision }) => compositionRevision)).toEqual([
      'a'.repeat(64),
      'b'.repeat(64),
      'b'.repeat(64),
    ]);
  }),
);

it.effect('does not claim during unavailable admission and marks the next admitted cycle healthy', () =>
  Effect.gen(function* noClaimBeforeAdmission() {
    let admissions = 0;
    let cycles = 0;
    const healthTransitions: string[] = [];
    const runCycle: OutboxCycleRunner<typeof registration, never> = ({ compositionRevision }) =>
      Effect.sync(() => {
        expect(compositionRevision).toBe('a'.repeat(64));
        cycles += 1;
        return emptyResult;
      });
    const running = yield* runOutboxPollingLoop(
      {
        admitComposition: Effect.suspend(() => {
          admissions += 1;
          return admissions === 1
            ? Effect.fail(
                new ActiveApplicationCompositionUnavailableError({ reason: 'controlled unavailable authority' }),
              )
            : Effect.succeed('a'.repeat(64));
        }),
        admitted: (revision) => Effect.sync(() => healthTransitions.push(`admitted:${revision.slice(0, 1)}`)),
        config: { claimOwner: 'consumer:test', maxDeliveries: 10, pollIntervalMs: 10 },
        health: {
          cycleFailed: Effect.sync(() => healthTransitions.push('failed')),
          cycleSucceeded: Effect.sync(() => healthTransitions.push('ready')),
        },
        registrations: [registration],
        subscriptions: [registration.descriptor],
      },
      runCycle,
    ).pipe(Effect.forkChild);

    yield* TestClock.adjust('30 millis');
    yield* Fiber.interrupt(running);

    expect(admissions).toBe(3);
    expect(cycles).toBe(2);
    // Only a successful cycle reports its revision, after health records the success.
    expect(healthTransitions).toEqual(['failed', 'ready', 'admitted:a', 'ready', 'admitted:a']);
  }),
);

it.effect('the default poller preserves operation time across a slow sequential production runtime cycle', () =>
  Effect.gen(function* defaultPollerOperationTimes() {
    const start = (yield* DateTime.nowAsDate).getTime();
    const claimedAt: number[] = [];
    const completedAt: number[] = [];
    const done = yield* Deferred.make<null>();
    let remaining = 2;
    const clockWorker = defineOutboxWorker(registration.descriptor, () => TestClock.adjust('8 seconds'));
    const repository: OutboxRepositoryService = {
      checkClaim: () => Effect.void,
      claimNext: (_registrations, _owner, now) =>
        Effect.sync(() => {
          if (remaining === 0) {
            return Option.none();
          }
          remaining -= 1;
          claimedAt.push(now.getTime() - start);
          const claim: OutboxClaim = {
            attemptId: `attempt-${remaining}`,
            attemptNumber: 1,
            claimId: `runtime:${remaining}`,
            consumerModuleKey: 'consumer',
            deliveryId: `delivery-${remaining}`,
            domainEventId: `event-${remaining}`,
            messageId: `message-${remaining}`,
            payloadJson: { messageKey: `message-${remaining}` },
            producerModuleKey: 'producer',
            retryPolicy: registration.descriptor.retryPolicy,
            tenantId: 'tenant-1',
            tenantSequenceNo: BigInt(2 - remaining),
            topic: 'producer.message-created',
            workerKey: 'consumer.logger',
          };
          return Option.some(claim);
        }),
      complete: (_claim, now) =>
        Effect.sync(() => completedAt.push(now.getTime() - start)).pipe(
          Effect.andThen(() => (completedAt.length === 2 ? Deferred.succeed(done, null) : Effect.void)),
          Effect.asVoid,
        ),
      fail: () => Effect.die(new Error('Unexpected failure in successful polling test')),
      matchUnmatched: () => Effect.die(new Error('Owner polling must not match global messages')),
      renew: () => Effect.die(new Error('A worker that declares no maxClaimDurationMs is never renewed')),
    };
    const running = yield* runOutboxPollingLoop({
      admitComposition: Effect.succeed('a'.repeat(64)),
      config: { claimOwner: 'consumer:clock', maxDeliveries: 2, pollIntervalMs: 1000 },
      registrations: [clockWorker],
      subscriptions: [clockWorker.descriptor],
    }).pipe(Effect.provideService(OutboxRuntime, makeOutboxRuntime(repository)), Effect.forkChild);
    yield* Deferred.await(done);
    yield* Fiber.interrupt(running);
    expect(claimedAt).toEqual([0, 8000]);
    expect(completedAt).toEqual([8000, 16_000]);
  }),
);

/** The poll instants (TestClock milliseconds) of one loop whose `found` decides, per call, whether it found work. */
const pollInstants = (found: (call: number) => boolean, intervalMs: number) =>
  Effect.gen(function* recordPolls() {
    const start = yield* Clock.currentTimeMillis;
    const instants: number[] = [];
    const fiber = yield* repeatWithIdleBackoff(
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          instants.push(now - start);
          return found(instants.length);
        }),
      ),
      intervalMs,
    ).pipe(Effect.forkChild);
    return { fiber, instants };
  });

it.effect('an idle loop backs off to the cap and stays there', () =>
  Effect.gen(function* idleBackoff() {
    const { fiber, instants } = yield* pollInstants(() => false, 100);
    yield* TestClock.adjust('1100 millis');
    yield* Fiber.interrupt(fiber);
    expect(instants).toEqual([0, 100, 300, 500, 700, 900, 1100]);
  }),
);

it.effect('found work makes the next poll immediate and resets the idle wait', () =>
  Effect.gen(function* workResets() {
    // Idle three times, then two polls that find work, then idle again.
    const { fiber, instants } = yield* pollInstants((call) => call === 4 || call === 5, 100);
    yield* TestClock.adjust('1000 millis');
    yield* Fiber.interrupt(fiber);
    expect(instants).toEqual([0, 100, 300, 500, 500, 500, 600, 800, 1000]);
  }),
);

it.effect("a draining loop does not delay another loop's idle polling", () =>
  Effect.gen(function* noStarvation() {
    const busy = yield* pollInstants((call) => call <= 3, 100);
    const idle = yield* pollInstants(() => false, 100);
    yield* TestClock.adjust('500 millis');
    yield* Fiber.interrupt(busy.fiber);
    yield* Fiber.interrupt(idle.fiber);
    // The busy loop drained its three polls that found work and then backed off on its own schedule.
    expect(busy.instants.length).toBeGreaterThanOrEqual(5);
    expect(idle.instants).toEqual([0, 100, 300, 500]);
  }),
);

it.effect('a cycle that claimed work is followed at once; a failed cycle backs off like an idle one', () =>
  Effect.gen(function* cycleActivity() {
    const start = yield* Clock.currentTimeMillis;
    const instants: number[] = [];
    const outcomes = ['claimed', 'empty', 'failed', 'claimed', 'empty'] as const;
    const runCycle: OutboxCycleRunner<typeof registration, never> = () =>
      Effect.gen(function* recordCycle() {
        instants.push((yield* Clock.currentTimeMillis) - start);
        const outcome = outcomes[instants.length - 1] ?? 'empty';
        if (outcome === 'failed') {
          return yield* new PersistenceFailure({ cause: 'controlled', reason: 'controlled test failure' });
        }
        return outcome === 'claimed' ? { ...emptyResult, claimed: 1, succeeded: 1 } : emptyResult;
      });
    const running = yield* runOutboxPollingLoop(
      {
        admitComposition: Effect.succeed('a'.repeat(64)),
        config: { claimOwner: 'consumer:test', maxDeliveries: 10, pollIntervalMs: 10 },
        registrations: [registration],
        subscriptions: [registration.descriptor],
      },
      runCycle,
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust('100 millis');
    yield* Fiber.interrupt(running);
    // claimed@0 → at once; empty@0 → 10; failed@10 → 20; claimed@30 → at once; empty@30 → 10; then 20 apart.
    expect(instants).toEqual([0, 0, 10, 30, 30, 40, 60, 80, 100]);
  }),
);

it.effect('a cycle whose every claimed delivery failed waits at least one interval; one with a success does not', () =>
  Effect.gen(function* failingCyclePacing() {
    const start = yield* Clock.currentTimeMillis;
    const instants: number[] = [];
    const failedOnly = { ...emptyResult, claimed: 1, failed: 1, retried: 1 };
    const mixed = { ...emptyResult, claimed: 2, failed: 1, retried: 1, succeeded: 1 };
    // A zero initial retry backoff makes the failed delivery due again at once: only the poller paces it.
    const outcomes = [failedOnly, failedOnly, failedOnly, mixed, emptyResult];
    const runCycle: OutboxCycleRunner<typeof registration, never> = () =>
      Effect.gen(function* recordCycle() {
        instants.push((yield* Clock.currentTimeMillis) - start);
        return outcomes[instants.length - 1] ?? failedOnly;
      });
    const running = yield* runOutboxPollingLoop(
      {
        admitComposition: Effect.succeed('a'.repeat(64)),
        config: { claimOwner: 'consumer:test', maxDeliveries: 10, pollIntervalMs: 10 },
        registrations: [registration],
        subscriptions: [registration.descriptor],
      },
      runCycle,
    ).pipe(Effect.forkChild);
    yield* TestClock.adjust('50 millis');
    yield* Fiber.interrupt(running);
    // failed@0 → 10; failed@10 → 20; failed@30 → 20; mixed@50 → at once; empty@50 → 10.
    expect(instants).toEqual([0, 10, 30, 50, 50]);
  }),
);
