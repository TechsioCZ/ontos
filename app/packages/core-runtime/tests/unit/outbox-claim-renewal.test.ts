import { Deferred, Effect, Exit, Fiber, Option, Ref, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { PersistenceFailure } from '../../src/database/persistence-failure.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineOutboxWorker } from '../../src/outbox/definition.ts';
import { OutboxClaimLostError } from '../../src/outbox/errors.ts';
import { OutboxStopping } from '../../src/outbox/interruption.ts';
import type { OutboxClaim, OutboxRepositoryService } from '../../src/outbox/repository.ts';
import { makeOutboxRuntime } from '../../src/outbox/runtime.ts';

const LEASE_MS = 30_000;
/** Longer than three leases, and no whole number of renewals, so the last renewal is cut to it. */
const MAX_CLAIM_MS = 95_000;
const renewed = { maxClaimDurationMs: MAX_CLAIM_MS } as const;
const revision = 'a'.repeat(64);
const retryPolicy = { initialBackoffMs: 0, maxAttempts: 5, maxBackoffMs: 0, multiplier: 1 } as const;

class HandlerFailure extends Schema.TaggedError<HandlerFailure>()('HandlerFailure', {}) {}

const worker = (handler: Effect.Effect<void, HandlerFailure>, renewal: { readonly maxClaimDurationMs?: number }) =>
  defineOutboxWorker(
    {
      consumerModuleKey: 'consumer',
      entrypoint: defineTenantModuleEntrypoint({
        access: 'background',
        authorization: { kind: 'owner_local_background' },
        entrypointKey: 'consumer.logger',
        moduleKey: 'consumer',
        role: 'worker',
      }),
      leaseDurationMs: LEASE_MS,
      ...renewal,
      payloadSchema: Schema.Struct({}),
      producerModuleKey: 'producer',
      retryPolicy,
      topic: 'producer.message-created',
      workerKey: 'consumer.logger',
    },
    () => handler,
  );

interface Delivery {
  readonly attempts: number;
  readonly claimedBy: string | null;
  readonly expiresAtMs: number;
  readonly status: 'done' | 'pending' | 'processing';
}

const claimLost = () => new OutboxClaimLostError({ code: 'outbox_claim_lost', reason: 'another worker owns it' });
const databaseDown = new PersistenceFailure({ cause: 'connection reset', reason: 'The database is unavailable' });

/** One delivery under the native claim rules: due when pending or expired, and written only by its claim's owner. */
const oneDelivery = Effect.fnUntraced(function* oneDelivery(
  beforeRenewal: (renewal: number) => Effect.Effect<void, PersistenceFailure> = () => Effect.void,
) {
  const delivery = yield* Ref.make<Delivery>({ attempts: 0, claimedBy: null, expiresAtMs: 0, status: 'pending' });
  const renewals: number[] = [];
  const settlements: string[] = [];
  const whenOwned = (claim: OutboxClaim, change: (owned: Delivery) => Delivery) =>
    Ref.modify(delivery, (current) =>
      current.status === 'processing' && current.claimedBy === claim.claimId
        ? [true, change(current)]
        : [false, current],
    ).pipe(Effect.flatMap((owned) => (owned ? Effect.void : Effect.fail(claimLost()))));
  const repository: OutboxRepositoryService = {
    checkClaim: (claim) => whenOwned(claim, (owned) => owned),
    claimNext: (_registrations, claimOwner, now) =>
      Ref.modify(delivery, (current): [Option.Option<OutboxClaim>, Delivery] => {
        const due =
          current.status === 'pending' || (current.status === 'processing' && current.expiresAtMs <= now.getTime());
        if (!due) {
          return [Option.none(), current];
        }
        const attemptNumber = current.attempts + 1;
        const claimId = `${claimOwner}:${String(attemptNumber)}`;
        const claim: OutboxClaim = {
          attemptId: `attempt-${String(attemptNumber)}`,
          attemptNumber,
          claimId,
          consumerModuleKey: 'consumer',
          deliveryId: 'delivery-1',
          domainEventId: 'event-1',
          messageId: 'message-1',
          payloadJson: {},
          producerModuleKey: 'producer',
          retryPolicy,
          tenantId: 'tenant-1',
          tenantSequenceNo: 1n,
          topic: 'producer.message-created',
          workerKey: 'consumer.logger',
        };
        return [
          Option.some(claim),
          {
            attempts: attemptNumber,
            claimedBy: claimId,
            expiresAtMs: now.getTime() + LEASE_MS,
            status: 'processing',
          },
        ];
      }),
    complete: (claim) =>
      whenOwned(claim, (owned) => ({ ...owned, claimedBy: null, status: 'done' })).pipe(
        Effect.andThen(Effect.sync(() => settlements.push('complete'))),
        Effect.asVoid,
      ),
    // A failed delivery is parked instead of retried, so a cycle under test claims it once.
    fail: (claim, _reason, _now, wakeAt) =>
      whenOwned(claim, (owned) => ({
        ...owned,
        attempts: wakeAt === undefined ? owned.attempts : owned.attempts - 1,
        claimedBy: null,
        status: wakeAt === undefined ? 'done' : 'pending',
      })).pipe(
        Effect.andThen(Effect.sync(() => settlements.push(wakeAt === undefined ? 'fail' : 'refund'))),
        Effect.as('pending' as const),
      ),
    matchUnmatched: () => Effect.die('Renewal tests match no messages'),
    renew: (claim, leaseDurationMs, now) =>
      Effect.suspend(() => {
        renewals.push(now.getTime());
        return beforeRenewal(renewals.length);
      }).pipe(
        Effect.andThen(whenOwned(claim, (owned) => ({ ...owned, expiresAtMs: now.getTime() + leaseDurationMs }))),
      ),
  };
  return { delivery, renewals, repository, settlements };
});

const cycle = (
  repository: OutboxRepositoryService,
  claimOwner: string,
  handler: Effect.Effect<void, HandlerFailure>,
  renewal: { readonly maxClaimDurationMs?: number } = renewed,
) => {
  const registration = worker(handler, renewal);
  return makeOutboxRuntime(repository).runCycle({
    claimOwner,
    compositionRevision: revision,
    maxDeliveries: 1,
    registrations: [registration],
    subscriptions: [registration.descriptor],
  });
};

/** What a second worker process claims when it polls now. */
const competitorClaims = (repository: OutboxRepositoryService) =>
  cycle(repository, 'competitor', Effect.void).pipe(Effect.map(({ claimed }) => claimed));

/** A handler that runs until it is stopped, and says so. */
const endlessHandler = Effect.fnUntraced(function* endlessHandler() {
  const stopped = yield* Ref.make(false);
  return { handler: Effect.never.pipe(Effect.onInterrupt(() => Ref.set(stopped, true))), stopped };
});

it.effect('settles after the lease without a competing claim', () =>
  Effect.gen(function* slowHandler() {
    const { repository, settlements } = yield* oneDelivery();
    const running = yield* cycle(repository, 'worker', Effect.sleep(LEASE_MS + 1), {}).pipe(Effect.forkChild);
    yield* TestClock.adjust(LEASE_MS + 1);
    expect((yield* Fiber.join(running)).succeeded).toBe(1);
    expect(settlements).toEqual(['complete']);
  }),
);

it.effect('rechecks after a database fault without stopping the handler', () =>
  Effect.gen(function* transientCheck() {
    const { repository } = yield* oneDelivery();
    let checks = 0;
    const checkClaim = () =>
      Effect.suspend(() => {
        checks += 1;
        return checks === 1 ? Effect.fail(databaseDown) : Effect.void;
      });
    const running = yield* cycle({ ...repository, checkClaim }, 'worker', Effect.sleep(5000), {}).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust(5000);
    expect((yield* Fiber.join(running)).succeeded).toBe(1);
    expect(checks).toBe(2);
  }),
);

it.effect('a planned stop leaves a full lease and stop margin for a renewable handler', () =>
  Effect.gen(function* plannedStop() {
    const { repository } = yield* oneDelivery();
    const entered = yield* Deferred.make<true>();
    const delay = yield* Deferred.make<number>();
    const observing: OutboxRepositoryService = {
      ...repository,
      fail: (claim, reason, now, wakeAt) =>
        Deferred.succeed(delay, (wakeAt?.getTime() ?? 0) - now.getTime()).pipe(
          Effect.andThen(repository.fail(claim, reason, now, wakeAt)),
        ),
    };
    const running = yield* cycle(
      observing,
      'worker',
      Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never)),
    ).pipe(Effect.provideService(OutboxStopping, Deferred.isDone(entered)), Effect.forkChild);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(running);
    expect(yield* Deferred.await(delay)).toBe(LEASE_MS + 10_000);
  }),
);

