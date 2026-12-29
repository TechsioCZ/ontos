import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { OutboxWorkerDeferred, OutboxWorkerLegalEntityScopeFanout } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerHandlerContext, OutboxWorkerLegalEntityScope } from '@app/core-runtime/outbox/worker';
import { Clock, Context, Deferred, Effect, Fiber, Option, Schema, Semaphore } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it, rs } from 'effect-rstest';

import {
  PROJECTION_WORK_PARSE_OPTIONS,
  RequestSearchProjectionWorkPayloadSchema,
} from '../../shared/actions/request-search-projection-work.ts';
import { maintainCompanySlices, planSlicesStep } from '../../src/projection/runner/plan-step.ts';
import { RunnerStepsSchema, RunnerStoreService, runDiscoveryProjection } from '../../src/projection/runner/run.ts';
import type { RunnerRequest, RunnerSteps, RunnerStore } from '../../src/projection/runner/run.ts';
import type { StoredSlice } from '../../src/projection/slice/planner.ts';

const tenantId = 'c3948390-5bbc-464c-9d52-2507709eba16';
const seller = 'dbcf043e-eca2-43fa-9ac7-d2fd07481001';
const otherSeller = 'dbcf043e-eca2-43fa-9ac7-d2fd07481002';
const first = '6b3cd2ad-0750-4b67-8494-c819fcc1d402';
const second = 'c9b38867-a2ca-458e-8abb-f6123f815c8f';
const leaseDurationMs = 10_000;

/** No company owner answers: the Guest planning of these tests never decides a company. */
const noCompanies = () => Effect.succeed({ basis: { outcome: 'UNAVAILABLE' as const }, enrolled: null });

const tuple = { languageTag: 'cs-CZ', marketId: 'cz', storefrontAppId: '7d7506dd-70d8-47e5-be2a-65615d8af230' };
const payload = Schema.decodeUnknownSync(RequestSearchProjectionWorkPayloadSchema);
const enroll = payload({ ...tuple, kind: 'ENROLL' }, PROJECTION_WORK_PARSE_OPTIONS);
const recover = payload({ ...tuple, kind: 'RECOVER' }, PROJECTION_WORK_PARSE_OPTIONS);
const retire = payload({ ...tuple, kind: 'RETIRE' }, PROJECTION_WORK_PARSE_OPTIONS);
const rebuild = payload({ ...tuple, kind: 'REBUILD' }, PROJECTION_WORK_PARSE_OPTIONS);

const enrollMarket = (marketId: string) =>
  payload({ ...tuple, kind: 'ENROLL', marketId }, PROJECTION_WORK_PARSE_OPTIONS);

const enrollRequestId = 'c5b94cfd-0313-42cb-8b10-00c50c217d67';
const laterRequestId = 'aa3af468-6014-496f-b1da-0277c78ce87f';

const context = (deliveryId: string, tenantSequenceNo = 1n): OutboxWorkerHandlerContext => ({
  attemptNumber: 1,
  claimId: deliveryId,
  compositionRevision: '0'.repeat(64),
  deliveryId,
  domainEventId: deliveryId,
  legalEntityScope: 'required',
  messageId: deliveryId,
  producerModuleKey: 'commerce.search',
  tenantId,
  tenantSequenceNo,
  topic: 'commerce.search.projection-work-requested.v1',
  workerKey: 'commerce.search.run-search-projection-work',
});

// The runner's identity: the padded message sequence, then the delivery, as the lease owner key.
const runnerKey = (deliveryId: string, tenantSequenceNo = 1n) =>
  `${tenantSequenceNo.toString().padStart(19, '0')}:${deliveryId}`;

const complete = () => Effect.succeed({ pending: false });
type StepInput = Parameters<RunnerSteps<never>['plan']>[0];
type StepFailure = Effect.Error<ReturnType<StepInput['completeRebuild']>>;
const defaultSteps: RunnerSteps<StepFailure> = {
  buildRequestedLanes: complete,
  catchUp: complete,
  plan: ({ completeEnrollment, requests }) =>
    completeEnrollment(
      requests.map(({ requestId }) => requestId),
      () => Effect.void,
    ).pipe(Effect.andThen(complete())),
  reconcile: complete,
  recover: complete,
  retire: complete,
};

type Lease = { expiresAt: number; owner: string; released: boolean } | null;

