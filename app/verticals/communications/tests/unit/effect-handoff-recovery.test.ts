import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { Clock, DateTime, Deferred, Effect, Fiber, Layer, Option, Schema, Semaphore } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { decideRequest } from '../../src/domain/intake/decide-request.ts';
import { encodedRequestOf } from '../../src/domain/intake/identity.ts';
import { LanguageDecisionSchema } from '../../src/domain/language/vocabulary.ts';
import { ProcessingScopeSchema } from '../../src/domain/privacy/processing-scope.ts';
import { OriginalRecipientBindingSchema } from '../../src/domain/recipient/original-binding.ts';
import { processIntentHandoff, requireRedeliveryWhenRetryDue } from '../../src/handoff/process-intent-handoff.ts';
import type { ScopedRunner } from '../../src/handoff/process-intent-handoff.ts';
import { storeUnavailable } from '../../src/handoff/handoff-errors.ts';
import { documentOwnerDouble } from '../support/document-owner-double.ts';
import { makeInMemoryResendPort } from '../support/in-memory-resend-port.ts';
import { makeInMemoryTemplatePort } from '../support/in-memory-template-port.ts';
import {
  catalogOf,
  communicationRequest,
  handoffDouble,
  originalRecipient,
  privacyOwnerDouble,
  recipientLanguageDouble,
  recipientOwnerDouble,
  releaseDouble,
  scopeDeclarationDouble,
  sourceAuthorityDouble,
} from '../support/intake-fixtures.ts';
import { baseIdentity, makeInMemoryLanguagePolicyPort, seedLanguages } from '../support/language-fixtures.ts';
import { FIXTURE_TENANT_ID, fixtureRecovery, fixtureType } from './support/catalog-fixtures.ts';
import { privacyAllowed } from './support/privacy-fixtures.ts';
import { usable } from './support/recipient-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const lease = 30_000;
const startAt = Date.parse('2026-11-19T11:00:00Z');
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const answer = (outcome: string) => ({ outcome });

interface Attempt {
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly authorizedMs?: number;
  readonly binding?: object;
  readonly finishedMs?: number;
  readonly preparedMs: number;
  readonly reason?: string;
  readonly state: string;
}

const intentCommand = Schema.Tuple([Schema.String, Schema.String, Schema.Number]);
const retryCommand = Schema.Tuple([
  Schema.String,
  Schema.String,
  Schema.Number,
  Schema.String,
  Schema.Literal('PRIOR_NOT_ATTEMPTED'),
  Schema.Null,
  Schema.Literal('PRIOR_NOT_SUBMITTED'),
]);
const bindCommand = Schema.Tuple([Schema.String, Schema.String, Schema.Record(Schema.String, Schema.Unknown)]);
const finishCommand = Schema.Tuple([
  Schema.String,
  Schema.Literal('ACCEPTED'),
  Schema.Record(Schema.String, Schema.Unknown),
]);
const unexpected = (command: string): never => {
  throw new Error(`Unexpected storage command: ${command}`);
};

const rowsForRead = (rows: readonly Attempt[]) =>
  rows.map(({ authorizedMs, finishedMs, preparedMs, ...row }) => {
    const result = { ...row, preparedAt: iso(preparedMs) };
    if (authorizedMs !== undefined) {
      Object.assign(result, { authorizedAt: iso(authorizedMs) });
    }
    if (finishedMs !== undefined) {
      Object.assign(result, { finishedAt: iso(finishedMs) });
    }
    return result;
  });