it.effect('six consecutive maximum-length claims remain pending without spending a retry', () =>
  Effect.gen(function* continuations() {
    const { delivery, repository, settlements } = yield* oneDelivery();
    for (let n = 0; n < 6; n += 1) {
      const running = yield* cycle(repository, 'worker', Effect.never).pipe(Effect.forkChild);
      yield* TestClock.adjust(MAX_CLAIM_MS);
      expect(yield* Fiber.join(running)).toMatchObject({ claimed: 1, failed: 0 });
      expect(yield* Ref.get(delivery)).toMatchObject({ attempts: 0, status: 'pending' });
    }
    expect(settlements).toEqual(Array.from({ length: 6 }, () => 'refund'));
  }),
);

it.effect('never renews a worker that declares no bound: its stalled handler stops after takeover', () =>
  Effect.gen(function* stalledHandler() {
    const { delivery, renewals, repository, settlements } = yield* oneDelivery();
    const woken = yield* Deferred.make<null>();
    const running = yield* cycle(repository, 'worker', Deferred.await(woken).pipe(Effect.asVoid), {}).pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust('29999 millis');
    expect(yield* competitorClaims(repository)).toBe(0);
    yield* TestClock.adjust('1 millis');
    expect(yield* competitorClaims(repository)).toBe(1);
    expect(renewals).toEqual([]);
    expect((yield* Ref.get(delivery)).attempts).toBe(2);

    yield* TestClock.adjust('2 seconds');
    expect(running.pollUnsafe()).toBeDefined();
    expect(Schema.is(OutboxClaimLostError)(yield* running.pipe(Fiber.join, Effect.flip))).toBe(true);
    expect(settlements).toEqual(['complete']);
  }),
);

