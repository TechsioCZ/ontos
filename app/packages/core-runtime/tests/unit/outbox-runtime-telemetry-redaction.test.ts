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

// Outbox log messages, logged causes, log annotations and span names, attributes, events, links, status and exit identify
// a delivery; they must never carry the payload, a handler error or a driver diagnostic. That holds for every span of an
// Outbox operation, including the spans its repository and handlers create for themselves. A span is read the way an
// OpenTelemetry exporter reads it: the pretty cause plus every error's name, message and stack with its causes, and each
// link's target and attributes. The guarantee is about telemetry: callers still receive the original failure.
const SECRET = 'outbox-telemetry-secret-7f3a';

// An exporter ships a typed failure's message, stack and cause chain, so the declared failure carries the sentinel there.
const HandlerFailure = Schema.TaggedError<{ readonly _tag: 'HandlerFailure'; readonly message: string }>()(
  'HandlerFailure',
  { message: Schema.String },
);

const MessageKey = Schema.String.pipe(Schema.brand('MessageKey'));

const retryPolicy = { initialBackoffMs: 0, maxAttempts: 2, maxBackoffMs: 0, multiplier: 1 } as const;

const compositionRevision = 'a'.repeat(64);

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

/** A driver failure whose reason and cause both carry the sentinel, as a real driver diagnostic can. */
const driverFailure = () => new PersistenceFailure({ cause: new Error(SECRET), reason: SECRET });

/** Every method runs in its own span, like the real repository, so a failure ends that span before the runtime sees it. */
const tracedRepository = (
  selected: OutboxClaim,
  failure: { readonly complete?: PersistenceFailure; readonly matchUnmatched?: PersistenceFailure } = {},
): OutboxRepositoryService => {
  const claims = [selected];
  return {
    claimNext: () =>
      Effect.sync(() => Option.fromNullishOr(claims.shift())).pipe(Effect.withSpan('TestRepository.claimNext')),
    complete: () =>
      (failure.complete === undefined ? Effect.void : Effect.fail(failure.complete)).pipe(
        Effect.withSpan('TestRepository.complete'),
      ),
    fail: () => Effect.succeed('pending' as const).pipe(Effect.withSpan('TestRepository.fail')),
    matchUnmatched: () =>
      (failure.matchUnmatched === undefined
        ? Effect.succeed({ deliveriesCreated: 0, messagesMatched: 0 })
        : Effect.fail(failure.matchUnmatched)
      ).pipe(Effect.withSpan('TestRepository.matchUnmatched')),
  };
};

/**
 * Records every span it creates and every span its own context sees as current, the way the OpenTelemetry bridge reads
 * the current span to install its active context.
 */
const recordingTracer = (spans: Tracer.NativeSpan[], contextSpans: Set<Tracer.AnySpan>): Tracer.Tracer =>
  Tracer.make({
    context: (primitive, fiber) => {
      if (fiber.cache.span !== undefined) {
        contextSpans.add(fiber.cache.span);
      }
      return primitive['~effect/Effect/evaluate'](fiber);
    },
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });

/** Every span of the operation also links to the inbound batch that started it, through the caller's link scope. */
const inboundBatch = Tracer.externalSpan({ spanId: 'inbound-batch-span', traceId: 'inbound-batch-trace' });
const INBOUND_LINK = 'inbound-batch-link';
const LOOKUP_LINK = 'lookup-before-apply';

/**
 * The handler's lookup span fails with the sentinel; the span that applies the message links to it and then dies with
 * the sentinel. A link whose target ended with an unredacted exit would carry the sentinel through that link.
 */
const lookupThenDie = () =>
  Effect.gen(function* lookupThenDieHandler() {
    const lookup = yield* Effect.makeSpan('TestHandler.lookup');
    const lookupExit = yield* Effect.exit(
      Effect.fail(new HandlerFailure({ message: SECRET })).pipe(Effect.withParentSpan(lookup)),
    );
    lookup.end(0n, lookupExit);
    return yield* Effect.die(new Error(SECRET)).pipe(
      Effect.withSpan('TestHandler.apply'),
      Effect.linkSpans(lookup, { reason: LOOKUP_LINK }),
    );
  });