const attemptCommands = (intentId: string, initial: readonly Attempt[]) => {
  let attempts = initial;
  const byId = (id: string) => attempts.find((attempt) => attempt.attemptId === id);
  const targetOf = (intent: string, id: string) => (intent === intentId ? byId(id) : undefined);
  const replace = (target: Attempt, next: Attempt) => {
    attempts = attempts.map((entry) => (entry === target ? next : entry));
  };
  const begin = (values: readonly unknown[], now: number) => {
    const [intent, attemptId, attemptNumber] = Schema.decodeUnknownSync(intentCommand)(values.slice(0, 3));
    if (intent !== intentId) {
      return unexpected('begin for a foreign intent');
    }
    const existing = byId(attemptId);
    if (existing !== undefined) {
      return { ...answer('EXISTS'), state: existing.state };
    }
    if (attemptNumber !== attempts.length + 1 || attempts.some((row) => row.state !== 'NOT_ATTEMPTED')) {
      return answer('STALE');
    }
    attempts = [...attempts, { attemptId, attemptNumber, preparedMs: now, state: 'PREPARED' }];
    return answer('BEGUN');
  };
  const retry = (values: readonly unknown[], now: number) => {
    const [_intent, _id, _number, previous] = Schema.decodeUnknownSync(retryCommand)(values);
    if (attempts.at(-1)?.attemptId !== previous) {
      return unexpected('retry without the matching previous attempt');
    }
    return begin(values, now);
  };
  const bind = (values: readonly unknown[]) => {
    const [intent, id, binding] = Schema.decodeUnknownSync(bindCommand)(values);
    const target = targetOf(intent, id);
    if (target?.state !== 'PREPARED' || target.binding !== undefined) {
      return unexpected('bind without a fresh attempt');
    }
    replace(target, { ...target, binding });
    return answer('BOUND');
  };
  const close = (values: readonly unknown[], now: number) => {
    const [intent, id, windowMs] = Schema.decodeUnknownSync(intentCommand)(values);
    const target = targetOf(intent, id);
    if (target === undefined) {
      return answer('MISSING');
    }
    if (target.state !== 'PREPARED') {
      return answer('NOT_PREPARED');
    }
    if (target.binding === undefined) {
      return answer('UNBOUND');
    }
    if (target.authorizedMs !== undefined) {
      return answer('PERMITTED');
    }
    if (now < target.preparedMs + windowMs) {
      return answer('IN_FLIGHT');
    }
    replace(target, { ...target, finishedMs: now, reason: 'CALL_NOT_AUTHORIZED', state: 'NOT_ATTEMPTED' });
    return answer('CLOSED');
  };
  const authorize = (values: readonly unknown[], now: number) => {
    const [intent, id, windowMs] = Schema.decodeUnknownSync(intentCommand)(values);
    const target = targetOf(intent, id);
    if (target === undefined) {
      return answer('MISSING');
    }
    if (target.authorizedMs !== undefined) {
      return answer('ALREADY_AUTHORIZED');
    }
    if (target.state !== 'PREPARED') {
      return answer('NOT_PREPARED');
    }
    if (target.binding === undefined) {
      return answer('UNBOUND');
    }
    const remainingMs = target.preparedMs + windowMs - now;
    if (remainingMs <= 0) {
      return answer('WINDOW_CLOSED');
    }
    replace(target, { ...target, authorizedMs: now });
    return { ...answer('AUTHORIZED'), remainingMs };
  };
  const finish = (values: readonly unknown[], now: number) => {
    const [id, state] = Schema.decodeUnknownSync(finishCommand)(values);
    const target = byId(id);
    if (target?.state !== 'PREPARED' || target.authorizedMs === undefined) {
      return unexpected('finish without a permit');
    }
    replace(target, { ...target, finishedMs: now, state });
    return answer('FINISHED');
  };
  return { attempts: () => attempts, authorize, begin, bind, close, finish, retry };
};

const scopedInvoker = <Output>(
  handlers: ReadonlyMap<string, (values: readonly unknown[], now: number) => Output>,
): ScopedRoutineInvoker => ({
  invoke: (routine, values) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => {
        const handler = handlers.get(routine.routineKey);
        if (handler === undefined) {
          return Effect.die(new Error(`Unexpected storage command: ${routine.routineKey}`));
        }
        return Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))([{ result: handler(values, now) }]).pipe(
          Effect.orDie,
        );
      }),
    ),
});