const openBuffer = (lease: Lease, pending: Map<string, RunnerRequest>) => {
  let active = true;
  let nextLease = lease;
  const nextPending = new Map(pending);
  const ensureActive = Effect.sync(() => expect(active).toBe(true));
  const fence = (runnerId: string) =>
    ensureActive.pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.tap((now) =>
        Effect.sync(() => {
          expect(nextLease?.owner).toBe(runnerId);
          expect(nextLease?.expiresAt).toBeGreaterThan(now);
        }),
      ),
    );
  const routineInvoker: OutboxWorkerLegalEntityScope['routineInvoker'] = {
    invoke: () => ensureActive.pipe(Effect.as([])),
  };
  const store: RunnerStore = {
    acknowledge: ({ requestIds, runnerId }) =>
      fence(runnerId).pipe(
        Effect.andThen(
          Effect.sync(() => {
            for (const requestId of requestIds) {
              nextPending.delete(requestId);
            }
          }),
        ),
      ),
    claimLease: ({ runnerId }) =>
      ensureActive.pipe(
        Effect.andThen(Clock.currentTimeMillis),
        Effect.map((now) => {
          // A released lease passes only to a newer runner key; a merely expired one to any delivery.
          const claimable =
            nextLease === null ||
            nextLease.owner === runnerId ||
            (nextLease.expiresAt <= now && (!nextLease.released || nextLease.owner < runnerId));
          if (!claimable) {
            return false;
          }
          nextLease = { expiresAt: now + leaseDurationMs, owner: runnerId, released: false };
          return true;
        }),
      ),
    readRequests: (runnerId) => fence(runnerId).pipe(Effect.map(() => [...nextPending.values()])),
    release: (runnerId) =>
      ensureActive.pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (nextLease?.owner !== runnerId) {
              return Option.none();
            }
            nextLease = { expiresAt: Number.NEGATIVE_INFINITY, owner: runnerId, released: true };
            return Option.some({ dueAtMs: null, pending: nextPending.size > 0 });
          }),
        ),
      ),
    rotateEnrollment: ({ requestIds, runnerId }) =>
      fence(runnerId).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const selected = new Set(requestIds);
            const tail = [...nextPending].filter(([id]) => selected.has(id));
            for (const [id, request] of tail) {
              nextPending.delete(id);
              nextPending.set(id, request);
            }
          }),
        ),
      ),
  };
  const commit = () => {
    pending.clear();
    for (const [key, request] of nextPending) {
      pending.set(key, request);
    }
    return nextLease;
  };
  return {
    close: () => {
      active = false;
    },
    commit,
    routineInvoker,
    store,
  };
};

const fixture = (initial: readonly RunnerRequest[] = []) => {
  const lock = Semaphore.makeUnsafe(1);
  let lease: Lease = null;
  const pending = new Map(initial.map((item) => [item.requestId, item]));
  const acknowledge = rs.fn();
  const publish = rs.fn(() => Effect.die('Unexpected outbox publication'));
  let currentStore: RunnerStore | null = null;
  const forScope = rs.fn((_scope: Omit<OutboxWorkerLegalEntityScope, 'completionPublisher'>) => {
    if (currentStore === null) {
      return expect.unreachable('No active seller transaction');
    }
    return currentStore;
  });
  const transaction = Effect.fn('Test.projectionSellerTransaction')(function* transaction<E, R>(
    legalEntityId: string,
    beforeSnapshot: Effect.Effect<void>,
    observe: (scope: OutboxWorkerLegalEntityScope) => Effect.Effect<void, E, R>,
  ) {
    const buffer = openBuffer(lease, pending);
    const { routineInvoker } = buffer;
    currentStore = {
      ...buffer.store,
      acknowledge: (input) =>
        Effect.sync(() => acknowledge(input)).pipe(Effect.andThen(buffer.store.acknowledge(input))),
      readRequests: (runnerId) => beforeSnapshot.pipe(Effect.andThen(buffer.store.readRequests(runnerId))),
    };
    yield* observe({ completionPublisher: { publish }, legalEntityId, routineInvoker, tenantId }).pipe(
      Effect.ensuring(Effect.sync(buffer.close)),
    );
    lease = buffer.commit();
  });
  // The governed action's enqueue: it commits the request to the runner queue in its own transaction.
  const admit = (item: RunnerRequest) =>
    lock.withPermit(
      Effect.sync(() => {
        pending.set(item.requestId, item);
      }),
    );
  const run = <E, R>(
    deliveryId: string,
    steps: RunnerSteps<E, R>,
    maxDeferralMs = 60_000,
    options: {
      afterSeller?: Effect.Effect<void>;
      beforeFanout?: Effect.Effect<void>;
      beforeSnapshot?: Effect.Effect<void>;
      sellerId?: string;
      tenantSequenceNo?: bigint;
    } = {},
  ) =>
    runDiscoveryProjection({
      context: context(deliveryId, options.tenantSequenceNo),
      leaseDurationMs,
      maxDeferralMs,
      scoped: () => steps,
      sellingLegalEntityId: options.sellerId ?? seller,
    }).pipe(
      Effect.provideService(RunnerStoreService, { forScope }),
      Effect.provideService(OutboxWorkerLegalEntityScopeFanout, {
        forEachScope: (_context, observe) =>
          (options.beforeFanout ?? Effect.void).pipe(
            Effect.andThen(lock.withPermit(transaction(otherSeller, Effect.void, observe))),
            Effect.andThen(lock.withPermit(transaction(seller, options.beforeSnapshot ?? Effect.void, observe))),
            Effect.andThen(options.afterSeller ?? Effect.void),
          ),
      }),
    );
  return { acknowledge, admit, forScope, pending, publish, run };
};

