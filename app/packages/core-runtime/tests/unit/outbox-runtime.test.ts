import { Context, DateTime, Deferred, Effect, Fiber, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineOutboxWorker } from '../../src/outbox/definition.ts';
import type { OutboxWorkerHandler, OutboxWorkerRegistration } from '../../src/outbox/definition.ts';
import { OutboxClaimLostError, OutboxWorkerDescriptorError } from '../../src/outbox/errors.ts';
import type { OutboxClaim, OutboxFailureStatus, OutboxRepositoryService } from '../../src/outbox/repository.ts';
import { makeOutboxRuntime } from '../../src/outbox/runtime.ts';

const TestHandlerFailureContract = Schema.TaggedStruct('TestHandlerFailure', {
  reason: Schema.String,
});
type TestHandlerFailureSelf = typeof TestHandlerFailureContract.Type;
const TestHandlerFailure = Schema.TaggedError<TestHandlerFailureSelf>()('TestHandlerFailure', {
  reason: Schema.String,
});

class TestWorkerDependency extends Context.Service<
  TestWorkerDependency,
  { readonly record: (messageId: string) => void }
>()('@app/core-runtime/tests/unit/outbox-runtime.test/TestWorkerDependency') {}

const MessageKey = Schema.String.pipe(Schema.brand('MessageKey'));
// Deliberately invalidate a genuine Date so the runtime must reject malformed injected time.
const invalidOriginFixture = DateTime.toDateUtc(DateTime.makeUnsafe(0));
invalidOriginFixture.setTime(Number.NaN);

const retryPolicy = {
  initialBackoffMs: 0,
  maxAttempts: 2,
  maxBackoffMs: 0,
  multiplier: 1,
} as const;

const claim = (attemptNumber = 1, payloadJson?: OutboxClaim['payloadJson']): OutboxClaim => ({
  actorPrincipalId: '10000000-0000-4000-8000-000000000010',
  attemptId: `attempt-${attemptNumber}`,
  attemptNumber,
  claimId: `runtime:claim-${attemptNumber}`,
  consumerModuleKey: 'consumer',
  correlationId: 'correlation-1',
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  messageId: 'message-1',
  payloadJson: payloadJson === undefined ? { messageKey: 'message-1' } : payloadJson,
  producerModuleKey: 'producer',
  retryPolicy,
  tenantId: 'tenant-1',
  tenantSequenceNo: 7n,
  topic: 'producer.message-created',
  workerKey: 'consumer.logger',
});

const worker = <HandlerError, HandlerRequirements = never>(
  handler: OutboxWorkerHandler<{ readonly messageKey: typeof MessageKey.Type }, HandlerError, HandlerRequirements>,
) =>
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
      leaseDurationMs: 30_000,
      payloadSchema: Schema.Struct({ messageKey: MessageKey }),
      producerModuleKey: 'producer',
      retryPolicy,
      topic: 'producer.message-created',
      workerKey: 'consumer.logger',
    },
    handler,
  );

interface RepositoryProbe {
  readonly claimedAt: Date[];
  readonly completed: OutboxClaim[];
  readonly completedAt: Date[];
  readonly failed: { readonly claim: OutboxClaim; readonly message: string }[];
  readonly failedAt: Date[];
  readonly matchedRevisions: string[];
}

interface ControlledRepository {
  readonly probe: RepositoryProbe;
  readonly service: OutboxRepositoryService;
}

const repository = (
  options: {
    readonly claims?: readonly OutboxClaim[];
    readonly completeError?: OutboxClaimLostError;
    readonly failureStatuses?: readonly OutboxFailureStatus[];
    readonly match?: {
      readonly deliveriesCreated: number;
      readonly messagesMatched: number;
    };
  } = {},
): ControlledRepository => {
  const claims = [...(options.claims ?? [])];
  const failureStatuses = [...(options.failureStatuses ?? [])];
  const probe: RepositoryProbe = {
    claimedAt: [],
    completed: [],
    completedAt: [],
    failed: [],
    failedAt: [],
    matchedRevisions: [],
  };
  return {
    probe,
    service: {
      claimNext: (_registrations, _owner, now) =>
        Effect.sync(() => {
          probe.claimedAt.push(now);
          return Option.fromNullishOr(claims.shift());
        }),
      complete: (claimed, now) => {
        if (options.completeError !== undefined) {
          return Effect.fail(options.completeError);
        }
        return Effect.sync(() => {
          probe.completedAt.push(now);
          probe.completed.push(claimed);
        });
      },
      fail: (claimed, message, now) =>
        Effect.sync(() => {
          probe.failedAt.push(now);
          probe.failed.push({ claim: claimed, message });
          return failureStatuses.shift() ?? 'pending';
        }),
      matchUnmatched: (revision) =>
        Effect.sync(() => {
          probe.matchedRevisions.push(revision);
          return options.match ?? { deliveriesCreated: 0, messagesMatched: 0 };
        }),
    },
  };
};