/** One intent, one tenant. This test double models only this scenario's storage contract, not PostgreSQL or RLS. */
const world = Effect.fnUntraced(function* world(pauseProvider = false) {
  const type = fixtureType({ recovery: fixtureRecovery(3) });
  const crypto = yield* Layer.build(NodeCrypto.layer);
  const templates = makeInMemoryTemplatePort();
  yield* seedLanguages(templates.port, ['cs', 'en'], { ...baseIdentity, messageType: type.typeId }).pipe(
    Effect.provideContext(crypto),
  );
  const request = communicationRequest({
    bindings: [originalRecipient('customer-1')],
    purpose: type.purpose,
    tenantId: FIXTURE_TENANT_ID,
  });
  const providerEntered = yield* Deferred.make<null>();
  const providerUnblocked = yield* Deferred.make<null>();
  const handoff = handoffDouble(({ attemptId }) =>
    Deferred.succeed(providerEntered, null).pipe(
      Effect.andThen(pauseProvider === true ? Deferred.await(providerUnblocked) : Effect.void),
      Effect.as({ kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: `fixture-ref-${attemptId}` }),
    ),
  );
  const owners = yield* Layer.build(
    Layer.mergeAll(
      Layer.succeedContext(crypto),
      handoff.layer,
      catalogOf(type),
      recipientLanguageDouble().layer,
      sourceAuthorityDouble().layer,
      scopeDeclarationDouble().layer,
      recipientOwnerDouble({ 'contact-customer-1': usable() }).layer,
      privacyOwnerDouble({ 'customer-1': privacyAllowed }).layer,
      releaseDouble().layer,
      Layer.succeedContext(documentOwnerDouble().context),
    ),
  );
  const plan = yield* decideRequest(request, {
    policies: makeInMemoryLanguagePolicyPort().port,
    resend: makeInMemoryResendPort({}).port,
    templates: templates.port,
  }).pipe(Effect.provideContext(owners));
  const [intent] = plan.intents;
  if (intent?.status !== 'PENDING_HANDOFF') {
    return yield* Effect.die(new Error('Intake must produce a sendable intent'));
  }
  const doc = {
    conflicts: [],
    documents: [],
    intent: {
      endpointPin: Option.getOrUndefined(intent.endpoint),
      handoffPin: intent.handoffPin,
      intentId: intent.intentId,
      languageDecision: yield* Schema.encodeEffect(Schema.toCodecJson(LanguageDecisionSchema))(
        Option.getOrThrow(intent.language),
      ),
      originalBinding: yield* Schema.encodeEffect(Schema.toCodecJson(OriginalRecipientBindingSchema))(intent.binding),
      processingScope: yield* Schema.encodeEffect(Schema.toCodecJson(ProcessingScopeSchema))(
        Option.getOrThrow(intent.scope),
      ),
      purpose: intent.purpose,
      recipientRole: intent.role,
      slotKey: intent.identity.slotKey,
      status: intent.status,
      typeId: intent.identity.typeId,
      typeRevision: type.revision,
    },
    observations: [],
    recoveries: [],
    request: { payload: yield* encodedRequestOf(request), requestId: plan.requestId },
    stops: [],
  };
  const snapshots = {
    activations: templates.state.activations.map(({ activatedAt, ending: _ending, ...record }) => ({
      ...record,
      activatedAt: DateTime.formatIso(activatedAt),
    })),
    invalidations: [],
    revisions: templates.state.revisions.map(({ createdAt, ...record }) => ({
      ...record,
      createdAt: DateTime.formatIso(createdAt),
    })),
    types: templates.state.types.map(({ createdAt, identity, ...record }) => ({
      ...record,
      channel: identity.channel,
      createdAt: DateTime.formatIso(createdAt),
      language: identity.language,
      messageType: identity.messageType,
      scopeKey: 'tenant',
    })),
  };

  const mutex = yield* Semaphore.make(1);
  let rows: readonly Attempt[] = [];
  let loseBeginAck = true;
  const scoped: ScopedRunner = (program) =>
    mutex.withPermits(1)(
      Effect.gen(function* runTransaction() {
        const commands = attemptCommands(intent.intentId, rows);
        const handlers = new Map<string, (values: readonly unknown[], now: number) => object>([
          ['communications.read-language-policy-snapshot', () => ({ kind: 'none' })],
          ['communications.worker-read-intent', () => ({ ...doc, attempts: rowsForRead(commands.attempts()) })],
          [
            'communications.worker-read-handoff-context',
            () => ({ intents: [{ intentId: intent.intentId, providerBlocks: [], slotKey: intent.identity.slotKey }] }),
          ],
          [
            'communications.worker-read-template-snapshot',
            (_values: readonly unknown[], now: number) => ({ ...snapshots, now: iso(now) }),
          ],
          ['communications.worker-begin-attempt', commands.begin],
          ['communications.worker-begin-retry-attempt', commands.retry],
          ['communications.worker-bind-attempt', commands.bind],
          ['communications.worker-close-unpermitted-attempt', commands.close],
          ['communications.worker-authorize-call', commands.authorize],
          ['communications.worker-finish-attempt', commands.finish],
        ] as const);
        const invoker = scopedInvoker(handlers);
        const before = rows.length;
        const value = yield* program(invoker);
        rows = commands.attempts();
        if (loseBeginAck && rows.length > before) {
          loseBeginAck = false;
          return yield* storeUnavailable('Test fault: begin committed but its acknowledgement was lost');
        }
        return value;
      }),
    );
  const deliver = processIntentHandoff(
    { callLeaseMs: lease, intentId: intent.intentId, tenantId: FIXTURE_TENANT_ID },
    scoped,
  ).pipe(Effect.flatMap(requireRedeliveryWhenRetryDue), Effect.provideContext(owners));
  return { attempts: () => rowsForRead(rows), calls: handoff.calls, deliver, providerEntered, providerUnblocked };
});