it.effect(
  'completes a delivery that cannot claim the lease, then lets a newer delivery take over the released lease',
  () =>
    Effect.gen(function* test() {
      const { admit, forScope, pending, publish, run } = fixture([{ request: enroll, requestId: first }]);
      const entered = yield* Deferred.make<boolean>();
      const resume = yield* Deferred.make<boolean>();
      const catchUp = rs.fn(complete);
      const steps = {
        ...defaultSteps,
        catchUp,
        plan: (input: Parameters<typeof defaultSteps.plan>[0]) =>
          Deferred.succeed(entered, true).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(() => defaultSteps.plan(input)),
          ),
      };
      const active = yield* run(first, steps).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(entered);
      // The governed action enqueues the request; its delivery is only a wake that cannot claim the live lease.
      yield* admit({ request: rebuild, requestId: second });
      const unexpected = rs.fn(complete);
      yield* run(second, { ...defaultSteps, catchUp: unexpected });
      expect(unexpected).not.toHaveBeenCalled();
      expect([...pending.keys()]).toEqual([first, second]);
      yield* Deferred.succeed(resume, true);
      // The owner's release sees the queued request, so it wakes for it soon.
      expect(yield* Fiber.join(active)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 1000 }));
      expect([...pending.keys()]).toEqual([second]);
      const build = rs.fn(defaultSteps.buildRequestedLanes);
      expect(
        yield* Effect.flip(run(second, { ...defaultSteps, buildRequestedLanes: build, catchUp }, 500)),
      ).toMatchObject({ wakeAtMs: 500 });
      expect(build).toHaveBeenCalledWith(
        expect.objectContaining({ requests: [{ request: rebuild, requestId: second }], runnerId: runnerKey(second) }),
      );
      expect(pending.size).toBe(0);
      expect(yield* Effect.flip(run(second, { ...defaultSteps, buildRequestedLanes: build, catchUp }))).toEqual(
        new OutboxWorkerDeferred({ wakeAtMs: 30_000 }),
      );
      expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ requests: [] }));
      expect(catchUp).toHaveBeenCalledTimes(3);
      expect(forScope.mock.calls.every(([scope]) => scope.legalEntityId === seller)).toBe(true);
      expect(publish).not.toHaveBeenCalled();
    }),
);

it.effect('passes a released lease only to a newer runner key', () =>
  Effect.gen(function* test() {
    const { publish, run } = fixture([{ request: enroll, requestId: first }]);
    const catchUp = rs.fn(complete);
    const steps = { ...defaultSteps, catchUp };
    expect(yield* Effect.flip(run(first, steps, 60_000, { tenantSequenceNo: 2n }))).toEqual(
      new OutboxWorkerDeferred({ wakeAtMs: 30_000 }),
    );
    // An older message sequence is a superseded continuation: it completes instead of deferring beside the newer one.
    expect(yield* run(second, steps, 60_000, { tenantSequenceNo: 1n })).toBeUndefined();
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(yield* Effect.flip(run(second, steps, 60_000, { tenantSequenceNo: 3n }))).toEqual(
      new OutboxWorkerDeferred({ wakeAtMs: 30_000 }),
    );
    expect(catchUp).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
  }),
);

it.effect('interrupts at sixty percent of the lease and retains the unacknowledged request', () =>
  Effect.gen(function* test() {
    const { pending, publish, run } = fixture([{ request: rebuild, requestId: second }]);
    const started = yield* Deferred.make<boolean>();
    const reconcile = rs.fn(complete);
    const steps = {
      ...defaultSteps,
      buildRequestedLanes: () => Deferred.succeed(started, true).pipe(Effect.andThen(Effect.never)),
      reconcile,
      retire: () => Effect.never,
    };
    const runner = yield* run(second, steps).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust(6000);
    expect(yield* Fiber.join(runner)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 7000 }));
    expect([...pending.keys()]).toEqual([second]);
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
  }),
);

it.effect('plans only explicitly enrolled tuples with fresh exact owner proof', () =>
  Effect.gen(function* test() {
    const scope = { sellingLegalEntityId: seller, tenantId };
    const enrollment = {
      languageTag: enroll.languageTag,
      marketId: enroll.marketId,
      storefrontAppId: enroll.storefrontAppId,
    };
    const basisTuple = { ...enrollment, ...scope, channel: 'B2C' as const };
    const apply = rs.fn(() => Effect.void);
    const readBasis = rs.fn(() =>
      Effect.succeed({
        basis: {
          basisKey: 'basis/tenant/seller/market/revision-1',
          storefrontApplicationId: '5e000000-0000-4000-8000-000000000001',
          tuple: basisTuple,
        },
        outcome: 'ELIGIBLE_PROJECTION_BASIS' as const,
      }),
    );
    const result = yield* planSlicesStep({
      apply,
      deadlineMs: 1000,
      enrollments: [
        { enrollment, requestId: first },
        { enrollment, requestId: second },
      ],
      readBasis,
      readCompanies: noCompanies,
      readSlices: Effect.succeed([]),
      scope,
    });
    expect(readBasis).toHaveBeenCalledExactlyOnceWith({ ...enrollment, channel: 'B2C' });
    expect(apply).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ kind: 'PLAN' })],
      [first, second],
      enrollment,
    );
    expect(result.pending).toBe(false);
  }),
);