type NoRequirementsWorker = OutboxWorkerRegistration<Schema.ConstraintDecoder<unknown>, string, string, unknown>;

interface WorkerInvocation {
  readonly context: Parameters<OutboxWorkerHandler<{ readonly messageKey: string }, never>>[1];
  readonly payload: { readonly messageKey: string };
}

const run = (service: OutboxRepositoryService, registration: NoRequirementsWorker = worker(() => Effect.void)) =>
  makeOutboxRuntime(service).runCycle({
    claimOwner: 'unit-runtime',
    compositionRevision: 'a'.repeat(64),
    registrations: [registration],
    subscriptions: [registration.descriptor],
  });

it.effect('owner-local cycles do not perform global matching', () =>
  Effect.gen(function* ownerLocalCycle() {
    const controlled = repository({
      match: { deliveriesCreated: 0, messagesMatched: 2 },
    });

    expect(yield* run(controlled.service)).toEqual({
      claimed: 0,
      dead: 0,
      deliveriesCreated: 0,
      failed: 0,
      messagesMatched: 0,
      retried: 0,
      succeeded: 0,
    });
    expect(controlled.probe.completed).toEqual([]);
    expect(controlled.probe.failed).toEqual([]);
  }),
);

it.effect('matches messages only through the explicit complete Core authority revision', () =>
  Effect.gen(function* explicitMatcherSnapshot() {
    const controlled = repository({
      match: { deliveriesCreated: 3, messagesMatched: 2 },
    });
    const result = yield* makeOutboxRuntime(controlled.service).matchMessages({
      compositionRevision: 'a'.repeat(64),
    });

    expect(result).toEqual({ deliveriesCreated: 3, messagesMatched: 2 });
    expect(controlled.probe.matchedRevisions).toEqual(['a'.repeat(64)]);
  }),
);

it.effect('rejects malformed composition authority before touching unmatched messages', () =>
  Effect.gen(function* malformedAuthorityRevision() {
    const controlled = repository();
    const error = yield* Effect.flip(
      makeOutboxRuntime(controlled.service).matchMessages({
        compositionRevision: 'unapproved',
      }),
    );
    expect(Schema.is(OutboxWorkerDescriptorError)(error)).toBe(true);
    expect(controlled.probe.matchedRevisions).toEqual([]);
  }),
);

it.effect('rejects an owner-local worker missing from the installed subscription catalog', () =>
  Effect.gen(function* missingInstalledSubscription() {
    const controlled = repository();
    const registration = worker(() => Effect.void);
    const error = yield* Effect.flip(
      makeOutboxRuntime(controlled.service).runCycle({
        claimOwner: 'unit-runtime',
        compositionRevision: 'a'.repeat(64),
        registrations: [registration],
        subscriptions: [],
      }),
    );

    expect(Schema.is(OutboxWorkerDescriptorError)(error)).toBe(true);
  }),
);

it.effect('retains the declared subscription validation failure before claiming work', () =>
  Effect.gen(function* preserveSubscriptionFailure() {
    const controlled = repository();
    const registration = worker(() => Effect.void);
    const error = yield* Effect.flip(
      makeOutboxRuntime(controlled.service).runCycle({
        claimOwner: 'unit-runtime',
        compositionRevision: 'a'.repeat(64),
        registrations: [registration],
        subscriptions: [registration.descriptor, registration.descriptor],
      }),
    );

    expect(Schema.is(OutboxWorkerDescriptorError)(error)).toBe(true);
    expect(error).toMatchObject({
      code: 'outbox_worker_descriptor_invalid',
    });
    expect(controlled.probe.claimedAt).toEqual([]);
  }),
);

