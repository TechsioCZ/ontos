import {
  ConfigProvider,
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Logger,
  Metric,
  Option,
  References,
  Schema,
  Tracer,
} from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineOutboxWorker } from '../../src/outbox/definition.ts';
import type { OutboxWorkerHandler, OutboxWorkerRegistration } from '../../src/outbox/definition.ts';
import { OutboxClaimLostError, OutboxWorkerDeferred, OutboxWorkerDescriptorError } from '../../src/outbox/errors.ts';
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
      checkClaim: () => Effect.void,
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
      renew: () => Effect.die(new Error('A worker that declares no maxClaimDurationMs is never renewed')),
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

const jobConfig = ConfigProvider.fromUnknown({
  ONTOS_MAPLE_ENDPOINT: 'https://example.invalid',
  ONTOS_MAPLE_INGEST_KEY: 'synthetic-key',
});

const jobCapture = () => {
  const events: Effect.Success<typeof References.CurrentLogAnnotations>[] = [];
  const spans: Tracer.Span[] = [];
  const logger = Logger.make(({ fiber, message }) => {
    if (Array.isArray(message) && message.includes('ontos.job.completed')) {
      events.push(fiber.getRef(References.CurrentLogAnnotations));
    }
  });
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      if (span.name === 'outbox.consume' || span.name === 'worker.job') {
        spans.push(span);
      }
      return span;
    },
  });
  return { events, logger, spans, tracer };
};

it.effect('returns an interrupted handler without acknowledging completion', () =>
  Effect.gen(function* interruptedHandler() {
    const { events, logger } = jobCapture();
    const controlled = repository({ claims: [claim()] });
    const entered = yield* Deferred.make<null>();
    const running = yield* run(
      controlled.service,
      worker(() => Deferred.succeed(entered, null).pipe(Effect.andThen(Effect.never))),
    ).pipe(Effect.withLogger(logger), Effect.forkChild);
    yield* Deferred.await(entered);
    yield* TestClock.adjust('1 second');
    yield* Fiber.interrupt(running);
    expect(controlled.probe.completed).toEqual([]);
    expect(controlled.probe.failed).toHaveLength(1);
    expect(controlled.probe.failed[0]?.message).toContain('planned stop');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ 'ontos.duration_ms': 1000, 'ontos.outcome': 'interrupted' });
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, jobConfig),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);

it.effect('observes one independent attempt per claim including retry, exhaustion, and old messages', () =>
  Effect.gen(function* observeDeliveries() {
    const { events, logger, spans, tracer } = jobCapture();
    const controlled = repository({
      claims: [
        { ...claim(), messageCreatedAt: DateTime.toDateUtc(DateTime.makeUnsafe(-2500)), tenantId: 'private-a' },
        { ...claim(1, { messageKey: 42 }), tenantId: 'private-b' },
        { ...claim(2), tenantId: 'private-b' },
      ],
      failureStatuses: ['pending', 'dead'],
    });
    let calls = 0;
    const registration = worker(() => {
      calls += 1;
      return calls === 1 ? Effect.void : Effect.die(new Error('private-defect'));
    });
    const cycle = yield* run(controlled.service, registration).pipe(
      Effect.annotateLogs('claimOwner', 'private-owner'),
      Effect.withLogger(logger),
      Effect.withTracer(tracer),
      Effect.provideService(Metric.CurrentMetricAttributes, { tenant: 'private-tenant' }),
    );
    expect(calls).toBe(2);
    expect(controlled.probe.completed).toHaveLength(1);
    expect(controlled.probe.failed).toHaveLength(2);
    expect(cycle).toMatchObject({ claimed: 3, dead: 1, retried: 1, succeeded: 1 });
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      'ontos.job': 'outbox-delivery',
      'ontos.job.attempt': 1,
      'ontos.job.lag_ms': 2500,
      'ontos.outcome': 'success',
    });
    expect(events[1]).toMatchObject({ 'ontos.job.error': 'decode', 'ontos.outcome': 'retry' });
    expect(events[1]).not.toHaveProperty(['ontos.job.lag_ms']);
    expect(events[2]).toMatchObject({ 'ontos.job.attempt': 2, 'ontos.job.error': 'defect', 'ontos.outcome': 'dead' });
    expect(spans.map((span) => span.attributes.get('ontos.outcome'))).toEqual(['success', 'retry', 'dead']);
    expect(spans.every((span) => span.kind === 'consumer' && Option.isNone(span.parent))).toBe(true);
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(3);
    const metrics = (yield* Metric.snapshot).filter((metric) => metric.id.startsWith('ontos.job.'));
    expect(metrics.filter((metric) => metric.id === 'ontos.job.attempts')).toHaveLength(3);
    expect(metrics.find((metric) => metric.id === 'ontos.job.lag')?.state).toMatchObject({ count: 1, sum: 2.5 });
    for (const fields of [...events, ...metrics.map((metric) => metric.attributes)]) {
      expect(Object.values(fields ?? {}).join(' ')).not.toMatch(/private|message-1|consumer.logger/u);
    }
    for (const metric of metrics) {
      expect(
        Object.keys(metric.attributes ?? {}).every((key) => ['unit', 'ontos.job', 'ontos.outcome'].includes(key)),
      ).toBe(true);
    }
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, jobConfig),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);