const UNENDED_SPAN = 'outbox-span-not-ended';

/** A failure whose `_tag` cannot be read: span finalization must still classify it without throwing. */
const throwingTagFailure = {
  get _tag(): string {
    throw new Error(SECRET);
  },
};

/** What an exporter derives from an ended span's exit: the pretty cause and each error's name, message and full stack. */
const statusText = (status: Tracer.SpanStatus): readonly string[] =>
  Match.value(status).pipe(
    Match.tag('Started', () => [UNENDED_SPAN]),
    Match.tag('Ended', ({ exit }) =>
      Exit.match(exit, {
        onFailure: (cause) => [
          Cause.pretty(cause),
          ...Cause.prettyErrors(cause, { includeCauseInStack: true }).flatMap((failure) => [
            failure.name,
            failure.message,
            failure.stack ?? '',
          ]),
        ],
        onSuccess: () => [],
      }),
    ),
    Match.exhaustive,
  );

const spanExitText = (span: Tracer.AnySpan): readonly string[] =>
  Match.value(span).pipe(
    Match.tag('ExternalSpan', () => []),
    Match.tag('Span', ({ status }) => statusText(status)),
    Match.exhaustive,
  );

/** A span as an exporter serializes it, plus the exit of every span it links to. */
const exportedSpan = (span: Tracer.NativeSpan): readonly unknown[] => [
  span.name,
  Option.isSome(span.parent) ? span.parent.value.spanId : 'root',
  [...span.attributes],
  span.events,
  span.status._tag,
  spanExitText(span),
  span.links.map((link) => [link.span.traceId, link.span.spanId, link.attributes, spanExitText(link.span)]),
];

/** The captured log entries and spans as one searchable text; timestamps are bigint. */
const telemetryText = (emitted: readonly unknown[]): string =>
  JSON.stringify(emitted, (_key, value) => (Predicate.isBigInt(value) ? String(value) : value));

const endedExit = (span: Tracer.NativeSpan) =>
  Match.value(span.status).pipe(
    Match.tag('Ended', ({ exit }) => Option.some(exit)),
    Match.tag('Started', () => Option.none()),
    Match.exhaustive,
  );

const spanNamed = (spans: readonly Tracer.NativeSpan[], name: string) =>
  spans.filter((span) => span.name === name).map(endedExit);

const reasonOutcome = (reason: Cause.Reason<unknown>): string => {
  if (Cause.isFailReason(reason)) {
    return `fail:${Predicate.hasProperty(reason.error, '_tag') ? String(reason.error._tag) : 'untagged'}`;
  }
  return Cause.isDieReason(reason) ? 'die' : 'interrupt';
};

/** The redacted outcome of an ended span: success, interrupted, a failure's `_tag`, or a defect. */
const exitOutcome = (exit: Option.Option<Exit.Exit<unknown, unknown>>): string =>
  Option.match(exit, {
    onNone: () => UNENDED_SPAN,
    onSome: (ended) =>
      Exit.match(ended, {
        onFailure: (cause) =>
          Cause.hasInterruptsOnly(cause) ? 'interrupted' : cause.reasons.map(reasonOutcome).join(','),
        onSuccess: () => 'success',
      }),
  });

interface Capture {
  readonly contextSpans: Set<Tracer.AnySpan>;
  readonly emitted: unknown[];
  readonly logger: Logger.Logger<unknown, void>;
  readonly spans: Tracer.NativeSpan[];
}

const capture = (): Capture => {
  const emitted: unknown[] = [];
  return {
    contextSpans: new Set(),
    emitted,
    logger: Logger.make(({ cause, fiber, message }) => {
      emitted.push(message, Cause.pretty(cause), fiber.getRef(References.CurrentLogAnnotations));
    }),
    spans: [],
  };
};