const checkScenario = (before: number, after: number) =>
  Effect.gen(function* runScenario() {
    yield* TestClock.setTime(startAt);
    const subject = yield* world();
    expect(
      yield* subject.deliver.pipe(
        Effect.as(false),
        Effect.catchTag('HandoffStoreUnavailable', () => Effect.succeed(true)),
      ),
    ).toBe(true);
    expect(subject.attempts()).toMatchObject([{ binding: expect.anything(), state: 'PREPARED' }]);
    expect(subject.calls).toHaveLength(0);

    yield* TestClock.setTime(startAt + before);
    expect(
      yield* subject.deliver.pipe(
        Effect.as(null),
        Effect.catchTag('OutboxWorkerDeferred', (deferred) => Effect.succeed(deferred.wakeAtMs)),
      ),
    ).toBe(startAt + lease);
    expect(subject.calls).toHaveLength(0);
    expect(subject.attempts()).toMatchObject([{ state: 'PREPARED' }]);

    yield* TestClock.setTime(startAt + lease + after);
    const compete = subject.deliver.pipe(
      Effect.catchTags({ HandoffHistoryMoved: () => Effect.void, OutboxWorkerDeferred: () => Effect.void }),
    );
    const racing = yield* Deferred.make<null>();
    const contender = yield* Deferred.await(racing).pipe(Effect.andThen(compete), Effect.forkChild);
    expect(
      yield* subject.deliver.pipe(
        Effect.as(false),
        Effect.catchTag('CallNotAuthorizedRetryDue', () => Effect.succeed(true)),
      ),
    ).toBe(true);
    expect(subject.attempts()).toMatchObject([{ state: 'NOT_ATTEMPTED' }]);
    yield* Deferred.succeed(racing, null);
    yield* compete;
    yield* Fiber.join(contender);
    yield* subject.deliver;
    expect(subject.calls).toHaveLength(1);
    expect(subject.attempts()).toMatchObject([{ state: 'NOT_ATTEMPTED' }, { state: 'ACCEPTED' }]);
    expect(subject.calls[0]?.attemptId).toBe(subject.attempts()[1]?.attemptId);
  });

it.effect('recovers the lost begin acknowledgement at the exact expiry without a native database', () =>
  checkScenario(lease - 1, 0).pipe(withStandInDatabaseClock),
);

it.effect('a contender sees the committed permit while the provider is paused and never submits a second call', () =>
  Effect.gen(function* contenderSeesPermit() {
    yield* TestClock.setTime(startAt);
    const subject = yield* world(true);
    expect(
      yield* subject.deliver.pipe(
        Effect.as(false),
        Effect.catchTag('HandoffStoreUnavailable', () => Effect.succeed(true)),
      ),
    ).toBe(true);
    yield* TestClock.setTime(startAt + lease);
    expect(
      yield* subject.deliver.pipe(
        Effect.as(false),
        Effect.catchTag('CallNotAuthorizedRetryDue', () => Effect.succeed(true)),
      ),
    ).toBe(true);

    const sender = yield* subject.deliver.pipe(Effect.forkChild);
    yield* Deferred.await(subject.providerEntered);
    const snapshot = subject.attempts();
    const competing = yield* subject.deliver.pipe(
      Effect.as(null),
      Effect.catchTag('OutboxWorkerDeferred', (deferred) => Effect.succeed(deferred.wakeAtMs)),
    );
    yield* Deferred.succeed(subject.providerUnblocked, null);
    yield* Fiber.join(sender);

    expect(snapshot).toMatchObject([
      { state: 'NOT_ATTEMPTED' },
      { authorizedAt: iso(startAt + lease), state: 'PREPARED' },
    ]);
    expect(competing).toBe(startAt + 2 * lease);
    expect(subject.calls).toHaveLength(1);
    expect(subject.attempts()).toMatchObject([{ state: 'NOT_ATTEMPTED' }, { state: 'ACCEPTED' }]);
  }).pipe(withStandInDatabaseClock),
);

// Reproducible, fixed-seed fuzzing of both sides of the production lease duration. Each case has a fresh world.
let seed = 0x16_56;
const samples = Array.from({ length: 16 }, () => {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223 + 4_294_967_296) % 4_294_967_296;
  return [seed % lease, Math.floor(seed / 65_536) % lease] as const;
});
it.effect.each(samples)('recovers once with virtual offsets %d and %d under competing delivery', ([before, after]) =>
  checkScenario(before, after).pipe(withStandInDatabaseClock),
);
