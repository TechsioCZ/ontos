import {
  extractOutboxWorkerSubscriptions,
  loadActiveApplicationComposition,
  loadDatabaseConnectionPair,
} from '@app/core-runtime';
import { CoreDatabase, makeCoreDatabase } from '@app/core-runtime/db/client';
import {
  OutboxWorkerTenantScope,
  OutboxWorkerTenantScopeError,
  OutboxWorkerTenantScopeLive,
} from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerTenantScopeService } from '@app/core-runtime/outbox/worker';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import type { MessageTransport } from '@app/communications-contracts/prepared-submission';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { describe, expect, it } from 'effect-rstest';
import { Reactivity } from 'effect/reactivity';

import {
  domainEvents,
  outboxDeliveries,
  outboxMessages,
  tenantModuleStates,
  tenants,
} from '../../../../packages/core-runtime/src/db/schema.ts';
import { resolveDeadOutboxDelivery } from '../../../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import { makeOutboxRepository } from '../../../../packages/core-runtime/src/outbox/repository.ts';
import { makeOutboxRuntime } from '../../../../packages/core-runtime/src/outbox/runtime.ts';
import { makeNativeOutboxWorkerFixture } from '../../../../packages/core-runtime/tests/support/outbox-worker-native-fixture.ts';
import { MessageHandoff, unavailableMessageHandoffLayer } from '../../src/domain/handoff/message-handoff.ts';
import { recoveryPolicyOf } from '../../src/domain/catalog/message-type.ts';
import { prepareMessageHandoffWorker } from '../../src/workers/prepare-message-handoff.worker.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import type { ProviderEvidenceCase } from '../support/intake-fixtures.ts';
import { decided, intakeWorld, requestFor } from '../support/intake-world.ts';
import { historyOf, intentIdAt } from '../support/history-world.ts';
import { makeRuntimeDatabase, nativeServices, nextId } from '../support/persistence.fixture.ts';
import { fixtureType } from '../unit/support/catalog-fixtures.ts';
import { attemptsOf, recoverableType, retryLinksOf } from '../support/recovery-world.ts';
import { CommunicationRequestIdSchema } from '../../shared/communication-intake.ts';

/**
 * [#1616] Neither Core redelivering a message nor an operator redriving a dead delivery turns an unknown outcome into a
 * second submission. This is the REAL pre-handoff worker under Core's own outbox runtime (claim, retry,
 * dead letter, redrive) on an isolated clone of the native database, with the type's recovery rule APPROVED, so only the
 * unknown effect holds the message back.
 *
 * LABELLED doubles: the Messaging Adapter (`handoffDouble`, which counts every call that reaches it), the other owners,
 * and an injected fault that loses the worker's Tenant scope. Nothing here is provider evidence.
 */

const registrations = [prepareMessageHandoffWorker];
const MAX_DELIVERIES = prepareMessageHandoffWorker.descriptor.retryPolicy.maxAttempts;

/**
 * What goes wrong in one Core delivery. The step runs three scoped transactions: read, begin the attempt, and, after the
 * provider call, record the answer.
 */
const FaultSchema = Schema.Literals(['ANSWER_NOT_STORED', 'ANSWER_STORED_ACK_LOST', 'NONE', 'STORE_UNREACHABLE']);
type Fault = typeof FaultSchema.Type;
const FINISH_TRANSACTION = 3;

const lostScope = Effect.fail(
  new OutboxWorkerTenantScopeError({
    code: 'outbox_worker_tenant_scope_unavailable',
    reason: 'injected loss of the worker Tenant scope',
    retryable: true,
  }),
);

const faultyScope = (real: OutboxWorkerTenantScopeService, fault: Fault): OutboxWorkerTenantScopeService => {
  let transaction = 0;
  return {
    run: (context, observe) =>
      Effect.suspend(() => {
        transaction += 1;
        if (fault === 'STORE_UNREACHABLE' || (fault === 'ANSWER_NOT_STORED' && transaction === FINISH_TRANSACTION)) {
          return lostScope;
        }
        const run = real.run(context, observe);
        // the commit happened; only its acknowledgement is lost
        return fault === 'ANSWER_STORED_ACK_LOST' && transaction === FINISH_TRANSACTION
          ? run.pipe(Effect.andThen(lostScope))
          : run;
      }),
  };
};