/** Runs the operation the way a caller does, inside the caller's link scope, and returns the caller's exit. */
const observed = <Value, Failure>(recorded: Capture, operation: Effect.Effect<Value, Failure>) =>
  operation.pipe(
    Effect.linkSpans(inboundBatch, { reason: INBOUND_LINK }),
    Effect.exit,
    Effect.provideService(Logger.CurrentLoggers, new Set([recorded.logger])),
    Effect.provideService(Tracer.Tracer, recordingTracer(recorded.spans, recorded.contextSpans)),
  );

const telemetryOf = (recorded: Capture): string =>
  telemetryText([...recorded.emitted, ...recorded.spans.map(exportedSpan)]);

const expectRedacted = (telemetry: string, identity: string) => {
  // The recorder really sees identities and links, so an absent secret is evidence rather than an empty capture.
  expect(telemetry).toContain(identity);
  expect(telemetry).toContain(INBOUND_LINK);
  expect(telemetry).not.toContain(UNENDED_SPAN);
  expect(telemetry).not.toContain(SECRET);
};

const runCycle = (repository: OutboxRepositoryService, registration: ReturnType<typeof worker>) =>
  makeOutboxRuntime(repository).runCycle({
    claimOwner: 'unit-runtime',
    compositionRevision,
    registrations: [registration],
    subscriptions: [registration.descriptor],
  });

const scenarios = [
  {
    expected: { 'OutboxWorker.handle': ['success'], 'TestRepository.claimNext': ['success', 'success'] },
    handler: () => Effect.void.pipe(Effect.withSpan('TestHandler.apply')),
    name: 'success',
    payload: { messageKey: SECRET },
    retried: 0,
    succeeded: 1,
  },
  {
    expected: { 'TestRepository.fail': ['success'] },
    handler: () => Effect.void,
    name: 'payload decode failure',
    payload: { messageKey: { nested: SECRET } },
    retried: 1,
    succeeded: 0,
  },
  {
    expected: { 'OutboxWorker.handle': ['success'], 'TestHandler.apply': ['fail:Failure'] },
    handler: () => Effect.fail(new HandlerFailure({ message: SECRET })).pipe(Effect.withSpan('TestHandler.apply')),
    name: 'declared handler failure in its own span',
    payload: { messageKey: SECRET },
    retried: 1,
    succeeded: 0,
  },
  {
    expected: {
      'OutboxWorker.handle': ['die'],
      'TestHandler.apply': ['die'],
      'TestHandler.lookup': ['fail:Failure'],
    },
    handler: lookupThenDie,
    name: 'handler defect in its own span, linked to a failed span',
    payload: { messageKey: SECRET },
    retried: 1,
    succeeded: 0,
  },
  {
    expected: { 'OutboxWorker.handle': ['interrupted'], 'TestHandler.apply': ['interrupted'] },
    handler: () => Effect.interrupt.pipe(Effect.withSpan('TestHandler.apply')),
    name: 'handler that interrupts itself',
    payload: { messageKey: SECRET },
    retried: 1,
    succeeded: 0,
  },
  {
    expected: { 'OutboxWorker.handle': ['success'], 'TestHandler.apply': ['fail:Failure'] },
    handler: () => Effect.fail({ _tag: SECRET }).pipe(Effect.withSpan('TestHandler.apply')),
    name: 'handler failure whose _tag is diagnostic text',
    payload: { messageKey: SECRET },
    retried: 1,
    succeeded: 0,
  },
  {
    expected: { 'OutboxWorker.handle': ['success'], 'TestHandler.apply': ['fail:Failure'] },
    handler: () => Effect.fail(throwingTagFailure).pipe(Effect.withSpan('TestHandler.apply')),
    name: 'handler failure whose _tag accessor throws',
    payload: { messageKey: SECRET },
    retried: 1,
    succeeded: 0,
  },
] as const;