it.effect('rejects deployed owner descriptors without a matching local worker registration', () =>
  Effect.gen(function* missingLocalRegistration() {
    const controlled = repository();
    const registration = worker(() => Effect.void);
    const error = yield* Effect.flip(
      makeOutboxRuntime(controlled.service).runCycle({
        claimOwner: 'unit-runtime',
        compositionRevision: 'a'.repeat(64),
        registrations: [registration],
        subscriptions: [
          registration.descriptor,
          {
            ...registration.descriptor,
            entrypoint: defineTenantModuleEntrypoint({
              access: 'background',
              authorization: { kind: 'owner_local_background' },
              entrypointKey: 'consumer.second-worker',
              moduleKey: registration.descriptor.consumerModuleKey,
              role: 'worker',
            }),
            workerKey: 'consumer.second-worker',
          },
        ],
      }),
    );

    expect(Schema.is(OutboxWorkerDescriptorError)(error)).toBe(true);
  }),
);

it.effect('decodes a published payload, supplies exact context, and completes success', () =>
  Effect.gen(function* successfulDelivery() {
    const selected = claim();
    const controlled = repository({ claims: [selected] });
    let observed: WorkerInvocation | undefined;
    const registration = worker((payload, context) =>
      Effect.sync(() => {
        observed = { context, payload };
      }),
    );

    const result = yield* run(controlled.service, registration);

    expect(result.succeeded).toBe(1);
    expect(controlled.probe.completed).toEqual([selected]);
    expect(controlled.probe.failed).toEqual([]);
    expect(observed).toEqual({
      context: {
        actorPrincipalId: '10000000-0000-4000-8000-000000000010',
        attemptNumber: 1,
        claimId: 'runtime:claim-1',
        compositionRevision: 'a'.repeat(64),
        consumerModuleKey: 'consumer',
        correlationId: 'correlation-1',
        deliveryId: 'delivery-1',
        domainEventId: 'event-1',
        legalEntityScope: 'required',
        messageId: 'message-1',
        producerModuleKey: 'producer',
        tenantId: 'tenant-1',
        tenantSequenceNo: 7n,
        topic: 'producer.message-created',
        workerKey: 'consumer.logger',
      },
      payload: { messageKey: 'message-1' },
    });
  }),
);

it.effect('hands the originating action invocation of a claim to the worker as its originator (D7)', () =>
  Effect.gen(function* originatorOfClaim() {
    const originator = '20000000-0000-4000-8000-000000000021';
    const controlled = repository({ claims: [{ ...claim(), originatorInvocationId: originator }] });
    let observed: { readonly originatorInvocationId?: string } | undefined;
    const registration = worker((_payload, context) =>
      Effect.sync(() => {
        observed = context;
      }),
    );

    yield* run(controlled.service, registration);

    expect(observed?.originatorInvocationId).toBe(originator);
  }),
);

it.effect('leaves the originator absent when the claimed event names no action invocation (D7)', () =>
  Effect.gen(function* noOriginatorForSystemEvent() {
    const controlled = repository({ claims: [claim()] });
    let observed: { readonly originatorInvocationId?: string } | undefined;
    const registration = worker((_payload, context) =>
      Effect.sync(() => {
        observed = context;
      }),
    );

    yield* run(controlled.service, registration);

    expect(observed).toBeDefined();
    expect(observed?.originatorInvocationId).toBeUndefined();
    expect(Object.keys(observed ?? {})).not.toContain('originatorInvocationId');
  }),
);

it.effect("hands the company the claimed event's invocation acted in to the worker, and only when it names one", () =>
  Effect.gen(function* originatorCompanyOfClaim() {
    const company = '30000000-0000-4000-8000-000000000031';
    const controlled = repository({ claims: [{ ...claim(), originatorLegalEntityId: company }, claim()] });
    const observed: { readonly originatorLegalEntityId?: string }[] = [];
    const registration = worker((_payload, context) =>
      Effect.sync(() => {
        observed.push(context);
      }),
    );

    yield* run(controlled.service, registration);

    expect(observed.map((context) => context.originatorLegalEntityId)).toEqual([company, undefined]);
    expect(Object.keys(observed[1] ?? {})).not.toContain('originatorLegalEntityId');
  }),
);