const makeHarness = Effect.fn('UnknownOutcomeRedelivery.harness')(function* harness() {
  const composition = makeNativeOutboxWorkerFixture(registrations);
  const snapshot = yield* loadActiveApplicationComposition(composition.authority);
  const { revision } = snapshot.composition;
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'stabilization-1229-payment-entitlement',
    sourceConnections: yield* loadDatabaseConnectionPair(),
  });
  const core = yield* makeCoreDatabase(isolated.connections.runtime);
  const admin = yield* makeCoreDatabase(isolated.connections.admin);
  const crypto = yield* SecureRandom.SecureRandom;
  const outbox = makeOutboxRuntime(makeOutboxRepository(core.executor, crypto));
  const scope = Context.get(
    yield* Layer.build(OutboxWorkerTenantScopeLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, core)))),
    OutboxWorkerTenantScope,
  );
  const database = yield* makeRuntimeDatabase(isolated.connections);
  const startedAt = yield* DateTime.now;
  let hours = 0;

  /** One Tenant with one decided intent whose real self-outbox message Core has matched to the real worker. */
  const tenant = Effect.fn('UnknownOutcomeRedelivery.tenant')(function* tenant(
    answer: () => Effect.Effect<ProviderEvidenceCase>,
    transport: (handoff: ReturnType<typeof handoffDouble>) => Layer.Layer<MessageHandoff> = ({ layer }) => layer,
    type = recoverableType(MAX_DELIVERIES),
  ) {
    const tenantId = yield* nextId;
    yield* core.executor
      .insert(tenants)
      .values({ defaultLocale: 'en', name: 'FICTIONAL redelivery tenant', slug: tenantId, status: 'active', tenantId });
    yield* core.executor
      .insert(tenantModuleStates)
      .values({ moduleKey: 'communications.core', state: 'active', tenantId });
    const world = yield* intakeWorld(database, { tenantId, types: [type] });
    const submitted = yield* world.runner.submit(tenantId, requestFor(tenantId));
    const [published, ...others] = submitted.outbox;
    expect(others).toEqual([]);
    const message = yield* Effect.fromOption(Option.fromNullishOr(published));
    const [event] = yield* core.executor
      .insert(domainEvents)
      .values({
        eventType: message.topic,
        payloadJson: {},
        producerModuleKey: 'communications.core',
        subjectModuleKey: 'communications.core',
        subjectResourceId: tenantId,
        subjectResourceType: 'redelivery-test',
        tenantId,
      })
      .returning({ id: domainEvents.domainEventId });
    const [stored] = yield* core.executor
      .insert(outboxMessages)
      .values({
        domainEventId: (yield* Effect.fromOption(Option.fromNullishOr(event))).id,
        payloadJson: message.payloadJson,
        producerModuleKey: 'communications.core',
        tenantId,
        topic: message.topic,
      })
      .returning({ id: outboxMessages.outboxMessageId });
    const outboxMessageId = (yield* Effect.fromOption(Option.fromNullishOr(stored))).id;
    yield* outbox.matchMessages({ compositionRevision: revision });
    const handoff = handoffDouble(answer);
    const bound = transport(handoff);
    const result = decided(submitted);
    const requestId = CommunicationRequestIdSchema.make(result.requestId);
    const intentId = yield* intentIdAt(result.decision.kind === 'MESSAGE_INTENTS' ? result.decision.intents : []);

    /** One Core cycle, an hour later than the last so every backoff and lease has passed. */
    const deliver = (fault: Fault = 'NONE') =>
      Effect.suspend(() => {
        hours += 1;
        return composition
          .bind(
            registrations,
            outbox.runCycle({
              claimOwner: 'unknown-outcome-redelivery',
              compositionRevision: revision,
              maxDeliveries: 1,
              now: DateTime.toDateUtc(DateTime.add(startedAt, { hours })),
              registrations,
              subscriptions: extractOutboxWorkerSubscriptions(registrations),
            }),
          )
          .pipe(
            Effect.provide(Layer.mergeAll(world.portsFor(world.types), bound, NodeCrypto.layer)),
            Effect.provideService(OutboxWorkerTenantScope, faultyScope(scope, fault)),
          );
      });
    const delivery = core.executor
      .select({ attemptsCount: outboxDeliveries.attemptsCount, status: outboxDeliveries.status })
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.outboxMessageId, outboxMessageId));
    /** The operator's own decision for the dead delivery, exactly as `outbox-dead-delivery.mts` records it. */
    const redrive = admin.executor.transaction((transaction) =>
      resolveDeadOutboxDelivery(transaction, {
        action: 'redrive',
        operatorName: 'operator@example.test',
        outboxMessageId,
        reason: 'FICTIONAL redrive after the store recovered',
        tenantId,
        workerKey: prepareMessageHandoffWorker.descriptor.workerKey,
      }),
    );
    const attempts = attemptsOf(world, intentId).pipe(
      Effect.map((rows) => rows.map(({ attemptNumber, evidence, state }) => ({ attemptNumber, evidence, state }))),
    );
    return {
      attempts,
      deliver,
      delivery,
      handoff,
      history: historyOf(world, requestId).pipe(Effect.map(({ feed }) => feed.messages)),
      redrive,
      releases: world.release.requests,
      retryLinks: retryLinksOf(world, intentId),
    };
  });

  /** Fails the delivery until Core gives it up, then redrives it. */
  const deadThenRedriven = Effect.fn('UnknownOutcomeRedelivery.deadThenRedriven')(function* deadThenRedriven(
    one: Effect.Success<ReturnType<typeof tenant>>,
  ) {
    for (let delivery = 2; delivery <= MAX_DELIVERIES; delivery += 1) {
      yield* one.deliver('STORE_UNREACHABLE');
    }
    expect(yield* one.delivery).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
    expect(yield* one.redrive).toMatchObject({ action: 'redrive', deliveryStatus: 'pending' });
  });

  return { deadThenRedriven, tenant };
});