it.effect('stops a hung handler at its bound, and refunds the delivery', () =>
  Effect.gen(function* hungHandler() {
    const { delivery, renewals, repository, settlements } = yield* oneDelivery();
    const { handler, stopped } = yield* endlessHandler();
    const running = yield* cycle(repository, 'worker', handler).pipe(Effect.forkChild);
    yield* TestClock.adjust(MAX_CLAIM_MS - 1);
    expect(yield* competitorClaims(repository)).toBe(0);
    expect(yield* Ref.get(stopped)).toBe(false);
    expect((yield* Ref.get(delivery)).expiresAtMs).toBe(MAX_CLAIM_MS);
    yield* TestClock.adjust('1 millis');

    expect((yield* Fiber.join(running)).failed).toBe(0);
    expect(yield* Ref.get(stopped)).toBe(true);
    expect(settlements).toEqual(['refund']);
    expect(yield* competitorClaims(repository)).toBe(1);
    expect(renewals).toEqual([10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000]);
  }),
);

it.effect('takes the delivery from a handler that cannot even be stopped at its bound', () =>
  Effect.gen(function* unstoppableHandler() {
    const { repository, settlements } = yield* oneDelivery();
    const woken = yield* Deferred.make<null>();
    const handler = Deferred.await(woken).pipe(Effect.asVoid, Effect.uninterruptible);
    const running = yield* cycle(repository, 'worker', handler).pipe(Effect.exit, Effect.forkChild);
    yield* TestClock.adjust(MAX_CLAIM_MS);
    expect(running.pollUnsafe()).toBeUndefined();
    expect(yield* competitorClaims(repository)).toBe(1);
    yield* Deferred.succeed(woken, null);

    expect(Exit.isFailure(yield* Fiber.join(running))).toBe(true);
    expect(settlements).toEqual(['complete']);
  }),
);

it.effect('renews a handler that runs for three leases, so no other worker ever takes its delivery', () =>
  Effect.gen(function* longHandler() {
    const { delivery, renewals, repository, settlements } = yield* oneDelivery();
    const running = yield* cycle(repository, 'worker', Effect.sleep(3 * LEASE_MS)).pipe(Effect.forkChild);
    const competing = yield* Effect.forEach(
      Array.from({ length: 89 }),
      () => TestClock.adjust('1 second').pipe(Effect.andThen(competitorClaims(repository))),
      { concurrency: 1 },
    );
    expect(competing.every((claimed) => claimed === 0)).toBe(true);
    yield* TestClock.adjust('1 second');

    expect((yield* Fiber.join(running)).succeeded).toBe(1);
    expect(renewals).toEqual([10_000, 20_000, 30_000, 40_000, 50_000, 60_000, 70_000]);
    expect(settlements).toEqual(['complete']);
    expect((yield* Ref.get(delivery)).attempts).toBe(1);
  }),
);

for (const [ending, handler] of [
  ['succeeds', Effect.sleep('15 seconds')],
  ['fails', Effect.sleep('15 seconds').pipe(Effect.andThen(Effect.fail(new HandlerFailure({}))))],
  ['dies', Effect.sleep('15 seconds').pipe(Effect.andThen(Effect.die('defect')))],
] as const) {
  it.effect(`stops renewing when the handler ${ending}`, () =>
    Effect.gen(function* endedHandler() {
      const { renewals, repository, settlements } = yield* oneDelivery();
      const running = yield* cycle(repository, 'worker', handler).pipe(Effect.forkChild);
      yield* TestClock.adjust('15 seconds');
      yield* Fiber.join(running);
      yield* TestClock.adjust(5 * LEASE_MS);

      expect(renewals).toEqual([10_000]);
      expect(settlements).toEqual([ending === 'succeeds' ? 'complete' : 'fail']);
    }),
  );
}