it.effect('a B2B-only tuple enrolled while its companies are unknown gets its company slice at a later pass', () =>
  Effect.gen(function* test() {
    const scope = { sellingLegalEntityId: seller, tenantId };
    const enrollment = {
      languageTag: enroll.languageTag,
      marketId: enroll.marketId,
      storefrontAppId: enroll.storefrontAppId,
    };
    const company = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    // The durable state of the seller: the tuples its acknowledged ENROLLs named, and its stored slices.
    const tuples: (typeof enrollment)[] = [];
    const slices: StoredSlice[] = [];
    let companiesKnown = false;
    const readCompanies = () =>
      Effect.succeed(
        companiesKnown
          ? {
              basis: {
                basis: {
                  basisKey: 'b2b-basis',
                  storefrontApplicationId: '5e000000-0000-4000-8000-000000000001',
                  tuple: { ...enrollment, ...scope, channel: 'B2B' as const },
                },
                outcome: 'ELIGIBLE_PROJECTION_BASIS' as const,
              },
              enrolled: { counterpartyIds: [company], generation: 'g1', outcome: 'ENROLLED' as const },
            }
          : { basis: { outcome: 'UNAVAILABLE' as const }, enrolled: null },
      );
    const planned: unknown[] = [];
    // A storefront that serves only business buyers has no Guest basis and so never a Guest slice to anchor it.
    const enrolled = yield* planSlicesStep({
      apply: (decisions, _requestIds, named) =>
        Effect.sync(() => {
          planned.push(...decisions);
          tuples.push(named);
        }),
      deadlineMs: 1000,
      enrollments: [{ enrollment, requestId: first }],
      readBasis: () => Effect.succeed({ outcome: 'NOT_APPLICABLE' as const }),
      readCompanies,
      readSlices: Effect.sync(() => slices),
      scope,
    });
    expect(enrolled.pending).toBe(false);
    expect(planned).toEqual([]);
    expect(tuples).toEqual([enrollment]);
    companiesKnown = true;
    yield* maintainCompanySlices({
      apply: (decisions) => Effect.sync(() => planned.push(...decisions)),
      deadlineMs: 1000,
      readCompanies,
      readSlices: Effect.sync(() => slices),
      readTuples: Effect.sync(() => tuples),
      scope,
    });
    expect(planned).toEqual([
      expect.objectContaining({
        key: expect.objectContaining({ ...enrollment, channel: 'B2B', counterpartyId: company }),
        kind: 'PLAN',
      }),
    ]);
  }),
);

it.effect('commits a finished rebuild before the next tuple stalls and retries only the unfinished tuple', () =>
  Effect.gen(function* test() {
    const ready = { request: rebuild, requestId: first };
    const remaining = {
      request: payload({ ...tuple, kind: 'REBUILD', marketId: 'later' }, PROJECTION_WORK_PARSE_OPTIONS),
      requestId: second,
    };
    const retirement = { request: retire, requestId: laterRequestId };
    const { pending, run } = fixture([ready, remaining, retirement]);
    const stalled = yield* Deferred.make<boolean>();
    const wake = yield* Effect.flip(
      run(first, {
        ...defaultSteps,
        buildRequestedLanes: ({ completeRebuild, requests }) =>
          Effect.gen(function* build() {
            expect(requests).toEqual([ready, remaining]);
            yield* completeRebuild([first]);
            yield* Deferred.succeed(stalled, true);
            return yield* Effect.never;
          }),
        retire: () => Effect.succeed({ pending: true }),
      }),
    ).pipe(Effect.forkChild);
    yield* TestClock.withLive(Deferred.await(stalled).pipe(Effect.timeout(2000)));
    expect([...pending.values()]).toEqual([remaining, retirement]);
    yield* TestClock.adjust(3600);
    expect(yield* Fiber.join(wake)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 4600 }));
    expect([...pending.values()]).toEqual([remaining, retirement]);
    yield* TestClock.adjust(1000);
    const build = rs.fn(({ completeRebuild }: StepInput) => completeRebuild([second]).pipe(Effect.andThen(complete())));
    yield* Effect.flip(run(first, { ...defaultSteps, buildRequestedLanes: build }));
    expect(build).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requests: [remaining] }));
    expect(pending.size).toBe(0);
  }),
);

it.effect('rejects a rebuild completion containing a retirement ID before writing any acknowledgement', () =>
  Effect.gen(function* test() {
    const { acknowledge, pending, run } = fixture([
      { request: rebuild, requestId: first },
      { request: retire, requestId: second },
    ]);
    const failure = yield* Effect.flip(
      run(first, {
        ...defaultSteps,
        buildRequestedLanes: ({ completeRebuild }) => completeRebuild([first, second]).pipe(Effect.andThen(complete())),
      }),
    );
    expect(Schema.is(CoreSearchProjectionUnavailable)(failure)).toBe(true);
    expect(acknowledge).not.toHaveBeenCalled();
    expect([...pending.keys()]).toEqual([first, second]);
  }),
);