for (const scenario of scenarios) {
  it.effect(`${scenario.name}: logs and every span of the cycle never carry the payload or error text`, () =>
    Effect.gen(function* redactedTelemetry() {
      const recorded = capture();
      const registration = worker(scenario.handler);
      const cycleExit = yield* observed(recorded, runCycle(tracedRepository(claim(scenario.payload)), registration));
      expectRedacted(telemetryOf(recorded), 'delivery-1');
      expect(Exit.isSuccess(cycleExit) ? [cycleExit.value.succeeded, cycleExit.value.retried] : []).toEqual([
        scenario.succeeded,
        scenario.retried,
      ]);
      for (const [name, outcomes] of Object.entries(scenario.expected)) {
        expect(spanNamed(recorded.spans, name).map(exitOutcome)).toEqual(outcomes);
      }
      expect(spanNamed(recorded.spans, 'OutboxWorker.runCycle').map(exitOutcome)).toEqual(['success']);
    }),
  );
}

it.effect('spans inside the operation keep the parents and link targets the surrounding tracer created', () =>
  Effect.gen(function* preservedSpanRelations() {
    const recorded = capture();
    const registration = worker(lookupThenDie);
    yield* observed(recorded, runCycle(tracedRepository(claim({ messageKey: SECRET })), registration));
    const handle = recorded.spans.find((span) => span.name === 'OutboxWorker.handle');
    const lookup = recorded.spans.find((span) => span.name === 'TestHandler.lookup');
    const apply = recorded.spans.find((span) => span.name === 'TestHandler.apply');
    expect(Option.getOrUndefined(lookup?.parent ?? Option.none())).toBe(handle);
    expect(Option.getOrUndefined(apply?.parent ?? Option.none())).toBe(handle);
    expect(apply?.links.map((link) => [link.span, link.attributes])).toEqual([
      [inboundBatch, { reason: INBOUND_LINK }],
      [lookup, { reason: LOOKUP_LINK }],
    ]);
    expect(apply?.links[1]?.span).toBe(lookup);
  }),
);

const persistenceFailures = [
  {
    name: 'a cycle whose completion fails',
    operation: (failure: PersistenceFailure) => {
      const registration = worker(() => Effect.void);
      return runCycle(tracedRepository(claim({ messageKey: SECRET }), { complete: failure }), registration);
    },
    spans: ['TestRepository.complete', 'OutboxWorker.finalize', 'OutboxWorker.runCycle'],
  },
  {
    name: 'a match that fails',
    operation: (failure: PersistenceFailure) =>
      makeOutboxRuntime(tracedRepository(claim({ messageKey: SECRET }), { matchUnmatched: failure })).matchMessages({
        compositionRevision,
      }),
    spans: ['TestRepository.matchUnmatched', 'OutboxMatcher.matchMessages'],
  },
] as const;

for (const scenario of persistenceFailures) {
  it.effect(`${scenario.name}: the repository span and every span above it end redacted`, () =>
    Effect.gen(function* redactedPersistenceFailure() {
      const recorded = capture();
      yield* observed(recorded, scenario.operation(driverFailure()));
      expectRedacted(telemetryOf(recorded), scenario.spans[1]);
      for (const name of scenario.spans) {
        expect(spanNamed(recorded.spans, name).map(exitOutcome)).toEqual(['fail:PersistenceFailure']);
      }
    }),
  );

  it.effect(`${scenario.name}: the caller receives the repository's own failure with its driver cause`, () =>
    Effect.gen(function* originalPersistenceFailure() {
      const failure = driverFailure();
      const exit = yield* observed(capture(), scenario.operation(failure));
      expect(Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none()).toEqual(Option.some(failure));
      expect(
        Exit.isFailure(exit)
          ? Cause.findErrorOption(exit.cause).pipe(Option.map((error) => error.cause))
          : Option.none(),
      ).toEqual(Option.some(new Error(SECRET)));
    }),
  );
}