const accepted = () =>
  Effect.succeed({ kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: 'ref-repaired' } as const);

const providerUnavailable = () => Effect.succeed({ kind: 'UNAVAILABLE', reason: 'provider_unavailable' } as const);

const unknownAnswers: readonly {
  readonly answer: () => Effect.Effect<ProviderEvidenceCase>;
  readonly name: string;
  readonly stored: { readonly kind: string; readonly reason: string };
}[] = [
  ...(
    [
      { kind: 'UNAVAILABLE', reason: 'provider_unavailable' },
      { kind: 'INDETERMINATE', reason: 'transport' },
      { kind: 'INDETERMINATE', reason: 'response_invalid' },
      { kind: 'INDETERMINATE', reason: 'timeout' },
    ] as const
  ).map((outcome) => ({ answer: () => Effect.succeed(outcome), name: outcome.reason, stored: outcome })),
  {
    answer: () => Effect.die('the adapter broke after it may have submitted'),
    name: 'adapter defect',
    stored: { kind: 'INDETERMINATE', reason: 'transport' },
  },
];

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, Reactivity.layer, nativeServices);

describe('Core redelivery and operator redrive after an unknown submission outcome (#1616)', () => {
  it.live(
    'never reach the adapter a second time, whether or not the answer was stored',
    () =>
      Effect.gen(function* neverResent() {
        const harness = yield* makeHarness();
        for (const { answer, name, stored } of unknownAnswers) {
          // the answer is stored, Core never learns it and delivers the message again
          const redelivered = yield* harness.tenant(answer);
          expect(yield* redelivered.deliver('ANSWER_STORED_ACK_LOST')).toMatchObject({ claimed: 1, retried: 1 });
          expect(yield* redelivered.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect([name, redelivered.handoff.calls.length]).toEqual([name, 1]);
          expect(yield* redelivered.delivery).toEqual([{ attemptsCount: 2, status: 'done' }]);
          expect(yield* redelivered.attempts).toMatchObject([
            { attemptNumber: 1, evidence: stored, state: stored.kind },
          ]);
          expect(yield* redelivered.retryLinks).toEqual([]);
          // D21 keeps the doubt: never a failure, which would claim a proven non-acceptance
          expect(yield* redelivered.history).toMatchObject([{ attention: 'UNKNOWN', status: 'INDETERMINATE' }]);
          // a settled delivery is not even redrivable
          expect(yield* Effect.flip(redelivered.redrive)).toMatchObject({ code: 'outbox_delivery_not_dead' });

          const redriven = yield* harness.tenant(answer);
          yield* redriven.deliver('ANSWER_STORED_ACK_LOST');
          yield* harness.deadThenRedriven(redriven);
          expect(yield* redriven.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
          expect([name, redriven.handoff.calls.length]).toEqual([name, 1]);
          expect(yield* redriven.attempts).toMatchObject([{ attemptNumber: 1, state: stored.kind }]);
          expect(yield* redriven.retryLinks).toEqual([]);
        }

        // the worker lost the answer altogether: the attempt stays PREPARED, which is just as unknown
        const unrecorded = yield* harness.tenant(providerUnavailable);
        expect(yield* unrecorded.deliver('ANSWER_NOT_STORED')).toMatchObject({ claimed: 1, retried: 1 });
        yield* harness.deadThenRedriven(unrecorded);
        expect(yield* unrecorded.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
        expect(unrecorded.handoff.calls).toHaveLength(1);
        expect(yield* unrecorded.attempts).toMatchObject([{ attemptNumber: 1, state: 'PREPARED' }]);
        expect(yield* unrecorded.retryLinks).toEqual([]);
        expect(yield* unrecorded.history).toMatchObject([{ status: 'PROVIDER_SUBMITTED' }]);
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 120_000 },
  );

  it.live(
    'control: the same harness does see the next attempt when D21 allows one',
    () =>
      Effect.gen(function* control() {
        const harness = yield* makeHarness();
        // nothing submitted continues with or without a recovery rule
        let unconfiguredAnswers = 2;
        const provenNoRequest = yield* harness.tenant(() => {
          unconfiguredAnswers -= 1;
          return unconfiguredAnswers < 0
            ? accepted()
            : Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const);
        });
        yield* provenNoRequest.deliver('ANSWER_STORED_ACK_LOST');
        // a broken configuration fails the delivery after it is recorded, so Core keeps it (#1634)
        expect(yield* provenNoRequest.deliver()).toMatchObject({ claimed: 1, retried: 1 });
        // repaired: the delivery finishes, so it claims no later cycle of this harness
        expect(yield* provenNoRequest.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
        expect(provenNoRequest.handoff.calls).toHaveLength(3);
        expect(yield* provenNoRequest.attempts).toMatchObject([
          { attemptNumber: 1, state: 'UNAVAILABLE' },
          { attemptNumber: 2, state: 'UNAVAILABLE' },
          { attemptNumber: 3, state: 'ACCEPTED' },
        ]);
        expect(yield* provenNoRequest.retryLinks).toMatchObject([
          { basisKind: 'PRIOR_NOT_ATTEMPTED' },
          { basisKind: 'PRIOR_NOT_ATTEMPTED' },
        ]);

        // last, because its delivery stays pending: a temporary refusal continues only under the type's approved recovery
        // rule, so the rule of the cases above is really in force
        const refused = yield* harness.tenant(() =>
          Effect.succeed({ kind: 'REJECTED', reason: 'rate_limited' } as const),
        );
        yield* refused.deliver('ANSWER_STORED_ACK_LOST');
        yield* refused.deliver();
        expect(refused.handoff.calls).toHaveLength(2);
        expect(yield* refused.retryLinks).toMatchObject([{ basisKind: 'PRIOR_REJECTED' }]);
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 120_000 },
  );
});

/**
 * A transport whose provider configuration is broken until a test repairs it, found when the message is bound: no request is
 * possible. LABELLED double around the counting one.
 */
const brokenConfiguration = () => {
  const state = { broken: true };
  const over = (handoff: ReturnType<typeof handoffDouble>) =>
    Layer.effect(
      MessageHandoff,
      MessageHandoff.pipe(
        Effect.map((transport): MessageTransport => ({
          bind: (message) =>
            state.broken
              ? Effect.succeed({
                  kind: 'NOT_SUBMITTED',
                  result: {
                    attemptId: message.attemptId,
                    intentId: message.intentId,
                    outcome: { kind: 'UNAVAILABLE', reason: 'configuration' },
                    tenantId: message.tenantId,
                  },
                })
              : transport.bind(message),
        })),
      ),
    ).pipe(Layer.provide(handoff.layer));
  return { over, state };
};

describe('a broken provider configuration keeps the message redrivable (#1634)', () => {
  it.live(
    'is redelivered, goes dead with nothing sent, and a redrive after the repair makes exactly one call',
    () =>
      Effect.gen(function* repaired() {
        const harness = yield* makeHarness();
        const configuration = brokenConfiguration();
        const one = yield* harness.tenant(accepted, configuration.over);
        for (let delivery = 1; delivery <= MAX_DELIVERIES; delivery += 1) {
          yield* one.deliver();
        }
        expect(yield* one.delivery).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
        // every delivery was a fresh attempt with its own release, and none of them reached the provider
        expect((yield* one.attempts).map(({ attemptNumber, state }) => [attemptNumber, state])).toEqual(
          Array.from({ length: MAX_DELIVERIES }, (_, index) => [index + 1, 'UNAVAILABLE']),
        );
        expect(new Set(one.releases.map(({ binding }) => binding.attemptId)).size).toBe(MAX_DELIVERIES);
        expect(one.handoff.calls).toEqual([]);
        expect(yield* one.history).toMatchObject([{ attention: 'IN_PROGRESS', status: 'PREPARED' }]);

        configuration.state.broken = false;
        expect(yield* one.redrive).toMatchObject({ action: 'redrive', deliveryStatus: 'pending' });
        expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
        expect(one.handoff.calls).toHaveLength(1);
        expect(yield* one.delivery).toMatchObject([{ status: 'done' }]);
        expect((yield* one.attempts).at(-1)).toMatchObject({ attemptNumber: MAX_DELIVERIES + 1, state: 'ACCEPTED' });
        expect((yield* one.retryLinks).map(({ basisKind }) => basisKind)).toEqual(
          Array.from({ length: MAX_DELIVERIES }, () => 'PRIOR_NOT_ATTEMPTED'),
        );
        expect(yield* one.history).toMatchObject([{ status: 'PROVIDER_ACCEPTED' }]);
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 120_000 },
  );

  /**
   * PINNED, AWAITING PRODUCT-OWNER CONFIRMATION (`docs/architecture/MESSAGING_ADAPTER.md`): every Core delivery after a
   * proven non-submission begins a new attempt, also for a type that approved no recovery at all (as the Auth types).
   */
  it.live(
    'a type without any recovery rule gets a new attempt on every delivery and redrive while nothing was submitted',
    () =>
      Effect.gen(function* ruleless() {
        const harness = yield* makeHarness();
        let broken = true;
        const type = fixtureType();
        expect(recoveryPolicyOf(type)).toEqual({ kind: 'NONE' });
        const one = yield* harness.tenant(
          () => (broken ? Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const) : accepted()),
          undefined,
          type,
        );
        for (let delivery = 1; delivery <= MAX_DELIVERIES; delivery += 1) {
          yield* one.deliver();
        }
        expect(yield* one.delivery).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
        expect((yield* one.attempts).map(({ state }) => state)).toEqual(
          Array.from({ length: MAX_DELIVERIES }, () => 'UNAVAILABLE'),
        );
        // each attempt asked its own protected release
        expect(new Set(one.releases.map(({ binding }) => binding.attemptId)).size).toBe(MAX_DELIVERIES);

        broken = false;
        yield* one.redrive;
        expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
        expect((yield* one.attempts).at(-1)).toMatchObject({ attemptNumber: MAX_DELIVERIES + 1, state: 'ACCEPTED' });
        expect((yield* one.retryLinks).map(({ basisKind }) => basisKind)).toEqual(
          Array.from({ length: MAX_DELIVERIES }, () => 'PRIOR_NOT_ATTEMPTED'),
        );
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 120_000 },
  );

  it.live(
    'keeps the delivery when the submission itself finds the configuration broken; no adapter at all stays final',
    () =>
      Effect.gen(function* atSubmission() {
        const harness = yield* makeHarness();
        let broken = true;
        const one = yield* harness.tenant(() =>
          broken ? Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const) : accepted(),
        );
        expect(yield* one.deliver()).toMatchObject({ claimed: 1, retried: 1 });
        expect(yield* one.delivery).toEqual([{ attemptsCount: 1, status: 'pending' }]);
        broken = false;
        expect(yield* one.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
        expect((yield* one.attempts).map(({ state }) => state)).toEqual(['UNAVAILABLE', 'ACCEPTED']);

        // the control: a deployment with no adapter configured at all is not waiting for a repair
        const unconfigured = yield* harness.tenant(accepted, () => unavailableMessageHandoffLayer);
        expect(yield* unconfigured.deliver()).toMatchObject({ claimed: 1, succeeded: 1 });
        expect(yield* unconfigured.delivery).toEqual([{ attemptsCount: 1, status: 'done' }]);
        expect((yield* unconfigured.attempts).map(({ state }) => state)).toEqual(['NOT_ATTEMPTED']);
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 120_000 },
  );
});
