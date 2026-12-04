import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Logger,
  Match,
  Option,
  Predicate,
  References,
  Schema,
  Tracer,
} from 'effect';
import { expect, it } from 'effect-rstest';

import { PersistenceFailure } from '../../src/database/persistence-failure.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineOutboxWorker } from '../../src/outbox/definition.ts';
import type { OutboxWorkerHandler } from '../../src/outbox/definition.ts';
import type { OutboxClaim, OutboxRepositoryService } from '../../src/outbox/repository.ts';
import { makeOutboxRuntime } from '../../src/outbox/runtime.ts';

// Outbox log messages, logged causes, log annotations and span names, attributes, events, status and exit identify a
// delivery; they must never carry the payload, a handler error or a driver diagnostic. A failed span's exit is read the
// way an OpenTelemetry exporter reads it: the pretty cause plus every error's message and stack with its causes.
const SECRET = 'outbox-telemetry-secret-7f3a';

const HandlerFailure = Schema.TaggedError<{ readonly _tag: 'HandlerFailure'; readonly reason: string }>()(
  'HandlerFailure',
  { reason: Schema.String },
);

const MessageKey = Schema.String.pipe(Schema.brand('MessageKey'));

const retryPolicy = { initialBackoffMs: 0, maxAttempts: 2, maxBackoffMs: 0, multiplier: 1 } as const;

const claim = (payloadJson: OutboxClaim['payloadJson']): OutboxClaim => ({
  actorPrincipalId: '10000000-0000-4000-8000-000000000010',
  attemptId: 'attempt-1',
  attemptNumber: 1,
  claimId: 'runtime:claim-1',
  consumerModuleKey: 'consumer',
  correlationId: 'correlation-1',
  deliveryId: 'delivery-1',
  domainEventId: 'event-1',
  messageId: 'message-1',
  payloadJson,
  producerModuleKey: 'producer',
  retryPolicy,
  tenantId: 'tenant-1',
  tenantSequenceNo: 7n,
  topic: 'producer.message-created',
  workerKey: 'consumer.logger',
});

const worker = (handler: OutboxWorkerHandler<{ readonly messageKey: typeof MessageKey.Type }, unknown>) =>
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

const repository = (selected: OutboxClaim, completeFailsWithSecret: boolean): OutboxRepositoryService => {
  const claims = [selected];
  return {
    claimNext: () => Effect.sync(() => Option.fromNullishOr(claims.shift())),
    complete: () =>
      completeFailsWithSecret
        ? Effect.fail(new PersistenceFailure({ cause: new Error(SECRET), reason: SECRET }))
        : Effect.void,
    fail: () => Effect.succeed('pending'),
    matchUnmatched: () => Effect.succeed({ deliveriesCreated: 0, messagesMatched: 0 }),
  };
};

const recordingTracer = (spans: Tracer.NativeSpan[]): Tracer.Tracer =>
  Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });

const scenarios = [
  { handler: () => Effect.void, name: 'success', payload: { messageKey: SECRET } },
  { handler: () => Effect.void, name: 'payload decode failure', payload: { messageKey: { nested: SECRET } } },
  {
    handler: () => Effect.fail(new HandlerFailure({ reason: SECRET })),
    name: 'declared handler failure',
    payload: { messageKey: SECRET },
  },
  { handler: () => Effect.die(new Error(SECRET)), name: 'handler defect', payload: { messageKey: SECRET } },
  {
    completeFailsWithSecret: true,
    handler: () => Effect.void,
    name: 'persistence failure',
    payload: { messageKey: SECRET },
  },
] as const;

/** The captured log entries and span names, attributes, events and status as one searchable text; timestamps are bigint. */
const telemetryText = (emitted: readonly unknown[]): string =>
  JSON.stringify(emitted, (_key, value) => (Predicate.isBigInt(value) ? String(value) : value));

const UNENDED_SPAN = 'outbox-span-not-ended';

/** What an exporter derives from an ended span's exit: the pretty cause and each error's message and full stack. */
const spanExitText = (span: Tracer.NativeSpan): readonly string[] =>
  Match.value(span.status).pipe(
    Match.tag('Started', () => [UNENDED_SPAN]),
    Match.tag('Ended', ({ exit }) =>
      Exit.match(exit, {
        onFailure: (cause) => [
          Cause.pretty(cause),
          ...Cause.prettyErrors(cause, { includeCauseInStack: true }).flatMap((failure) => [
            failure.message,
            failure.stack ?? '',
          ]),
        ],
        onSuccess: () => [],
      }),
    ),
    Match.exhaustive,
  );

for (const scenario of scenarios) {
  it.effect(
    `${scenario.name}: logs and span names, attributes, events, status and exit never contain the payload or error text`,
    () =>
      Effect.gen(function* redactedTelemetry() {
        const emitted: unknown[] = [];
        const spans: Tracer.NativeSpan[] = [];
        const registration = worker(scenario.handler);
        const logger = Logger.make(({ cause, fiber, message }) => {
          emitted.push(message, Cause.pretty(cause), fiber.getRef(References.CurrentLogAnnotations));
        });
        yield* makeOutboxRuntime(repository(claim(scenario.payload), 'completeFailsWithSecret' in scenario))
          .runCycle({
            claimOwner: 'unit-runtime',
            compositionRevision: 'a'.repeat(64),
            registrations: [registration],
            subscriptions: [registration.descriptor],
          })
          .pipe(
            Effect.exit,
            Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
            Effect.provideService(Tracer.Tracer, recordingTracer(spans)),
          );
        for (const span of spans) {
          emitted.push(span.name, [...span.attributes], span.events, span.status, spanExitText(span));
        }
        const telemetry = telemetryText(emitted);
        // The recorder really sees per-delivery identities, so an absent secret is evidence rather than an empty capture.
        expect(telemetry).toContain('delivery-1');
        expect(telemetry).not.toContain(UNENDED_SPAN);
        expect(telemetry).not.toContain(SECRET);
      }),
  );
}

it.effect('an interrupted handler ends the cycle and its handle span interrupted, not failed', () =>
  Effect.gen(function* interruptedTelemetry() {
    const spans: Tracer.NativeSpan[] = [];
    const entered = yield* Deferred.make<null>();
    const registration = worker(() => Deferred.succeed(entered, null).pipe(Effect.andThen(Effect.never)));
    const running = yield* makeOutboxRuntime(repository(claim({ messageKey: SECRET }), false))
      .runCycle({
        claimOwner: 'unit-runtime',
        compositionRevision: 'a'.repeat(64),
        registrations: [registration],
        subscriptions: [registration.descriptor],
      })
      .pipe(Effect.provideService(Tracer.Tracer, recordingTracer(spans)), Effect.forkChild);
    yield* Deferred.await(entered);
    const cycleExit = yield* Fiber.interrupt(running).pipe(Effect.andThen(Fiber.await(running)));
    const handleExits = spans
      .filter((span) => span.name === 'OutboxWorker.handle')
      .map((span) =>
        Match.value(span.status).pipe(
          Match.tag('Ended', ({ exit }) => Exit.hasInterrupts(exit)),
          Match.tag('Started', () => false),
          Match.exhaustive,
        ),
      );
    expect(Exit.hasInterrupts(cycleExit)).toBe(true);
    expect(handleExits).toEqual([true]);
  }),
);