it.effect('blocks ordinary work until the recovery fence is durable, not until rebuilding finishes', () =>
  Effect.gen(function* test() {
    const { pending, run } = fixture([{ request: recover, requestId: first }]);
    let canFence = false;
    let servingGeneration = 'restored';
    const recoverStep = rs.fn(({ withLease }: StepInput) =>
      canFence
        ? withLease(() => Effect.void).pipe(
            Effect.map(() => {
              servingGeneration = 'fresh';
              return { pending: true, recoveryFenceCommitted: true };
            }),
          )
        : Effect.succeed({ pending: true, recoveryFenceCommitted: false }),
    );
    const catchUp = rs.fn(() =>
      Effect.sync(() => {
        expect(servingGeneration).toBe('fresh');
        return { pending: false };
      }),
    );
    const build = rs.fn(() => Effect.succeed({ pending: true }));
    const steps = { ...defaultSteps, buildRequestedLanes: build, catchUp, recover: recoverStep };
    yield* Effect.flip(run(first, steps));
    expect([...pending.keys()]).toEqual([first]);
    expect(catchUp).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    canFence = true;
    yield* Effect.flip(run(first, steps));
    expect(recoverStep).toHaveBeenCalledTimes(2);
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledTimes(1);
  }),
);

const wakeCases = [
  { delay: 1000, limit: 60_000, pending: false, wakeAtMs: 200 },
  { delay: 1000, limit: 60_000, pending: false, wakeAtMs: 301 },
  { delay: 1000, limit: 60_000, pending: false, wakeAtMs: 300.9 },
  { delay: 2500, limit: 60_000, pending: false, wakeAtMs: 2800.75 },
  { delay: 500, limit: 500, pending: false, wakeAtMs: 301 },
  { delay: 30_000, limit: 60_000, pending: false },
  { delay: 1000, limit: 60_000, pending: true },
];

const verifyWake = Effect.fn('Test.verifyProjectionWake')(function* verifyWake(c: (typeof wakeCases)[number]) {
  const { run } = fixture();
  const result = 'wakeAtMs' in c ? { pending: c.pending, wakeAtMs: c.wakeAtMs } : { pending: c.pending };
  const fiber = yield* Effect.flip(
    run(second, { ...defaultSteps, catchUp: () => Effect.sleep(300).pipe(Effect.as(result)) }, c.limit),
  ).pipe(Effect.forkChild);
  yield* TestClock.adjust(300);
  const wake = yield* Fiber.join(fiber);
  const now = yield* Clock.currentTimeMillis;
  expect(now).toBe(300);
  expect(wake).toEqual(new OutboxWorkerDeferred({ wakeAtMs: now + c.delay }));
  if (Schema.is(OutboxWorkerDeferred)(wake)) {
    expect(Number.isInteger(wake.wakeAtMs)).toBe(true);
    expect(wake.wakeAtMs - now).toBeGreaterThan(0);
    expect(wake.wakeAtMs - now).toBeLessThanOrEqual(c.limit);
  }
});

it.effect('computes bounded integer wake times from the clock after work', () =>
  Effect.forEach(wakeCases, (c) => TestClock.setTime(0).pipe(Effect.andThen(verifyWake(c))), { concurrency: 1 }),
);

it.effect('gives catch-up, rebuild, due reconciliation and queued retirement turns on consecutive wakes', () =>
  Effect.gen(function* test() {
    const { run } = fixture([{ request: retire, requestId: 'retire' }]);
    const servingCheck = rs.fn(() => Effect.sleep(1000).pipe(Effect.andThen(complete())));
    const rebuiltPage = rs.fn();
    const build = ({ deadlineMs }: StepInput) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => Effect.sleep(deadlineMs - now - 1)),
        Effect.tap(() => Effect.sync(rebuiltPage)),
        Effect.as({ pending: true }),
      );
    const reconcile = rs.fn(complete);
    const retireStep = rs.fn(({ requests }: StepInput) => {
      expect(requests.map(({ requestId }) => requestId)).toEqual(['retire']);
      return Effect.succeed({ pending: true });
    });
    const steps = { ...defaultSteps, buildRequestedLanes: build, catchUp: servingCheck, reconcile, retire: retireStep };
    const wake = Effect.gen(function* wakeOnce() {
      const start = yield* Clock.currentTimeMillis;
      const fiber = yield* Effect.flip(run(second, steps)).pipe(Effect.forkChild);
      yield* TestClock.adjust(5999);
      expect(yield* Fiber.join(fiber)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: start + 4599 }));
      expect((yield* Clock.currentTimeMillis) - start).toBeLessThanOrEqual(6000);
    });
    yield* wake;
    yield* wake;
    expect(servingCheck).toHaveBeenCalledTimes(2);
    expect(rebuiltPage).toHaveBeenCalledTimes(2);
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(retireStep).toHaveBeenCalledTimes(2);
  }),
);

const verifyPreflightCutoff = (blockSnapshot: boolean) =>
  Effect.gen(function* test() {
    const { acknowledge, pending, publish, run } = fixture([{ request: enroll, requestId: first }]);
    const entered = yield* Deferred.make<boolean>();
    const gate = yield* Deferred.make<boolean>();
    const finished = yield* Deferred.make<boolean>();
    const block = Deferred.succeed(entered, true).pipe(Effect.andThen(Deferred.await(gate)));
    const step = rs.fn(complete);
    const steps = {
      buildRequestedLanes: step,
      catchUp: step,
      plan: step,
      reconcile: step,
      recover: step,
      retire: step,
    };
    const delivery = yield* run(
      first,
      steps,
      60_000,
      blockSnapshot ? { beforeSnapshot: block } : { afterSeller: block },
    ).pipe(
      Effect.flip,
      Effect.tap(() => Deferred.succeed(finished, true)),
      Effect.forkChild,
    );
    yield* Deferred.await(entered);
    yield* TestClock.adjust(6000);
    expect(yield* Deferred.isDone(finished)).toBe(true);
    expect(yield* Fiber.join(delivery)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 7000 }));
    expect(step).not.toHaveBeenCalled();
    expect(acknowledge).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect([...pending.keys()]).toEqual([first]);
  });