it.effect('runs a worker with Effect services provided by its owning MicroVertical host', () =>
  Effect.gen(function* ownerProvidedServices() {
    const selected = { ...claim(), workerKey: 'consumer.layered-logger' };
    const controlled = repository({ claims: [selected] });
    const observed: string[] = [];
    const registration = defineOutboxWorker(
      {
        consumerModuleKey: 'consumer',
        entrypoint: defineTenantModuleEntrypoint({
          access: 'background',
          authorization: { kind: 'owner_local_background' },
          entrypointKey: 'consumer.layered-logger',
          moduleKey: 'consumer',
          role: 'worker',
        }),
        leaseDurationMs: 30_000,
        payloadSchema: Schema.Struct({ messageKey: MessageKey }),
        producerModuleKey: 'producer',
        retryPolicy,
        topic: 'producer.message-created',
        workerKey: 'consumer.layered-logger',
      },
      (_payload, context) =>
        TestWorkerDependency.pipe(Effect.flatMap(({ record }) => Effect.sync(() => record(context.messageId)))),
    );

    const result = yield* makeOutboxRuntime(controlled.service)
      .runCycle({
        claimOwner: 'unit-runtime',
        compositionRevision: 'a'.repeat(64),
        registrations: [registration],
        subscriptions: [registration.descriptor],
      })
      .pipe(
        Effect.provideService(TestWorkerDependency, {
          record: (messageId) => observed.push(messageId),
        }),
      );

    expect(result.succeeded).toBe(1);
    expect(observed).toEqual(['message-1']);
  }),
);

it.effect('records decode failures as retries without calling the handler or completion', () =>
  Effect.gen(function* decodeFailure() {
    const controlled = repository({
      claims: [claim(1, { messageKey: 42 })],
      failureStatuses: ['pending'],
    });
    let calls = 0;

    const result = yield* run(
      controlled.service,
      worker(() => Effect.sync(() => (calls += 1))),
    );

    expect(calls).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.retried).toBe(1);
    expect(controlled.probe.completed).toEqual([]);
    expect(controlled.probe.failed[0]?.message).toMatch(/\S/u);
  }),
);

it.effect('classifies declared failures, defects, retry exhaustion, and never completes them', () =>
  Effect.gen(function* failureClassification() {
    const declared = repository({
      claims: [claim()],
      failureStatuses: ['pending'],
    });
    const declaredResult = yield* run(
      declared.service,
      worker(() => Effect.fail(new TestHandlerFailure({ reason: 'secret typed detail' }))),
    );
    expect(declaredResult.retried).toBe(1);
    expect(declared.probe.failed[0]?.message).toMatch(/\S/u);

    const defect = repository({
      claims: [claim(2)],
      failureStatuses: ['dead'],
    });
    const defectResult = yield* run(
      defect.service,
      worker(() => Effect.die(new Error('database password must not be stored'))),
    );
    expect(defectResult.dead).toBe(1);
    expect(defect.probe.failed[0]?.message).toMatch(/\S/u);
    expect(defect.probe.failed[0]?.message).not.toMatch(/password/u);
    expect(declared.probe.completed).toEqual([]);
    expect(defect.probe.completed).toEqual([]);
  }),
);

it.effect('surfaces stale-claim finalization and leaves checkpoint responsibility with the repository', () =>
  Effect.gen(function* staleClaimFinalization() {
    const controlled = repository({
      claims: [claim()],
      completeError: new OutboxClaimLostError({
        code: 'outbox_claim_lost',
        reason: 'stale test claim',
      }),
    });

    const error = yield* Effect.flip(run(controlled.service));
    expect(Schema.is(OutboxClaimLostError)(error)).toBe(true);
    expect(controlled.probe.failed).toEqual([]);
  }),
);

it.effect('reads fresh default clock time for each sequential claim and completion', () =>
  Effect.gen(function* sequentialDefaultOperationTimes() {
    const start = (yield* DateTime.nowAsDate).getTime();
    const controlled = repository({ claims: Array.from({ length: 5 }, () => claim()) });
    const registration = worker(() => TestClock.adjust('8 seconds'));
    const result = yield* makeOutboxRuntime(controlled.service).runCycle({
      claimOwner: 'unit-runtime',
      compositionRevision: 'a'.repeat(64),
      maxDeliveries: 5,
      registrations: [registration],
      subscriptions: [registration.descriptor],
    });
    expect(result.succeeded).toBe(5);
    expect(controlled.probe.claimedAt.map((date) => date.getTime() - start)).toEqual([0, 8000, 16_000, 24_000, 32_000]);
    expect(controlled.probe.completedAt.map((date) => date.getTime() - start)).toEqual([
      8000, 16_000, 24_000, 32_000, 40_000,
    ]);
  }),
);