it.effect('leaves a crashed handler claimable one lease after its last renewal, and no earlier', () =>
  Effect.gen(function* crashedHandler() {
    const { delivery, renewals, repository, settlements } = yield* oneDelivery();
    const { handler, stopped } = yield* endlessHandler();
    const running = yield* cycle(repository, 'worker', handler).pipe(Effect.forkChild);
    yield* TestClock.adjust('45 seconds');
    yield* Fiber.interrupt(running);
    expect(yield* Ref.get(stopped)).toBe(true);

    yield* TestClock.adjust('24999 millis');
    expect(renewals).toEqual([10_000, 20_000, 30_000, 40_000]);
    expect(settlements).toEqual([]);
    expect(yield* competitorClaims(repository)).toBe(0);
    yield* TestClock.adjust('1 millis');
    expect(yield* competitorClaims(repository)).toBe(1);
    expect((yield* Ref.get(delivery)).attempts).toBe(2);
  }),
);

it.effect('interrupts the handler when a renewal finds the claim taken, and settles nothing for it', () =>
  Effect.gen(function* takenClaim() {
    const { delivery, renewals, repository, settlements } = yield* oneDelivery();
    const { handler, stopped } = yield* endlessHandler();
    const running = yield* cycle(repository, 'worker', handler).pipe(Effect.forkChild);
    yield* TestClock.adjust('5 seconds');
    yield* Ref.update(delivery, (current) => ({ ...current, claimedBy: 'competitor:2' }));
    yield* TestClock.adjust('4999 millis');
    expect(yield* Ref.get(stopped)).toBe(false);
    yield* TestClock.adjust('1 millis');

    expect(Schema.is(OutboxClaimLostError)(yield* running.pipe(Fiber.join, Effect.flip))).toBe(true);
    expect(yield* Ref.get(stopped)).toBe(true);
    expect(settlements).toEqual([]);
    expect((yield* Ref.get(delivery)).claimedBy).toBe('competitor:2');
    yield* TestClock.adjust(LEASE_MS);
    expect(renewals).toEqual([10_000]);
  }),
);

it.effect('retries renewals that fail or hang within the lease without disturbing the handler', () =>
  Effect.gen(function* transientFailures() {
    // The first renewal hangs until its time is up, the next two fail; the one after them succeeds.
    const { renewals, repository, settlements } = yield* oneDelivery((renewal) => {
      if (renewal === 1) {
        return Effect.never;
      }
      return renewal <= 3 ? Effect.fail(databaseDown) : Effect.void;
    });
    const running = yield* cycle(repository, 'worker', Effect.sleep('50 seconds')).pipe(Effect.forkChild);
    yield* TestClock.adjust('35 seconds');
    expect(renewals).toEqual([10_000, 22_500, 25_000, 27_500]);
    expect(yield* competitorClaims(repository)).toBe(0);
    yield* TestClock.adjust('15 seconds');

    expect((yield* Fiber.join(running)).succeeded).toBe(1);
    expect(settlements).toEqual(['complete']);
  }),
);

it.effect('stops the handler before its lease ends when no renewal can be confirmed', () =>
  Effect.gen(function* unprovableClaim() {
    const { repository, settlements } = yield* oneDelivery(() => Effect.fail(databaseDown));
    const { handler, stopped } = yield* endlessHandler();
    const running = yield* cycle(repository, 'worker', handler).pipe(Effect.exit, Effect.forkChild);
    yield* TestClock.adjust('27 seconds');
    expect(yield* Ref.get(stopped)).toBe(false);
    yield* TestClock.adjust('2999 millis');
    expect(yield* Ref.get(stopped)).toBe(true);
    expect(yield* competitorClaims(repository)).toBe(0);

    const exit = yield* Fiber.join(running);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(settlements).toEqual([]);
    yield* TestClock.adjust('1 millis');
    expect(yield* competitorClaims(repository)).toBe(1);
  }),
);

it.effect('waits for an uninterruptible write of a handler whose claim is lost, and still settles nothing', () =>
  Effect.gen(function* writingHandler() {
    const { repository, settlements } = yield* oneDelivery(() => Effect.fail(databaseDown));
    const committed = yield* Deferred.make<null>();
    const handler = Deferred.await(committed).pipe(Effect.asVoid, Effect.uninterruptible);
    const running = yield* cycle(repository, 'worker', handler).pipe(Effect.exit, Effect.forkChild);
    yield* TestClock.adjust('29 seconds');
    expect(running.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(committed, null);

    expect(Exit.isFailure(yield* Fiber.join(running))).toBe(true);
    expect(settlements).toEqual([]);
  }),
);