it.effect('defers at the claim deadline while the first fenced snapshot is blocked', () => verifyPreflightCutoff(true));
it.effect('defers at the claim deadline while the rest of the seller fanout is blocked', () =>
  verifyPreflightCutoff(false),
);

it.effect('enters catch-up on consecutive wakes with a one-second seller fanout', () =>
  Effect.gen(function* test() {
    const { publish, run } = fixture();
    const catchUp = rs.fn(complete);
    const wake = Effect.flip(run(second, { ...defaultSteps, catchUp }, 60_000, { beforeFanout: Effect.sleep(1000) }));
    yield* Effect.forEach([1, 2], (count) =>
      Effect.gen(function* wakeOnce() {
        const fiber = yield* wake.pipe(Effect.forkChild);
        yield* TestClock.adjust(7000);
        yield* Fiber.join(fiber);
        expect(catchUp).toHaveBeenCalledTimes(count);
      }),
    );
    expect(publish).not.toHaveBeenCalled();
  }),
);

it.effect('reaches and acknowledges recovery on consecutive wakes with a slow seller fanout', () =>
  Effect.gen(function* test() {
    const { admit, pending, publish, run } = fixture();
    const installFence = rs.fn(complete);
    const recoverStep = ({ withLease }: StepInput) =>
      withLease(installFence).pipe(Effect.as({ pending: false, recoveryFenceCommitted: true }));
    const steps = { ...defaultSteps, recover: recoverStep };
    const runRecovery = Effect.flip(run(first, steps, 60_000, { beforeFanout: Effect.sleep(1300) })).pipe(
      Effect.flatMap((deferred) => Clock.currentTimeMillis.pipe(Effect.map((end) => ({ deferred, end })))),
    );
    yield* Effect.forEach([enrollRequestId, laterRequestId], (requestId) =>
      Effect.gen(function* wakeOnce() {
        yield* admit({ request: recover, requestId });
        const start = yield* Clock.currentTimeMillis;
        const fiber = yield* runRecovery.pipe(Effect.forkChild);
        // Claim starts after the initial fanout; all subsequent work has six seconds. The release is one more
        // seller fanout after that budget.
        yield* TestClock.adjust(8600);
        const { deferred, end } = yield* Fiber.join(fiber);
        expect(Schema.is(OutboxWorkerDeferred)(deferred)).toBe(true);
        expect(end).toBeLessThanOrEqual(start + 8600);
        expect(pending.has(requestId)).toBe(false);
      }),
    );
    expect(installFence).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
  }),
);

it.effect('bounds planning preflights and advances a build page on each wake with a long queue', () =>
  Effect.gen(function* test() {
    const { pending, publish, run } = fixture([
      ...Array.from({ length: 1000 }, (_, index) => ({
        request: enrollMarket(`market-${index}`),
        requestId: `ca6fcd77-c794-42c2-b1d8-${String(index).padStart(12, '0')}`,
      })),
      { request: rebuild, requestId: laterRequestId },
    ]);
    const attempted = rs.fn();
    const built = rs.fn();
    const starts: number[] = [];
    const beforeFanout = Clock.currentTimeMillis.pipe(
      Effect.tap((now) =>
        Effect.sync(() => {
          starts.push(now);
        }),
      ),
      Effect.andThen(Effect.sleep(10)),
    );
    const wake = Effect.flip(
      run(
        second,
        {
          ...defaultSteps,
          buildRequestedLanes: () =>
            Effect.sleep(100).pipe(
              Effect.tap(() => Effect.sync(built)),
              Effect.as({ pending: true }),
            ),
          plan: ({ deadlineMs, requests }) =>
            Clock.currentTimeMillis.pipe(
              Effect.tap((now) =>
                Effect.sync(() => {
                  expect(now).toBeLessThan(deadlineMs);
                  attempted(requests[0]?.requestId);
                }),
              ),
              Effect.flatMap((now) => Effect.sleep(deadlineMs - now)),
              Effect.as({ pending: true }),
            ),
        },
        750,
        { beforeFanout },
      ),
    );
    yield* Effect.forEach([1, 2], (page) =>
      Effect.gen(function* wakeOnce() {
        const start = yield* Clock.currentTimeMillis;
        const fiber = yield* wake.pipe(Effect.forkChild);
        yield* TestClock.adjust(6010);
        const deferred = yield* Fiber.join(fiber);
        expect(deferred).toMatchObject({ wakeAtMs: expect.any(Number) });
        if (Schema.is(OutboxWorkerDeferred)(deferred)) {
          expect(deferred.wakeAtMs).toBeLessThanOrEqual(start + 6010 + 750);
          expect(deferred.wakeAtMs).toBeGreaterThan(start + 2410);
        }
        expect(built).toHaveBeenCalledTimes(page);
        expect(starts.filter((now) => now >= start + 2410 && now < start + 2510)).toEqual([start + 2410]);
      }),
    );
    expect(attempted).toHaveBeenCalled();
    expect(pending.size).toBe(1001);
    expect(publish).not.toHaveBeenCalled();
  }),
);