it.effect('keeps an explicit clock override fixed across claims and success/failure settlement', () =>
  Effect.gen(function* fixedClockOverride() {
    const now = DateTime.toDateUtc(DateTime.makeUnsafe('2026-10-19T10:00:00Z'));
    const originalOverride = now.getTime();
    const start = (yield* DateTime.nowAsDate).getTime();
    const controlled = repository({ claims: Array.from({ length: 3 }, () => claim()) });
    let handled = 0;
    const registration = worker(() =>
      Effect.gen(function* delayedOutcomeWithFixedOverride() {
        handled += 1;
        yield* TestClock.adjust('8 seconds');
        if (handled === 3) {
          return yield* new TestHandlerFailure({ reason: 'private failure' });
        }
        return yield* Effect.void;
      }),
    );
    const result = yield* makeOutboxRuntime(controlled.service).runCycle({
      claimOwner: 'unit-runtime',
      compositionRevision: 'a'.repeat(64),
      maxDeliveries: 3,
      now,
      registrations: [registration],
      subscriptions: [registration.descriptor],
    });
    expect(result).toMatchObject({ claimed: 3, failed: 1, retried: 1, succeeded: 2 });
    expect((yield* DateTime.nowAsDate).getTime() - start).toBe(24_000);
    expect(controlled.probe.claimedAt.map((date) => date.getTime())).toEqual([
      originalOverride,
      originalOverride,
      originalOverride,
    ]);
    expect(controlled.probe.completedAt.map((date) => date.getTime())).toEqual([originalOverride, originalOverride]);
    expect(controlled.probe.failedAt.map((date) => date.getTime())).toEqual([originalOverride]);
    expect(now.getTime()).toBe(originalOverride);
  }),
);

for (const outcome of ['declared', 'defect', 'decode'] as const) {
  it.effect(`uses later ${outcome} failure time instead of cycle start`, () =>
    Effect.gen(function* laterFailureTime() {
      const start = (yield* DateTime.nowAsDate).getTime();
      const controlled = repository({
        claims: [claim(), claim(2, outcome === 'decode' ? { messageKey: 42 } : undefined)],
      });
      let calls = 0;
      const registration = worker(() =>
        Effect.gen(function* delayedOutcome() {
          calls += 1;
          yield* TestClock.adjust('8 seconds');
          if (calls > 1) {
            return yield* outcome === 'declared'
              ? Effect.fail(new TestHandlerFailure({ reason: 'private failure' }))
              : Effect.die(new Error('private defect'));
          }
          return yield* Effect.void;
        }),
      );
      const result = yield* makeOutboxRuntime(controlled.service).runCycle({
        claimOwner: 'unit-runtime',
        compositionRevision: 'a'.repeat(64),
        maxDeliveries: 2,
        registrations: [registration],
        subscriptions: [registration.descriptor],
      });
      expect(result.succeeded).toBe(1);
      expect(result.failed).toBe(1);
      expect(controlled.probe.claimedAt.map((date) => date.getTime() - start)).toEqual([0, 8000]);
      expect(controlled.probe.completedAt.map((date) => date.getTime() - start)).toEqual([8000]);
      expect(controlled.probe.failedAt.map((date) => date.getTime() - start)).toEqual([
        outcome === 'decode' ? 8000 : 16_000,
      ]);
      expect(calls).toBe(outcome === 'decode' ? 1 : 2);
      expect(controlled.probe.failed[0]?.message).not.toMatch(/private/u);
    }),
  );
}

it.effect('rejects an invalid explicit clock override before repository operations', () =>
  Effect.gen(function* invalidClockOrigin() {
    const controlled = repository({ claims: [claim()] });
    const registration = worker(() => Effect.void);
    const error = yield* Effect.flip(
      makeOutboxRuntime(controlled.service).runCycle({
        claimOwner: 'unit-runtime',
        compositionRevision: 'a'.repeat(64),
        now: invalidOriginFixture,
        registrations: [registration],
        subscriptions: [registration.descriptor],
      }),
    );
    expect(Schema.is(OutboxWorkerDescriptorError)(error)).toBe(true);
    expect(controlled.probe.claimedAt).toEqual([]);
  }),
);