it.effect('leaves settlement failure intact and reports the matched batch only once', () =>
  Effect.gen(function* observeSettlementFailure() {
    const { events, logger } = jobCapture();
    const lost = new OutboxClaimLostError({ code: 'outbox_claim_lost', reason: 'private' });
    const controlled = repository({
      claims: [claim()],
      completeError: lost,
      match: { deliveriesCreated: 4, messagesMatched: 2 },
    });
    expect(yield* run(controlled.service).pipe(Effect.withLogger(logger), Effect.flip)).toBe(lost);
    expect(controlled.probe.failed).toHaveLength(0);
    yield* makeOutboxRuntime(controlled.service)
      .matchMessages({ compositionRevision: 'a'.repeat(64) })
      .pipe(Effect.withLogger(logger));
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ 'ontos.outcome': 'failure' });
    expect(events[1]).toMatchObject({
      'ontos.job': 'outbox-match',
      'ontos.job.batch_size': 2,
      'ontos.outcome': 'success',
    });
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, jobConfig),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);

it.effect('observes exactly one successful delivery without any exporter settings', () =>
  Effect.gen(function* defaultJobTelemetry() {
    const { events, logger, spans, tracer } = jobCapture();
    const controlled = repository({ claims: [claim()] });
    yield* run(controlled.service).pipe(Effect.withLogger(logger), Effect.withTracer(tracer));
    expect(controlled.probe.completed).toHaveLength(1);
    expect(events).toMatchObject([{ 'ontos.job': 'outbox-delivery', 'ontos.outcome': 'success' }]);
    expect(spans.map((span) => span.name)).toEqual(['outbox.consume']);
    const attempts = (yield* Metric.snapshot).filter((metric) => metric.id === 'ontos.job.attempts');
    expect(attempts).toMatchObject([{ state: { count: 1 } }]);
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);

it.effect('records an owner-requested wake separately from failed deliveries', () =>
  Effect.gen(function* observeDeferral() {
    const { events, logger } = jobCapture();
    const controlled = repository({ claims: [claim()] });
    const registration = defineOutboxWorker({ ...worker(() => Effect.void).descriptor, maxDeferralMs: 2000 }, () =>
      Effect.fail(new OutboxWorkerDeferred({ wakeAtMs: 1000 })),
    );
    const cycle = yield* run(controlled.service, registration).pipe(Effect.withLogger(logger));
    expect(cycle).toMatchObject({ claimed: 1, failed: 0, retried: 1, succeeded: 0 });
    expect(controlled.probe.failed).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.['ontos.outcome']).toBe('deferred');
    expect(events[0]?.['ontos.job.error']).toBeUndefined();
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, jobConfig),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);