it.effect('interrupting the cycle ends it, its handle span and the handler span interrupted, not failed', () =>
  Effect.gen(function* interruptedTelemetry() {
    const recorded = capture();
    const entered = yield* Deferred.make<null>();
    const registration = worker(() =>
      Deferred.succeed(entered, null).pipe(Effect.andThen(Effect.never), Effect.withSpan('TestHandler.apply')),
    );
    const running = yield* observed(
      recorded,
      runCycle(tracedRepository(claim({ messageKey: SECRET })), registration),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    yield* Fiber.interrupt(running);
    expect(telemetryOf(recorded)).not.toContain(SECRET);
    for (const name of ['TestHandler.apply', 'OutboxWorker.handle', 'OutboxWorker.runCycle']) {
      expect(spanNamed(recorded.spans, name).map(exitOutcome)).toEqual(['interrupted']);
    }
  }),
);

it.effect(
  'a cause the handler logs never reaches the event Effect records on its span, even when the span succeeds',
  () =>
    Effect.gen(function* redactedLoggedCause() {
      // Effect's tracer logger copies the pretty logged cause into the event; the capturing logger is left out on purpose.
      const recorded = { ...capture(), logger: Logger.tracerLogger };
      const registration = worker(() =>
        Effect.logError(
          'Handler recovered from a lookup failure',
          Cause.fail(new HandlerFailure({ message: SECRET })),
        ).pipe(Effect.withSpan('TestHandler.apply')),
      );
      yield* observed(recorded, runCycle(tracedRepository(claim({ messageKey: SECRET })), registration));
      const apply = recorded.spans.find((span) => span.name === 'TestHandler.apply');
      expect(apply?.events.map(([name, , attributes]) => [name, attributes['effect.logLevel']])).toEqual([
        ['Handler recovered from a lookup failure', 'ERROR'],
      ]);
      expectRedacted(telemetryOf(recorded), 'delivery-1');
      expect(spanNamed(recorded.spans, 'TestHandler.apply').map(exitOutcome)).toEqual(['success']);
    }),
);

it.effect('the span the surrounding tracer created is the span Effect and that tracer see as current', () =>
  Effect.gen(function* preservedSpanIdentity() {
    const recorded = capture();
    const seen: Tracer.Span[] = [];
    const registration = worker(() =>
      Effect.currentSpan.pipe(
        Effect.tap((span) => Effect.sync(() => seen.push(span))),
        Effect.asVoid,
        Effect.orDie,
        Effect.withSpan('TestHandler.apply'),
      ),
    );
    yield* observed(recorded, runCycle(tracedRepository(claim({ messageKey: SECRET })), registration));
    const apply = recorded.spans.find((span) => span.name === 'TestHandler.apply');
    expect(seen).toEqual([apply]);
    expect(seen[0]).toBe(apply);
    expect(recorded.contextSpans.has(seen[0] ?? inboundBatch)).toBe(true);
    const created = new Set<Tracer.AnySpan>(recorded.spans);
    expect([...recorded.contextSpans].filter((span) => !created.has(span))).toEqual([]);
  }),
);

it.effect('an explicit external parent or late link that copies the current annotations stays the external span', () =>
  Effect.gen(function* preservedExternalSpan() {
    const recorded = capture();
    const external: Tracer.ExternalSpan[] = [];
    const registration = worker(() =>
      Effect.gen(function* externalRelations() {
        const current = yield* Effect.orDie(Effect.currentSpan);
        const remote = Tracer.externalSpan({
          annotations: current.annotations,
          spanId: 'external-parent-span',
          traceId: 'external-parent-trace',
        });
        external.push(remote);
        current.addLinks([{ attributes: { reason: 'late' }, span: remote }]);
        yield* Effect.void.pipe(Effect.withSpan('TestHandler.remote', { parent: remote }));
      }).pipe(Effect.withSpan('TestHandler.apply')),
    );
    yield* observed(recorded, runCycle(tracedRepository(claim({ messageKey: SECRET })), registration));
    const apply = recorded.spans.find((span) => span.name === 'TestHandler.apply');
    const remote = recorded.spans.find((span) => span.name === 'TestHandler.remote');
    expect(external).toHaveLength(1);
    expect(Option.getOrUndefined(remote?.parent ?? Option.none())).toBe(external[0]);
    expect(apply?.links.at(-1)?.span).toBe(external[0]);
  }),
);
