import {
  makeOutboxWorkerTenantScope,
  OutboxWorkerDeferred,
  OutboxWorkerTenantScope,
} from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerHandlerContext, ScopedRoutineInvoker } from '@app/core-runtime';
import { trustResolvedSystemPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { SymmyEffectOutcomeSchema } from '@app/shared-contracts/symmy';
import type { SymmyPartRefusal } from '@app/shared-contracts/symmy';
import { NodeCrypto } from '@effect/platform-node';
import { Context, Layer, Deferred, Effect, Exit, Option, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { symmyRequestPageParts } from '../../shared/domain/symmy-admission-units.ts';
import type { SymmyExecutionOutcome } from '../../shared/domain/symmy-job-execution.ts';
import { SymmyJobIdSchema } from '../../shared/domain/symmy-job-identities.ts';
import {
  SymmyJobCompletionNotificationSchema,
  SymmyJobNotificationPolicySchema,
} from '../../shared/domain/symmy-job-notification.ts';
import type { SymmyJobCompletionNotification } from '../../shared/domain/symmy-job-notification.ts';
import { projectSymmyRequest, symmyJobExecutionStore } from '../../src/persistence/symmy-job-execution-store.ts';
import {
  makeSymmyJobNotificationService,
  SymmyJobNotification,
} from '../../src/services/symmy-job-notification.service.ts';
import {
  SymmyJobNotificationStore,
  SymmyJobNotificationStoreLive,
} from '../../src/services/symmy-job-notification-store.ts';
import {
  makeSymmyJobWorker,
  SymmyEffectAdapters,
  SymmyJobExecutionPersistence,
  SymmyWorkerIdentity,
} from '../../src/services/symmy-job-worker.service.ts';
import { symmyJobRetryPolicy } from '../../src/services/symmy-worker-identity.service.ts';

const id = (suffix: number) => `10000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const tenantId = id(1);
const principalId = id(2);
const systemId = id(3);
const routeId = id(5);
const partId = (part: number) => id(100 + part);
const effectIdOf = (part: number, item: number) => id(1000 + part * 10 + item);
const itemIdOf = (part: number, item: number) => id(2000 + part * 10 + item);
const lifecyclePolicy = { notificationRequested: true, policyId: 'callback-policy', revision: 'v1' };
const policy = Schema.decodeUnknownSync(SymmyJobNotificationPolicySchema)({
  authorization: 'internal-notification-secret',
  initialBackoffMs: 1000,
  maxAttempts: 3,
  maxBackoffMs: 10_000,
  policyId: lifecyclePolicy.policyId,
  recipientId: 'internal-recipient',
  recipientUrl: 'https://callbacks.internal.test/imports',
  revision: lifecyclePolicy.revision,
  routeId,
  tenantId,
  timeoutMs: 1000,
});
const operation = {
  entrypointKey: 'integration.symmy.fixture-effect',
  moduleId: 'integration.symmy',
  schemaVersion: '1',
};
const pinned = (part: number, item: number) => ({
  effectKey: 'write',
  itemId: itemIdOf(part, item),
  ref: {
    effectId: effectIdOf(part, item),
    mappingVersion: 'mapping-1',
    occurrence: {
      occurrenceId: `occurrence-${part}-${item}`,
      record: {
        entityKind: 'fixture',
        issuerId: 'internal',
        route: { integrationRouteId: routeId, tenantId },
        sourceNamespace: 'internal',
        sourceRecordId: `record-${part}-${item}`,
      },
    },
    operation,
    routeRevision: 'route-1',
  },
});

const VerdictSchema = Schema.Literals(['accepted_change', 'denied', 'unavailable']);
type Verdict = typeof VerdictSchema.Type;
interface StoredEffect {
  readonly effect: ReturnType<typeof pinned>;
  outcome: SymmyExecutionOutcome | null;
  state: 'attempting' | 'blocked' | 'indeterminate' | 'planned' | 'settled';
  version: number;
}
interface StoredPart {
  readonly effects: readonly StoredEffect[];
  readonly refusal: { readonly refusal: SymmyPartRefusal; readonly rows: number } | null;
}
/** The callback ledger of the request, `none` while nothing claimed it. */
interface StoredLedger {
  attempt: number;
  state: 'attempting' | 'delivered' | 'none' | 'pending';
}
const partOf = (jobId: string) => Number(jobId.slice(-3)) - 100;
const outcomeOf = Schema.decodeUnknownSync(SymmyEffectOutcomeSchema);
const decodeCallback = Schema.decodeUnknownSync(Schema.fromJsonString(SymmyJobCompletionNotificationSchema));
/** One request as its rows stand. A part no entry holds is not recorded yet. */
const makeRequest = (verdicts: readonly (readonly Verdict[])[], routeKey = 'customersBatch') => {
  const parts = new Map<number, StoredPart>();
  const ledger: StoredLedger = { attempt: 0, state: 'none' };
  const sent: { readonly body: string; readonly key: string | null }[] = [];
  const statements: string[] = [];
  const responses: number[] = [];
  let beforeRequestRead: Effect.Effect<void> = Effect.void;
  let duringCall: Effect.Effect<void> = Effect.void;
  let onBusy: Effect.Effect<void> = Effect.void;
  const record = (part: number) => {
    parts.set(part, {
      effects: (verdicts[part] ?? []).map((_, item) => ({
        effect: pinned(part, item),
        outcome: null,
        state: 'planned',
        version: 0,
      })),
      refusal: null,
    });
  };
  const effectOf = (jobId: string, effectId: string) => {
    const stored = parts.get(partOf(jobId))?.effects.find(({ effect }) => effect.ref.effectId === effectId);
    if (stored === undefined) {
      throw new Error(`No effect ${effectId}`);
    }
    return stored;
  };
  const jobOf = (part: number, policyRef: typeof lifecyclePolicy | null) => {
    const effects = parts.get(part)?.effects ?? [];
    return {
      effects,
      jobId: partId(part),
      legalEntityId: null,
      lifecyclePolicy: policyRef,
      mappingVersion: 'mapping-1',
      originalPrincipalId: principalId,
      plan: {
        items: effects.map(({ effect }, item) => ({
          effects: [effect],
          itemId: effect.itemId,
          itemKey: `customer-${item}`,
        })),
      },
      routeId,
      routeKey,
      routeRevision: 'route-1',
    };
  };
  const requestState = () => {
    if (verdicts.length === 1) {
      return { state: 'SINGLE' };
    }
    const stored = [...parts.values()];
    if (stored.some(({ effects }) => effects.some(({ state }) => state !== 'settled'))) {
      return { state: 'OPEN' };
    }
    if (stored.length < verdicts.length) {
      return { sinceMs: 12_000, state: 'INCOMPLETE' };
    }
    return ledger.state === 'delivered'
      ? { state: 'NOTIFIED' }
      : { lifecyclePolicy, partJobIds: verdicts.map((_, part) => partId(part)), state: 'SETTLED' };
  };
  /** The routines of the job and notification ledgers, over the rows above. */
  const routines = {
    'symmy-job.can-execute': () => [{ allowed: true }],
    'symmy-job.claim-effect': (jobId: string, effectId: string) => {
      const stored = effectOf(jobId, effectId);
      stored.state = 'attempting';
      stored.version += 1;
      return [{ effect: stored.effect, mode: 'execute', version: stored.version }];
    },
    'symmy-job.claim-notification': (jobId: string) => {
      expect(jobId).toBe(partId(0));
      if (ledger.state === 'attempting' || ledger.state === 'delivered') {
        return [{ attempt: ledger.attempt, mode: ledger.state === 'delivered' ? 'DELIVERED' : 'BUSY', version: 1 }];
      }
      ledger.state = 'attempting';
      ledger.attempt += 1;
      return [{ attempt: ledger.attempt, mode: 'CLAIMED', version: 1 }];
    },
    'symmy-job.mark-unavailable': (jobId: string, effectId: string) => {
      const stored = effectOf(jobId, effectId);
      stored.state = 'indeterminate';
      stored.outcome = outcomeOf({ effectId, owner: operation.moduleId, status: 'unavailable' });
      stored.version += 1;
      return [{ applied: true }];
    },
    'symmy-job.read-effect-states': (jobId: string) => [
      {
        effects: (parts.get(partOf(jobId))?.effects ?? []).map(({ effect, outcome, state, version }) => ({
          effectId: effect.ref.effectId,
          outcome,
          state,
          version,
        })),
        state: 'FOUND',
      },
    ],
    'symmy-job.read-execution': (jobId: string) =>
      (parts.get(partOf(jobId))?.refusal ?? null) === null
        ? [{ job: jobOf(partOf(jobId), lifecyclePolicy), state: 'FOUND' }]
        : [{ job: null, state: 'UNAVAILABLE' }],
    'symmy-job.read-notification-wake': () => [{ wake_at_ms: 60_000 }],
    'symmy-job.read-outcomes': (jobId: string) => {
      const refused = parts.get(partOf(jobId))?.refusal ?? null;
      return refused === null
        ? [{ job: jobOf(partOf(jobId), null), refusal: null, refused_items: null }]
        : [{ job: null, refusal: refused.refusal, refused_items: refused.rows }];
    },
    'symmy-job.read-request': () => [{ request: requestState() }],
    'symmy-job.read-staff-facts': (jobId: string) => [
      {
        facts: {
          jobId,
          legalEntityId: null,
          partnerPrincipalId: principalId,
          routeKey,
          status: 'completed_none',
          version: 1,
        },
        state: 'FOUND',
      },
    ],
    'symmy-job.settle-effect': (jobId: string, effectId: string, values: readonly unknown[]) => {
      const stored = effectOf(jobId, effectId);
      stored.state = 'settled';
      stored.outcome = outcomeOf(values.at(4));
      return [{ applied: true }];
    },
    'symmy-job.settle-notification': (_jobId: string, _token: string, values: readonly unknown[]) => {
      ledger.state = values.at(3) === true ? 'delivered' : 'pending';
      return [{ applied: true }];
    },
  };
  const routineOf = new Map(Object.entries(routines));
  const invoker: ScopedRoutineInvoker = {
    invoke: (routine, values) =>
      Effect.gen(function* invokeRoutine() {
        const { routineKey } = routine;
        statements.push(routineKey);
        if (routineKey === 'symmy-job.read-request') {
          yield* beforeRequestRead;
        }
        const answer = routineOf.get(routineKey);
        if (answer === undefined) {
          return yield* Effect.die(`Unscripted routine ${routineKey}`);
        }
        const [first = '', second = ''] = values.map(String);
        const rows: readonly object[] = answer(first, second, values);
        if (rows.some((row) => 'mode' in row && row.mode === 'BUSY')) {
          yield* onBusy;
        }
        return yield* Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rows).pipe(Effect.orDie);
      }),
  };
  const tenantScope = makeOutboxWorkerTenantScope({
    run: (_context, observe) =>
      observe({
        completionPublisher: { publish: () => Effect.die('Completion belongs to Core delivery') },
        readOriginalActionInvocation: () => Effect.succeed(Option.none()),
        readWorkloadPrincipalEligibility: () => Effect.succeed(true),
        routineInvoker: invoker,
        tenantId,
      }),
  });
  const http = HttpClient.make((request) =>
    Effect.gen(function* receiveCallback() {
      const received = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
      sent.push({
        body: yield* Effect.promise(() => received.text()),
        key: received.headers.get('idempotency-key'),
      });
      yield* duringCall;
      return HttpClientResponse.fromWeb(request, new Response(null, { status: responses.shift() ?? 204 }));
    }),
  );
  /** One Outbox delivery of one part, on a worker process of its own. */
  const deliver = (part: number, attemptNumber = 1) => {
    const context: OutboxWorkerHandlerContext = attestOutboxWorkerHandlerContext({
      actorPrincipalId: principalId,
      attemptNumber,
      claimId: `owner:claim-${part}`,
      compositionRevision: 'a'.repeat(64),
      consumerModuleKey: 'integration.symmy',
      deliveryId: id(3000 + part),
      domainEventId: id(4000 + part),
      legalEntityScope: 'forbidden',
      messageId: id(5000 + part),
      originatorInvocationId: id(6000 + part),
      producerModuleKey: 'integration.symmy',
      tenantId,
      tenantSequenceNo: BigInt(part + 1),
      topic: 'integration.symmy.job-admitted.v1',
      workerKey: 'integration.symmy.execute-symmy-job',
    });
    return makeSymmyJobWorker.pipe(
      Effect.flatMap((worker) => worker.execute({ jobId: partId(part) }, context)),
      Effect.provideServiceEffect(
        SymmyJobNotificationStore,
        Layer.build(SymmyJobNotificationStoreLive).pipe(Effect.map(Context.get(SymmyJobNotificationStore))),
      ),
      Effect.provideService(OutboxWorkerTenantScope, tenantScope),
      Effect.provideService(SymmyJobNotification, makeSymmyJobNotificationService([policy])),
      Effect.provideService(SymmyJobExecutionPersistence, {
        refreshStaffFor: () => Effect.void,
        storeFor: symmyJobExecutionStore,
      }),
      Effect.provideService(SymmyWorkerIdentity, {
        resolve: () =>
          Effect.succeed(
            trustResolvedSystemPrincipalContext({
              authContextRef: 'job:fixture:run:1',
              authMethod: 'system',
              principalId: systemId,
              tenantId,
            }),
          ),
      }),
      Effect.provideService(SymmyEffectAdapters, {
        adapters: [
          {
            execute: ({ effect }) => {
              const position = Number(effect.ref.effectId.slice(-4)) - 1000;
              return Effect.succeed({
                effectId: effect.ref.effectId,
                owner: effect.ref.operation.moduleId,
                status: verdicts[Math.floor(position / 10)]?.[position % 10] ?? 'denied',
              });
            },
            operation,
            recover: () => Effect.die('Nothing to recover'),
          },
        ],
      }),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(FetchHttpClient.RequestInit, { cache: 'no-store', redirect: 'manual' }),
    );
  };
  return {
    beforeRequestRead: (value: Effect.Effect<void>) => {
      beforeRequestRead = value;
    },
    block: (part: number) => {
      for (const stored of parts.get(part)?.effects ?? []) {
        stored.state = 'blocked';
        stored.outcome = outcomeOf({
          effectId: stored.effect.ref.effectId,
          owner: operation.moduleId,
          status: 'denied',
        });
      }
    },
    callbacks: () => sent.map(({ body }) => decodeCallback(body)),
    deliver,
    duringCall: (value: Effect.Effect<void>) => {
      duringCall = value;
    },
    keys: () => sent.map(({ key }) => key),
    onBusy: (value: Effect.Effect<void>) => {
      onBusy = value;
    },
    record,
    refuse: (part: number, rows: number, refusal: SymmyPartRefusal) => {
      parts.set(part, { effects: [], refusal: { refusal, rows } });
    },
    responses,
    statements,
    store: symmyJobExecutionStore(invoker),
  };
};
const deferredTo = (exit: Exit.Exit<void, unknown>) =>
  Exit.findErrorOption(exit).pipe(Option.filter(Schema.is(OutboxWorkerDeferred)), Option.getOrUndefined)?.wakeAtMs;
/** The items a callback lists; one that only counts them lists none. */
const itemsOf = (sent: SymmyJobCompletionNotification | undefined) =>
  sent !== undefined && 'items' in sent.job ? sent.job.items : [];
/** Every order the numbers can come in. */
const orders = (parts: readonly number[]): readonly (readonly number[])[] =>
  parts.length < 2
    ? [parts]
    : parts.flatMap((first) => orders(parts.filter((part) => part !== first)).map((rest) => [first, ...rest]));

const verdicts = [['accepted_change', 'accepted_change'], ['denied'], ['accepted_change']] as const;
const itemsInOrder = [itemIdOf(0, 0), itemIdOf(0, 1), itemIdOf(1, 0), itemIdOf(2, 0)];

it.layer(NodeCrypto.layer)('the callback of a request cut into jobs', (suite) => {
  suite.effect('is sent once, by the part that settles last, in whatever order the parts settle', () =>
    Effect.gen(function* everyOrder() {
      for (const order of orders([0, 1, 2])) {
        const request = makeRequest(verdicts);
        for (const part of order) {
          request.record(part);
        }
        for (const [position, part] of order.entries()) {
          yield* request.deliver(part);
          expect(request.callbacks(), order.join(',')).toHaveLength(position === 2 ? 1 : 0);
        }
        const [callback] = request.callbacks();
        expect(callback?.job).toMatchObject({ id: partId(0), status: 'completed_partial' });
        expect(itemsOf(callback).map(({ itemId }) => itemId)).toEqual(itemsInOrder);
        // What it reports is what the parts themselves answer, combined as the status read combines them.
        const parts = yield* Effect.forEach(
          [0, 1, 2],
          (part) => request.store.readOutcomes(SymmyJobIdSchema.make(partId(part))),
          { concurrency: 1 },
        );
        const { items, phase } = projectSymmyRequest(SymmyJobIdSchema.make(partId(0)), parts);
        expect(callback?.job).toEqual({ id: partId(0), items, status: phase });
        // A part delivered once more finds the callback ended and reads no part of the request.
        request.statements.length = 0;
        yield* request.deliver(1);
        expect(request.statements).toEqual(['symmy-job.read-execution', 'symmy-job.read-request']);
        expect(request.callbacks()).toHaveLength(1);
      }
    }),
  );

  suite.effect('is sent once when two deliveries settle the last two parts together', () =>
    Effect.gen(function* together() {
      const request = makeRequest(verdicts);
      for (const part of [0, 1, 2]) {
        request.record(part);
      }
      yield* request.deliver(1);
      // Both settle before either reads the request, and the call of one is under way while the other claims.
      const bothSettled = yield* Deferred.make<true>();
      const refused = yield* Deferred.make<true>();
      let arrived = 0;
      request.beforeRequestRead(
        Effect.suspend(() => {
          arrived += 1;
          return Effect.asVoid(arrived === 2 ? Deferred.succeed(bothSettled, true) : Deferred.await(bothSettled));
        }),
      );
      request.duringCall(Effect.asVoid(Deferred.await(refused)));
      request.onBusy(Effect.asVoid(Deferred.succeed(refused, true)));
      const exits = yield* Effect.forEach([0, 2], (part) => Effect.exit(request.deliver(part)), { concurrency: 2 });
      expect(request.callbacks()).toHaveLength(1);
      expect(exits.filter(Exit.isSuccess)).toHaveLength(1);
      expect(exits.map(deferredTo).filter((wake) => wake !== undefined)).toEqual([60_000]);
      // The delivery the ledger held back wakes, finds the callback ended and sends nothing.
      request.beforeRequestRead(Effect.void);
      yield* request.deliver(exits[0] !== undefined && Exit.isSuccess(exits[0]) ? 2 : 0);
      expect(request.callbacks()).toHaveLength(1);
      expect(request.callbacks()[0]?.job.id).toBe(partId(0));
    }),
  );

  suite.effect('retries under one key when the recipient fails, without another part taking over', () =>
    Effect.gen(function* recipientFails() {
      const request = makeRequest(verdicts);
      for (const part of [0, 1, 2]) {
        request.record(part);
      }
      request.responses.push(503);
      yield* request.deliver(0);
      yield* request.deliver(1);
      expect(deferredTo(yield* Effect.exit(request.deliver(2)))).toBe(60_000);
      yield* request.deliver(2);
      expect(request.callbacks()).toHaveLength(2);
      expect(new Set(request.keys()).size).toBe(1);
      expect(request.callbacks()[0]).toEqual(request.callbacks()[1]);
    }),
  );

  suite.effect('waits for a part recorded after the others settled, and reports the rows of a refused one', () =>
    Effect.gen(function* refusedLast() {
      for (const refused of [0, 2]) {
        const request = makeRequest(verdicts);
        const admitted = [0, 1, 2].filter((part) => part !== refused);
        for (const part of admitted) {
          request.record(part);
        }
        const [first = 1, last = 1] = admitted;
        yield* request.deliver(first);
        // As long again as the request has gone without a new part; the test clock stands at zero.
        expect(deferredTo(yield* Effect.exit(request.deliver(last)))).toBe(12_000);
        expect(request.callbacks()).toEqual([]);
        request.refuse(refused, 2, { reason: 'route_not_enrolled', status: 'denied' });
        yield* request.deliver(last);
        const [callback, second] = request.callbacks();
        expect(second).toBeUndefined();
        expect(callback?.job).toMatchObject({ id: partId(0), status: 'completed_partial' });
        const rows = refused === 0 ? itemsOf(callback).slice(0, 2) : itemsOf(callback).slice(-2);
        expect(rows.map(({ effects }) => effects)).toEqual(
          [0, 1].map(() => [{ owner: 'integration.symmy', reason: 'route_not_enrolled', status: 'denied' }]),
        );
      }
    }),
  );

  suite.effect('is sent by the delivery of a part recorded as refused after every other part settled', () =>
    Effect.gen(function* refusedLastWakes() {
      const request = makeRequest(verdicts);
      request.record(0);
      request.record(2);
      yield* request.deliver(0);
      expect(deferredTo(yield* Effect.exit(request.deliver(2)))).toBe(12_000);
      request.refuse(1, 2, { reason: 'route_not_enrolled', status: 'denied' });
      yield* request.deliver(1);
      expect(request.callbacks()).toHaveLength(1);
      expect(request.callbacks()[0]?.job).toMatchObject({ id: partId(0), status: 'completed_partial' });
      expect(itemsOf(request.callbacks()[0])).toHaveLength(5);
      // The part that waited wakes to a callback already sent.
      yield* request.deliver(2);
      expect(request.callbacks()).toHaveLength(1);
    }),
  );

  suite.effect('leaves an unfinished request to its open parts when a part is recorded as refused', () =>
    Effect.gen(function* refusedEarly() {
      const request = makeRequest(verdicts);
      request.record(0);
      request.refuse(1, 1, { reason: 'route_not_enrolled', status: 'denied' });
      yield* request.deliver(1);
      yield* request.deliver(0).pipe(Effect.exit);
      yield* request.deliver(1);
      expect(request.callbacks()).toEqual([]);
      request.record(2);
      yield* request.deliver(1);
      expect(request.callbacks()).toEqual([]);
      yield* request.deliver(2);
      expect(request.callbacks()).toHaveLength(1);
    }),
  );

  suite.effect(
    'lists one page of products and counts every page after that, even when a refusal finishes the request',
    () =>
      Effect.gen(function* productsByPage() {
        for (const [route, count, refused] of [
          ['productsBatch', 4, false],
          ['productsBatch', 5, false],
          ['productsBatch', 9, true],
          ['customersBatch', 9, true],
        ] as const) {
          const request = makeRequest(
            Array.from({ length: count }, (): readonly Verdict[] => ['accepted_change']),
            route,
          );
          for (let part = 0; part < count - 1; part += 1) {
            request.record(part);
            yield* request.deliver(part).pipe(Effect.exit);
          }
          if (refused) {
            request.refuse(count - 1, 2, { reason: 'route_not_enrolled', status: 'denied' });
          } else {
            request.record(count - 1);
          }
          yield* request.deliver(count - 1);
          const [callback] = request.callbacks();
          expect(request.callbacks()).toHaveLength(1);
          if (route === 'productsBatch' && count > 4) {
            expect(callback?.job).toEqual({
              id: partId(0),
              itemCounts: { accepted: refused ? count - 1 : count, not_accepted: refused ? 2 : 0, partial: 0 },
              status: refused ? 'completed_partial' : 'completed_all',
            });
          } else {
            expect(itemsOf(callback)).toHaveLength(refused ? count + 1 : count);
          }
        }
      }),
  );

  suite.effect('counts the items of a request above one page instead of listing them', () =>
    Effect.gen(function* largeRequest() {
      const count = symmyRequestPageParts('customersBatch') + 4;
      const request = makeRequest(
        Array.from({ length: count }, (_, part): readonly Verdict[] =>
          part % 2 === 0 ? ['accepted_change', 'accepted_change'] : ['denied'],
        ),
      );
      for (let part = 0; part < count - 1; part += 1) {
        request.record(part);
        yield* request.deliver(part).pipe(Effect.exit);
      }
      request.refuse(count - 1, 3, { reason: 'route_not_enrolled', status: 'denied' });
      yield* request.deliver(count - 1);
      expect(request.callbacks()).toEqual([
        {
          contract: 'INTERNAL_C14_NOTIFICATION_V1',
          event: 'symmy.import_job.completed',
          job: {
            id: partId(0),
            itemCounts: { accepted: count, not_accepted: count / 2 + 2, partial: 0 },
            status: 'completed_partial',
          },
        },
      ]);
    }),
  );

  suite.effect('reports the steps that ended unavailable once the retries are over, and nothing before', () =>
    Effect.gen(function* exhausted() {
      const cases = [
        { event: 'symmy.import_job.failed', sent: [['unavailable']], status: 'completed_none' },
        {
          event: 'symmy.import_job.completed',
          sent: [['accepted_change', 'unavailable']],
          status: 'completed_partial',
        },
        {
          event: 'symmy.import_job.completed',
          sent: [['accepted_change'], ['unavailable']],
          status: 'completed_partial',
        },
      ] as const;
      for (const { event, sent, status } of cases) {
        const request = makeRequest(sent);
        for (const part of sent.keys()) {
          request.record(part);
        }
        for (const part of sent.keys()) {
          yield* request.deliver(part).pipe(Effect.exit);
        }
        expect(request.callbacks()).toEqual([]);
        const last = sent.length - 1;
        expect(Exit.isFailure(yield* Effect.exit(request.deliver(last, symmyJobRetryPolicy.maxAttempts - 1)))).toBe(
          true,
        );
        expect(request.callbacks()).toEqual([]);
        yield* request.deliver(last, symmyJobRetryPolicy.maxAttempts);
        expect(request.callbacks()).toHaveLength(1);
        const [callback] = request.callbacks();
        expect(callback).toMatchObject({ event, job: { id: partId(0), status } });
        expect(itemsOf(callback).flatMap(({ effects }) => effects.map((effect) => effect.status))).toEqual(sent.flat());
      }
    }),
  );

  suite.effect('is not sent while a part is blocked', () =>
    Effect.gen(function* blockedPart() {
      const request = makeRequest(verdicts);
      for (const part of [0, 1, 2]) {
        request.record(part);
      }
      request.block(1);
      yield* request.deliver(0);
      yield* request.deliver(2);
      expect(request.callbacks()).toEqual([]);
      yield* request.deliver(1);
      expect(request.callbacks()).toHaveLength(1);
    }),
  );
});