class StepDependency extends Context.Service<StepDependency, { readonly check: Effect.Effect<void> }>()(
  'Test.StepDependency',
) {}

it.effect('validates decoded callables lazily and keeps enrollments on malformed results', () =>
  Effect.gen(function* test() {
    const { pending, run } = fixture([{ request: enroll, requestId: first }]);
    const badReturn = rs.fn(() => {});
    const apply = rs.fn(() => Effect.void);
    const badSuccess = rs.fn(({ completeEnrollment }: StepInput) =>
      completeEnrollment([first], apply).pipe(Effect.as({})),
    );
    const decode = Schema.decodeUnknownEffect(RunnerStepsSchema<StepFailure, StepDependency>());
    const invalidReturn = yield* decode({ ...defaultSteps, plan: badReturn });
    const invalidSuccess = yield* decode({ ...defaultSteps, plan: badSuccess });
    expect(badReturn).not.toHaveBeenCalled();
    expect(badSuccess).not.toHaveBeenCalled();
    expect(
      Schema.is(CoreSearchProjectionUnavailable)(
        yield* Effect.flip(run(first, invalidReturn)).pipe(
          Effect.provideService(StepDependency, { check: Effect.void }),
        ),
      ),
    ).toBe(true);
    expect([...pending.keys()]).toEqual([first]);
    expect(
      Schema.is(CoreSearchProjectionUnavailable)(
        yield* Effect.flip(run(first, invalidSuccess)).pipe(
          Effect.provideService(StepDependency, { check: Effect.void }),
        ),
      ),
    ).toBe(true);
    expect([...pending.keys()]).toEqual([first]);
    expect(apply).not.toHaveBeenCalled();
    const check = rs.fn();
    const valid = yield* decode({
      ...defaultSteps,
      plan: (input: StepInput) =>
        Effect.service(StepDependency)
          .pipe(Effect.flatMap((dependency) => dependency.check))
          .pipe(Effect.andThen(defaultSteps.plan(input))),
    });
    expect(
      yield* Effect.flip(run(first, valid)).pipe(Effect.provideService(StepDependency, { check: Effect.sync(check) })),
    ).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 30_000 }));
    expect(pending.size).toBe(0);
    expect(check).toHaveBeenCalledTimes(1);
  }),
);

it.effect('only claims the verified seller even when the requested UUID is uppercase', () =>
  Effect.gen(function* test() {
    const { forScope, run } = fixture([{ request: enroll, requestId: first }]);
    const catchUp = rs.fn(complete);
    const steps = { ...defaultSteps, catchUp };
    expect(yield* Effect.flip(run(first, steps, 60_000, { sellerId: seller.toUpperCase() }))).toEqual(
      new OutboxWorkerDeferred({ wakeAtMs: 30_000 }),
    );
    expect(catchUp).toHaveBeenCalledTimes(1);
    expect(forScope.mock.calls.every(([scope]) => scope.legalEntityId === seller && scope.tenantId === tenantId)).toBe(
      true,
    );
    forScope.mockClear();
    expect(
      Schema.is(CoreSearchProjectionUnavailable)(yield* Effect.flip(run(first, steps, 60_000, { sellerId: tenantId }))),
    ).toBe(true);
    expect(forScope).not.toHaveBeenCalled();
  }),
);

const slowPlanner = () => {
  const scope = { sellingLegalEntityId: seller, tenantId };
  const applied = rs.fn();
  const basisCalls = rs.fn();
  const plan: RunnerSteps<StepFailure>['plan'] = ({ completeEnrollment, deadlineMs, requests, withLease }) =>
    planSlicesStep({
      apply: (decisions, ids) =>
        completeEnrollment(ids, () => Effect.asVoid(Effect.sync(applied.bind(undefined, decisions, ids)))),
      deadlineMs,
      enrollments: requests.map(({ request, requestId }) => ({ enrollment: request, requestId })),
      readBasis: (request) => {
        basisCalls(request.marketId);
        if (request.marketId === 'unavailable') {
          return Effect.sleep(1500).pipe(Effect.as({ outcome: 'UNAVAILABLE' as const }));
        }
        if (request.marketId === 'slow') {
          return Effect.never;
        }
        return Effect.sleep(1500).pipe(
          Effect.as({
            basis: {
              basisKey: 'fresh-basis',
              storefrontApplicationId: '5e000000-0000-4000-8000-000000000001',
              tuple: { ...request, ...scope },
            },
            outcome: 'ELIGIBLE_PROJECTION_BASIS' as const,
          }),
        );
      },
      readCompanies: noCompanies,
      readSlices: withLease(() => Effect.succeed([])),
      scope,
    });
  return { applied, basisCalls, steps: { ...defaultSteps, plan } };
};