it.effect('leaves an interrupted handler unfinalized for lease recovery', () =>
  Effect.gen(function* interruptedHandler() {
    const controlled = repository({ claims: [claim()] });
    const entered = yield* Deferred.make<null>();
    const running = yield* run(
      controlled.service,
      worker(() => Deferred.succeed(entered, null).pipe(Effect.andThen(Effect.never))),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* TestClock.adjust('1 second');
    yield* Fiber.interrupt(running);
    expect(controlled.probe.completed).toEqual([]);
    expect(controlled.probe.failed).toEqual([]);
  }),
);

const concurrentWorker = (concurrency: number, handler: OutboxWorkerHandler<{ readonly messageKey: string }, never>) =>
  defineOutboxWorker(
    {
      concurrency,
      consumerModuleKey: 'consumer',
      entrypoint: defineTenantModuleEntrypoint({
        access: 'background',
        authorization: { kind: 'owner_local_background' },
        entrypointKey: 'consumer.logger',
        moduleKey: 'consumer',
        role: 'worker',
      }),
      leaseDurationMs: 30_000,
      payloadSchema: Schema.Struct({ messageKey: MessageKey }),
      producerModuleKey: 'producer',
      retryPolicy,
      topic: 'producer.message-created',
      workerKey: 'consumer.logger',
    },
    handler,
  );

it.effect('runs as many deliveries of a worker at once as its declared concurrency', () =>
  Effect.gen(function* concurrentLanes() {
    const controlled = repository({ claims: Array.from({ length: 6 }, () => claim()) });
    const allEntered = yield* Deferred.make<null>();
    let inFlight = 0;
    let peak = 0;
    // Each handler waits until three run together: a sequential loop would never open the gate.
    const registration = concurrentWorker(3, () =>
      Effect.sync(() => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return inFlight;
      }).pipe(
        Effect.flatMap((running) => (running === 3 ? Deferred.succeed(allEntered, null) : Effect.void)),
        Effect.andThen(Deferred.await(allEntered)),
        Effect.andThen(
          Effect.sync(() => {
            inFlight -= 1;
          }),
        ),
      ),
    );
    const result = yield* run(controlled.service, registration);
    expect(result).toMatchObject({ claimed: 6, failed: 0, succeeded: 6 });
    expect(peak).toBe(3);
    expect(controlled.probe.completed).toHaveLength(6);
  }),
);

it.effect('shares the delivery budget of a cycle between the lanes of a concurrent worker', () =>
  Effect.gen(function* sharedBudget() {
    const controlled = repository({ claims: Array.from({ length: 5 }, () => claim()) });
    const registration = concurrentWorker(3, () => Effect.void);
    const result = yield* makeOutboxRuntime(controlled.service).runCycle({
      claimOwner: 'unit-runtime',
      compositionRevision: 'a'.repeat(64),
      maxDeliveries: 2,
      registrations: [registration],
      subscriptions: [registration.descriptor],
    });
    expect(result).toMatchObject({ claimed: 2, succeeded: 2 });
    expect(controlled.probe.claimedAt).toHaveLength(2);
  }),
);

it.effect('lets every lane settle its delivery before a failed lane ends the cycle', () =>
  Effect.gen(function* laneFailure() {
    const controlled = repository({ claims: [claim(1), claim(2)] });
    const lost = new OutboxClaimLostError({ code: 'outbox_claim_lost', reason: 'lost' });
    const release = yield* Deferred.make<null>();
    const service: OutboxRepositoryService = {
      ...controlled.service,
      complete: (claimed, now) =>
        claimed.attemptNumber === 1
          ? Effect.fail(lost)
          : controlled.service.complete(claimed, now).pipe(Effect.andThen(Deferred.succeed(release, null))),
    };
    // The first delivery loses its claim at once; the second is still in its handler and must finish.
    const registration = concurrentWorker(2, (_payload, context) =>
      context.attemptNumber === 1 ? Effect.void : Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow)),
    );
    const failure = yield* run(service, registration).pipe(Effect.flip);
    expect(failure).toBe(lost);
    expect(controlled.probe.completed.map(({ attemptNumber }) => attemptNumber)).toEqual([2]);
    expect(yield* Deferred.isDone(release)).toBe(true);
  }),
);

it('refuses a worker concurrency outside one through thirty-two', () => {
  expect(() => concurrentWorker(0, () => Effect.void)).toThrow(OutboxWorkerDescriptorError);
  expect(() => concurrentWorker(33, () => Effect.void)).toThrow(OutboxWorkerDescriptorError);
});