it.effect('gives finite enrollment reads a full turn and drains exact groups across wakes', () =>
  Effect.gen(function* test() {
    const { pending, publish, run } = fixture([
      { request: enroll, requestId: enrollRequestId },
      { request: enroll, requestId: 'duplicate' },
      { request: enrollMarket('later'), requestId: laterRequestId },
    ]);
    const { applied, basisCalls, steps } = slowPlanner();
    const wake = Effect.flip(run(first, steps));
    const fiber = yield* wake.pipe(Effect.forkChild);
    yield* TestClock.adjust(2400);
    expect(yield* Fiber.join(fiber)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 3400 }));
    expect([...pending.keys()]).toEqual([laterRequestId]);
    expect(applied).toHaveBeenCalledExactlyOnceWith(
      [expect.objectContaining({ kind: 'PLAN' })],
      [enrollRequestId, 'duplicate'],
    );
    yield* TestClock.adjust(1000);
    const retry = yield* wake.pipe(Effect.forkChild);
    yield* TestClock.adjust(1500);
    expect(yield* Fiber.join(retry)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 34_900 }));
    expect(pending.size).toBe(0);
    expect(applied).toHaveBeenNthCalledWith(2, [expect.objectContaining({ kind: 'PLAN' })], [laterRequestId]);
    expect(basisCalls.mock.calls.flat()).toEqual(['cz', 'later', 'later']);
    expect(publish).not.toHaveBeenCalled();
  }),
);

it.effect('rotates a stuck enrollment before the owner read so later tuples get a subsequent turn', () =>
  Effect.gen(function* test() {
    const { pending, run } = fixture([
      { request: enrollMarket('slow'), requestId: enrollRequestId },
      { request: enrollMarket('later'), requestId: laterRequestId },
      { request: enrollMarket('unavailable'), requestId: 'unavailable' },
    ]);
    const { applied, basisCalls, steps } = slowPlanner();
    const wake = Effect.flip(run(first, steps));
    const fiber = yield* wake.pipe(Effect.forkChild);
    yield* TestClock.adjust(2400);
    yield* Fiber.join(fiber);
    expect(basisCalls.mock.calls.flat()).toEqual(['slow']);
    expect([...pending.keys()]).toEqual([laterRequestId, 'unavailable', enrollRequestId]);
    const retry = yield* wake.pipe(Effect.forkChild);
    yield* TestClock.adjust(2400);
    yield* Fiber.join(retry);
    expect(applied).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ kind: 'PLAN' })], [laterRequestId]);
    expect([...pending.keys()]).toEqual([enrollRequestId, 'unavailable']);
  }),
);

it.effect('gives the next tuple a full turn after a finite unavailable read', () =>
  Effect.gen(function* test() {
    const unavailableEnrollment = enrollMarket('unavailable');
    const { pending, publish, run } = fixture([
      { request: unavailableEnrollment, requestId: enrollRequestId },
      { request: enrollMarket('later'), requestId: laterRequestId },
    ]);
    const { applied, basisCalls, steps } = slowPlanner();
    const wake = Effect.flip(run(first, steps));
    const fiber = yield* wake.pipe(Effect.forkChild);
    yield* TestClock.adjust(2400);
    expect(yield* Fiber.join(fiber)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 2500 }));
    expect(basisCalls.mock.calls.flat()).toEqual(['unavailable']);
    expect(applied).not.toHaveBeenCalled();
    expect([...pending.keys()]).toEqual([laterRequestId, enrollRequestId]);
    const retry = yield* wake.pipe(Effect.forkChild);
    yield* TestClock.adjust(2400);
    yield* Fiber.join(retry);
    expect(basisCalls.mock.calls.flat()).toEqual(['unavailable', 'later', 'unavailable']);
    expect(applied).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ kind: 'PLAN' })], [laterRequestId]);
    expect([...pending.keys()]).toEqual([enrollRequestId]);
    expect(publish).not.toHaveBeenCalled();
  }),
);

const verifyLateRecovery = Effect.fn('Test.verifyLateProjectionRecovery')(function* verifyLateRecovery(
  tryMutation: boolean,
) {
  const { admit, pending, run } = fixture([{ request: rebuild, requestId: second }]);
  const entered = yield* Deferred.make<boolean>();
  const resume = yield* Deferred.make<boolean>();
  const mutate = rs.fn(complete);
  const build = rs.fn(complete);
  const reconcile = rs.fn(complete);
  const steps = {
    ...defaultSteps,
    buildRequestedLanes: build,
    catchUp: ({ withLease }: StepInput) =>
      Deferred.succeed(entered, true).pipe(
        Effect.andThen(Deferred.await(resume)),
        Effect.andThen(tryMutation ? withLease(mutate) : complete()),
      ),
    reconcile,
  };
  const active = yield* Effect.flip(run(second, steps)).pipe(Effect.forkChild);
  yield* Deferred.await(entered);
  yield* admit({ request: recover, requestId: first });
  yield* run(first, defaultSteps);
  yield* Deferred.succeed(resume, true);
  expect(yield* Fiber.join(active)).toEqual(new OutboxWorkerDeferred({ wakeAtMs: 1000 }));
  expect([...pending.keys()]).toEqual([second, first]);
  expect(mutate).not.toHaveBeenCalled();
  expect(build).not.toHaveBeenCalled();
  expect(reconcile).not.toHaveBeenCalled();
});

it.effect('stops in-flight ordinary mutations and later turns when another delivery queues recovery', () =>
  verifyLateRecovery(true).pipe(Effect.andThen(verifyLateRecovery(false))),
);
