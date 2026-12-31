import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { OutboxWorkerDeferred, OutboxWorkerTenantScope } from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerTenantScopeView } from '@app/core-runtime/outbox/worker';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { DateTime, Effect, Layer, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { OutboxPayloadSchema as ProviderObservationRecordedPayloadSchema } from '../../shared/outbox/communications-core-provider-observation-recorded-v1.ts';
import { IngestProviderObservationPayloadSchema } from '../../shared/provider-observation-ingest.ts';
import { ingestProviderObservationAction } from '../../src/actions/ingest-provider-observation.action.ts';
import { PREPARE_MESSAGE_HANDOFF_LEASE_MS } from '../../src/handoff/handoff-lease.ts';
import { MessageHandoffRelayUnavailable } from '../../src/handoff/handoff-relay-unavailable.ts';
import {
  HandoffConfigurationUnavailable,
  requireRedeliveryWhenRetryDue,
} from '../../src/handoff/process-intent-handoff.ts';
import { MessageHandoffRequester } from '../../src/integrations/handoff-relay.ts';
import type { RelayMessageHandoffPayload } from '../../shared/message-handoff-relay.ts';
import type { ProviderObservationInput } from '../../src/domain/history/provider-observation.ts';
import { ingestProviderObservationService } from '../../src/services/ingest-provider-observation.service.ts';
import { handleReconcileProviderEvidence } from '../../src/workers/reconcile-provider-evidence.worker.ts';
import { communicationsRegistration } from '../../vertical.registration.ts';
import { privacyNotAllowed } from '../unit/support/privacy-fixtures.ts';
import { relayActionOf, relayAnswerOf } from '../support/handoff-relay.ts';
import { decideOne, intentHistoryOf, minutesFromNow, scopedIn, targetOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativePlatform, nextId } from '../support/persistence.fixture.ts';
import {
  answers,
  attemptsOf,
  conflictsOf,
  crashAfterProviderCall,
  intentRowOf,
  kindOf,
  observationsOf,
  recoverableType,
  resolutionsOf,
  retryLinksOf,
  stepWith,
  recoveriesOf,
} from '../support/recovery-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';
import { begunAttempt } from '../support/call-boundary-world.spec.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1402 AC-03/04/05, #1403 D1/D5/AC-02, T2-09] The provider observation ingest THROUGH the public boundary of the Action
 * runtime, as the registered Messaging Adapter calls it, and the production entry of reconciliation: the self-outbox message the
 * Action queues, delivered to the owner's own worker. The evidence is the labelled step 22 double (no real provider, callback or
 * transport exists); the store is native PostgreSQL through the real scoped routines. Nothing here claims real delivery.
 */
const encode = Schema.encodeSync(IngestProviderObservationPayloadSchema);
const RECORDED_TOPIC = 'communications.core.provider-observation-recorded.v1';
/** The adapter is an integration principal that calls with its managed API key; its workload binding is the gate's concern. */
const adapterOf = (tenantId: string, principalId: string) => ({
  authBindingId: '99999999-9999-4999-8999-999999999999',
  authContextRef: 'api-key:fixture-messaging-adapter',
  authMethod: 'api_key' as const,
  principalId,
  tenantId,
});

const setup = (options: Parameters<typeof intakeWorld>[1] = {}) =>
  makeRuntimeDatabase().pipe(Effect.flatMap((database) => intakeWorld(database, options)));

/** The Messaging Adapter calling the PUBLIC Action; the Action's own service is the real one, over the world's native store. */
const boundary = Effect.fn('ObservationIngestTest.boundary')(function* adapterBoundary(world: World) {
  const principalId = yield* nextId;
  const messages: { readonly payloadJson: unknown; readonly topic: string }[] = [];
  let sequence = 0;
  const issue = (observation: ProviderObservationInput) => {
    sequence += 1;
    const key = `adapter-call-${String(sequence)}`;
    // The runtime harness scripts Core's database, not the owner's native store. Open that native transaction first
    // and bind its service once: the handler must never acquire a second connection inside its commit phase.
    return world.database
      .inTenant(world.tenantId, (transaction) =>
        Effect.gen(function* ingestInOwnerTransaction() {
          const services = yield* ingestProviderObservationService(transaction);
          const harness = yield* makeActionTestHarness({
            access: 'allowed',
            ownerRegistration: communicationsRegistration,
            services: [bindActionTestServices(ingestProviderObservationAction, services)],
          });
          const result = yield* harness.runtime.runAction({
            payload: encode(observation),
            principal: adapterOf(world.tenantId, principalId),
            registration: ingestProviderObservationAction,
            transport: { correlationId: key, idempotencyKey: key },
          });
          for (const { evidence } of harness.snapshot().committed) {
            for (const { message } of evidence.outboxMessages) {
              messages.push(message);
            }
          }
          return result;
        }),
      )
      .pipe(Effect.provideContext(world.crypto));
  };
  const queued = () => messages.filter(({ topic }) => topic === RECORDED_TOPIC);
  return { issue, queued };
});

const submitted = Effect.fn('ObservationIngestTest.submitted')(function* submittedWith(
  answer: () =>
    | ReturnType<typeof answers.accepted>
    | ReturnType<typeof answers.timeout>
    | ReturnType<typeof answers.rateLimited>,
  options?: Parameters<typeof intakeWorld>[1],
) {
  const world = yield* setup(options ?? { types: [recoverableType()] });
  const handoff = handoffDouble(answer);
  const { intentId, requestId } = yield* decideOne(world);
  yield* stepWith(world, handoff, intentId);
  const [attempt] = yield* attemptsOf(world, intentId);
  const attemptId = attempt?.attemptId ?? '';
  return { attemptId, handoff, intentId, requestId, target: targetOf(world, intentId, attemptId), world };
});

const contextOf = (tenantId: string): OutboxWorkerHandlerContext =>
  attestOutboxWorkerHandlerContext({
    attemptNumber: 1,
    claimId: 'claim-1',
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: 'communications.core',
    deliveryId: 'delivery-1',
    domainEventId: 'event-1',
    legalEntityScope: 'forbidden',
    messageId: 'message-1',
    producerModuleKey: 'communications.core',
    tenantId,
    tenantSequenceNo: 1n,
    topic: RECORDED_TOPIC,
    workerKey: 'communications.core.reconcile-provider-evidence',
  });
const decodePayload = Schema.decodeUnknownSync(ProviderObservationRecordedPayloadSchema);
const at = (minutes: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 25, 10, minutes));

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the Messaging Adapter hands a provider observation to the public Action (#1402, T2-09)',
  (suite) => {
    suite.effect(
      'records an acceptance idempotently: the same event again is a duplicate and queues nothing more',
      () =>
        Effect.gen(function* acceptance() {
          const { intentId, requestId, target, world } = yield* submitted(answers.timeout);
          const adapter = yield* boundary(world);
          const observation = step22Double.acceptanceProven(
            target,
            { key: 'evt-accepted-1', observedAt: at(1) },
            'RECONCILIATION',
          );
          expect(yield* adapter.issue(observation)).toEqual({ outcome: 'RECORDED' });
          // a new key of the same event is no new evidence: the provider's own event identity makes it a duplicate
          expect(yield* adapter.issue(observation)).toEqual({ outcome: 'DUPLICATE' });
          expect((yield* observationsOf(world, intentId)).map(({ kind }) => kind)).toEqual(['ACCEPTANCE_PROVEN']);
          // ONE self-outbox message, carrying identities only, queued in the Action's own transaction for the reconciliation worker
          expect(adapter.queued()).toHaveLength(1);
          expect(adapter.queued()[0]?.payloadJson).toEqual({ attemptId: target.attemptId, intentId });
          const record = yield* intentHistoryOf(world, requestId);
          expect(record.history.summary).toMatchObject({ deliveryProven: false, providerAccepted: true });
          expect(record.history.summary.status).not.toBe('DELIVERED');
        }),
    );

    suite.effect(
      'says DELIVERED only for a provider event the adapter proved, and keeps the acceptance beside it',
      () =>
        Effect.gen(function* delivered() {
          const { intentId, requestId, target, world } = yield* submitted(answers.accepted);
          const adapter = yield* boundary(world);
          expect((yield* intentHistoryOf(world, requestId)).history.summary).toMatchObject({
            deliveryProven: false,
            status: 'PROVIDER_ACCEPTED',
          });
          expect(
            yield* adapter.issue(step22Double.delivered(target, { key: 'evt-delivered-1', observedAt: at(5) })),
          ).toEqual({ outcome: 'RECORDED' });
          expect((yield* intentHistoryOf(world, requestId)).history.summary).toMatchObject({
            deliveryProven: true,
            providerAccepted: true,
            status: 'DELIVERED',
          });
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['ACCEPTED']);
        }),
    );

    suite.effect('appends a late bounce after the acceptance: the acceptance stays and the history says FAILED', () =>
      Effect.gen(function* lateBounce() {
        const { intentId, requestId, target, world } = yield* submitted(answers.accepted);
        const adapter = yield* boundary(world);
        expect(yield* adapter.issue(step22Double.bounced(target, { key: 'evt-bounce-1', observedAt: at(30) }))).toEqual(
          {
            outcome: 'RECORDED',
          },
        );
        const record = yield* intentHistoryOf(world, requestId);
        expect(record.history.summary).toMatchObject({ providerAccepted: true, status: 'FAILED' });
        expect((yield* observationsOf(world, intentId)).map(({ kind }) => kind)).toEqual(['DELIVERY_FAILED']);
        // the attempt itself was never edited: the acceptance is the history of what the provider said then
        expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['ACCEPTED']);
      }),
    );

    suite.effect(
      'keeps contradictory evidence INDETERMINATE and never prefers a side; the same event with another content is a conflict',
      () =>
        Effect.gen(function* contradiction() {
          const { handoff, intentId, requestId, target, world } = yield* submitted(answers.accepted);
          const adapter = yield* boundary(world);
          expect(
            yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(10) })),
          ).toEqual({ outcome: 'RECORDED' });
          expect((yield* intentHistoryOf(world, requestId)).history.summary).toMatchObject({
            contradictory: true,
            status: 'INDETERMINATE',
          });
          // the same identity with another claimed content: the first stays untouched, the disagreement is a trace
          expect(
            yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(11) })),
          ).toEqual({ outcome: 'CONFLICT' });
          expect(yield* conflictsOf(world, intentId)).toHaveLength(1);
          expect(adapter.queued()).toHaveLength(1);
          // nothing is ever sent again because of evidence
          expect(kindOf(yield* stepWith(world, handoff, intentId))).toMatch(/^SKIPPED:/u);
          expect(handoff.calls).toHaveLength(1);
        }),
    );

    suite.effect(
      '[T2-7] a permanent bounce recorded under the earlier mapping as a drop, delivered again as a bounce, is a duplicate',
      () =>
        Effect.gen(function* earlierMapping() {
          const { intentId, target, world } = yield* submitted(answers.accepted);
          const adapter = yield* boundary(world);
          const details = { key: 'evt-noemail-1', observedAt: at(10) };
          // before T2-7 a Permanent/NoEmail bounce of this very event was recorded as a drop by the provider
          expect(yield* adapter.issue(step22Double.bounced(target, details, 'DROPPED_BY_PROVIDER'))).toEqual({
            outcome: 'RECORDED',
          });
          expect(yield* adapter.issue(step22Double.bounced(target, details, 'BOUNCED_PERMANENT'))).toEqual({
            outcome: 'DUPLICATE',
          });
          expect(yield* conflictsOf(world, intentId)).toEqual([]);
          // the first record stays exactly as it was recorded
          expect((yield* observationsOf(world, intentId)).map(({ evidence }) => evidence)).toEqual([
            { basis: 'PROVIDER_EVENT', failureClass: 'DROPPED_BY_PROVIDER', kind: 'DELIVERY_FAILED' },
          ]);
          // anything else that differs is still a conflict: another time, or a transient class
          expect(
            yield* adapter.issue(step22Double.bounced(target, { ...details, observedAt: at(11) }, 'BOUNCED_PERMANENT')),
          ).toEqual({ outcome: 'CONFLICT' });
          expect(yield* adapter.issue(step22Double.bounced(target, details, 'BOUNCED_TRANSIENT'))).toEqual({
            outcome: 'CONFLICT',
          });
        }),
    );

    suite.effect(
      'a bounce recorded as BOUNCED_PERMANENT and delivered again as a drop is a conflict: only the old mapping settles',
      () =>
        Effect.gen(function* reversed() {
          const { intentId, target, world } = yield* submitted(answers.accepted);
          const adapter = yield* boundary(world);
          const details = { key: 'evt-noemail-2', observedAt: at(10) };
          expect(yield* adapter.issue(step22Double.bounced(target, details, 'BOUNCED_PERMANENT'))).toEqual({
            outcome: 'RECORDED',
          });
          expect(yield* adapter.issue(step22Double.bounced(target, details, 'DROPPED_BY_PROVIDER'))).toEqual({
            outcome: 'CONFLICT',
          });
          expect(yield* conflictsOf(world, intentId)).toHaveLength(1);
        }),
    );

    suite.effect(
      '[T3-30 #1652 GOLD F8] a callback for an attempt with no binding, no call permit and no answer is not its authority',
      () =>
        Effect.gen(function* authorityless() {
          const world = yield* setup({ types: [recoverableType()] });
          // Recreate a historical row by stopping before the binding and call permit.
          const { attemptId, intentId } = yield* begunAttempt(world);
          const adapter = yield* boundary(world);
          const target = targetOf(world, intentId, attemptId);
          const details = { key: 'evt-first-callback', observedAt: at(10), providerKey: 'resend:account-x:production' };
          expect(yield* adapter.issue(step22Double.acceptanceProven(target, details, 'PROVIDER_EVENT'))).toEqual({
            outcome: 'UNBOUND',
          });
          expect(
            yield* adapter.issue(step22Double.delivered(target, { ...details, key: 'evt-second-callback' })),
          ).toEqual({ outcome: 'UNBOUND' });
          // nothing about the attempt changed and nothing is recorded that a later callback could be bound to
          expect(yield* observationsOf(world, intentId)).toEqual([]);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['PREPARED']);
        }),
    );

    suite.effect('answers UNBOUND for a Tenant it does not belong to and records nothing', () =>
      Effect.gen(function* foreignTenant() {
        const { intentId, target, world } = yield* submitted(answers.accepted);
        const adapter = yield* boundary(world);
        const claimed = step22Double.delivered(
          { ...target, tenantId: yield* nextId },
          { key: 'evt-foreign', observedAt: at(2) },
        );
        expect(yield* adapter.issue(claimed)).toEqual({ outcome: 'UNBOUND' });
        expect(yield* observationsOf(world, intentId)).toEqual([]);
        expect(adapter.queued()).toEqual([]);
      }),
    );
  },
);

/** A relay double that applies the REAL relay read to what the reconcile delivery asks, and keeps what it admits. */
const relayFor = (world: World) => {
  const asked: RelayMessageHandoffPayload[] = [];
  const admitted: RelayMessageHandoffPayload[] = [];
  const state = { reachable: true };
  const requester = MessageHandoffRequester.of({
    request: (payload) =>
      Effect.suspend(() => {
        if (!state.reachable) {
          return Effect.fail(
            new MessageHandoffRelayUnavailable({ code: 'HANDOFF_RELAY_UNAVAILABLE', reason: 'fictional outage' }),
          );
        }
        asked.push(payload);
        return relayAnswerOf(world, payload).pipe(
          Effect.scoped,
          Effect.map(({ kind }) => {
            if (kind !== 'DUE') {
              return 'NOT_FIRST' as const;
            }
            admitted.push(payload);
            return 'REQUESTED' as const;
          }),
        );
      }),
  });
  return { admitted, asked, requester, state };
};

/** One delivery of the queued message to the worker itself: no owner port of a release is of use to it. */
const reconcileDelivery = (
  world: World,
  payload: { attemptId: string; intentId: string },
  next: ReturnType<typeof handoffDouble>,
  requester: typeof MessageHandoffRequester.Service,
) => {
  const tenantScope = {
    run: <Failure, Requirements>(
      context: OutboxWorkerHandlerContext,
      observe: (scope: OutboxWorkerTenantScopeView) => Effect.Effect<void, Failure, Requirements>,
    ) =>
      world.database
        .inTenant(context.tenantId, (transaction) =>
          observe({
            completionPublisher: { publish: () => Effect.die('Completion belongs to Core delivery') },
            readOriginalActionInvocation: () => Effect.succeed(Option.none()),
            readWorkloadPrincipalEligibility: () => Effect.die('Not used by this worker'),
            routineInvoker: transaction,
            tenantId: context.tenantId,
          }),
        )
        .pipe(Effect.orDie),
  };
  return Effect.scoped(
    Effect.gen(function* reconcile() {
      const ports = yield* Layer.build(Layer.merge(world.portsFor(world.types), next.layer));
      return yield* handleReconcileProviderEvidence(decodePayload(payload), contextOf(world.tenantId)).pipe(
        Effect.provideService(OutboxWorkerTenantScope, tenantScope),
        Effect.provideService(MessageHandoffRequester, requester),
        Effect.provideContext(ports),
      );
    }),
  );
};

/**
 * The reconcile delivery and then what its relay ask leads to: the pre-handoff worker's own step, with the adapter double
 * that would answer the continuation. The relay hop itself (the Action and its queued message) is not run here.
 */
const deliver = (
  world: World,
  payload: { attemptId: string; intentId: string },
  next: ReturnType<typeof handoffDouble>,
) => {
  const relay = relayFor(world);
  return reconcileDelivery(world, payload, next, relay.requester).pipe(
    Effect.andThen(
      Effect.forEach(
        relay.admitted,
        ({ intentId }) => stepWith(world, next, intentId).pipe(Effect.flatMap(requireRedeliveryWhenRetryDue)),
        { concurrency: 1, discard: true },
      ),
    ),
  );
};

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'the recorded observation reaches reconciliation through the owner worker (#1403, T2-09)',
  (suite) => {
    suite.effect(
      'an INDETERMINATE attempt is reconciled and the SAME intent continues only after a proven non-acceptance and a fresh gate pass',
      () =>
        Effect.gen(function* unblocks() {
          const { attemptId, handoff, intentId, target, world } = yield* submitted(answers.timeout);
          const adapter = yield* boundary(world);
          const next = handoffDouble(answers.accepted);
          const payload = { attemptId, intentId };
          const before = yield* intentRowOf(world, intentId);
          // an unknown effect blocks: a delivery of the worker before any proof sends nothing and burns no attempt
          yield* deliver(world, payload, next);
          expect(next.calls).toEqual([]);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['INDETERMINATE']);
          // the adapter proves the provider did NOT accept it: that is recorded and queues the reconciliation
          expect(
            yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(3) })),
          ).toEqual({ outcome: 'RECORDED' });
          const gatesBefore = world.privacy.queries.length;
          yield* deliver(world, payload, next);
          // the SAME intent continued: attempt 2, linked to the proof, after Privacy was asked AGAIN
          expect(next.calls).toHaveLength(1);
          expect(
            (yield* attemptsOf(world, intentId)).map(({ attemptNumber, state }) => `${String(attemptNumber)}:${state}`),
          ).toEqual(['1:INDETERMINATE', '2:ACCEPTED']);
          expect(yield* retryLinksOf(world, intentId)).toMatchObject([{ basisKind: 'RECONCILED_NON_ACCEPTANCE' }]);
          expect(world.privacy.queries.length).toBeGreaterThan(gatesBefore);
          expect(yield* intentRowOf(world, intentId)).toEqual(before);
          // the first provider call was never repeated blindly, and an accepted retry is never sent again
          expect(handoff.calls).toHaveLength(1);
          yield* deliver(world, payload, next);
          expect(next.calls).toHaveLength(1);
        }),
    );

    suite.effect(
      'the reconcile delivery itself asks no owner for anything and calls no transport: it asks the relay (#1632)',
      () =>
        Effect.gen(function* handsOver() {
          const { attemptId, intentId, requestId, target, world } = yield* submitted(answers.timeout);
          const adapter = yield* boundary(world);
          const next = handoffDouble(answers.accepted);
          const relay = relayFor(world);
          const payload = { attemptId, intentId };
          yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(3) }));
          const asked = () => [
            world.source.state.reads,
            world.recipientAuthority.queries.length,
            world.privacy.queries.length,
            world.release.requests.length,
          ];
          const before = asked();
          // a relay that cannot be asked fails the delivery, so Core keeps it
          relay.state.reachable = false;
          expect(yield* Effect.flip(reconcileDelivery(world, payload, next, relay.requester))).toMatchObject({
            code: 'HANDOFF_RELAY_UNAVAILABLE',
          });
          relay.state.reachable = true;
          yield* reconcileDelivery(world, payload, next, relay.requester);
          expect(relay.admitted).toEqual([{ intentId, requestId }]);
          expect(asked()).toEqual(before);
          expect(next.calls).toEqual([]);
          expect(yield* attemptsOf(world, intentId)).toHaveLength(1);
          expect(yield* recoveriesOf(world, intentId)).toEqual([]);
          // the step the relay leads to releases anew for the next attempt of the same intent
          yield* stepWith(world, next, intentId);
          expect(world.release.requests).toHaveLength(Number(before[3]) + 1);
          expect(next.calls).toHaveLength(1);
        }),
    );

    suite.effect(
      'the whole hop: reconcile delivery, relay Action, the message it queues, and the pre-handoff step that releases anew (#1632)',
      () =>
        Effect.gen(function* wholeHop() {
          const { attemptId, intentId, requestId, target, world } = yield* submitted(answers.timeout);
          const adapter = yield* boundary(world);
          const relayAction = yield* relayActionOf(world);
          const next = handoffDouble(answers.accepted);
          const requester = MessageHandoffRequester.of({
            request: (payload) =>
              relayAction.ask(payload).pipe(
                Effect.scoped,
                Effect.orDie,
                Effect.map((code) => (code === 'REQUESTED' ? 'REQUESTED' : 'NOT_FIRST')),
              ),
          });
          yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(3) }));
          const releases = world.release.requests.length;

          yield* reconcileDelivery(world, { attemptId, intentId }, next, requester);
          // the delivery itself only asked: the Action queued one message with identities, nothing was sent or released
          expect(relayAction.queued()).toStrictEqual([{ intentId, requestId }]);
          expect(next.calls).toEqual([]);
          expect(world.release.requests).toHaveLength(releases);

          // the pre-handoff worker consumes that message
          expect(
            yield* stepWith(world, next, intentId).pipe(Effect.flatMap(requireRedeliveryWhenRetryDue)),
          ).toBeUndefined();
          expect(world.release.requests).toHaveLength(releases + 1);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['INDETERMINATE', 'ACCEPTED']);
          // an accepted intent is relayed no more, and a second reconcile delivery asks nothing that sends
          yield* reconcileDelivery(world, { attemptId, intentId }, next, requester);
          expect(relayAction.queued()).toHaveLength(1);
          expect(next.calls).toHaveLength(1);
        }),
    );

    suite.effect('a type with no approved rule halts in the reconcile delivery and asks the relay nothing', () =>
      Effect.gen(function* noRule() {
        const { attemptId, intentId, target, world } = yield* submitted(answers.timeout, {});
        const adapter = yield* boundary(world);
        const next = handoffDouble(answers.accepted);
        const relay = relayFor(world);
        yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(3) }));
        yield* reconcileDelivery(world, { attemptId, intentId }, next, relay.requester);
        expect(relay.asked).toEqual([]);
        expect(next.calls).toEqual([]);
        expect(yield* recoveriesOf(world, intentId)).toMatchObject([{ code: 'NO_RECOVERY_RULE', outcome: 'HALTED' }]);
      }),
    );

    suite.effect(
      'a proven non-acceptance does not override a Current gate: Privacy NOT_ALLOWED after the proof sends nothing',
      () =>
        Effect.gen(function* stoppedByGate() {
          const { attemptId, intentId, target, world } = yield* submitted(answers.timeout);
          const adapter = yield* boundary(world);
          const next = handoffDouble(answers.accepted);
          yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(3) }));
          world.privacy.answers.set('customer-1', privacyNotAllowed());
          yield* deliver(world, { attemptId, intentId }, next);
          expect(next.calls).toEqual([]);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['INDETERMINATE']);
          expect(yield* recoveriesOf(world, intentId)).toMatchObject([
            { outcome: 'STOPPED', proven: true, reasons: [{ category: 'PRIVACY_NOT_ALLOWED' }] },
          ]);
        }),
    );

    suite.effect(
      '[#1634] a continuation that finds a broken provider configuration fails its delivery, so Core keeps it',
      () =>
        Effect.gen(function* brokenOnContinuation() {
          const { attemptId, intentId, target, world } = yield* submitted(answers.timeout);
          const adapter = yield* boundary(world);
          yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(3) }));
          const broken = handoffDouble(() => Effect.succeed({ kind: 'UNAVAILABLE', reason: 'configuration' } as const));
          expect(yield* Effect.flip(deliver(world, { attemptId, intentId }, broken))).toEqual(
            new HandoffConfigurationUnavailable({ intentId }),
          );
          // the attempt is recorded before the delivery fails, so a redelivery after the repair continues it
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual([
            'INDETERMINATE',
            'UNAVAILABLE',
          ]);
          const repaired = handoffDouble(answers.accepted);
          yield* deliver(world, { attemptId, intentId }, repaired);
          expect(repaired.calls).toHaveLength(1);
          expect((yield* retryLinksOf(world, intentId)).map(({ basisKind }) => basisKind)).toEqual([
            'RECONCILED_NON_ACCEPTANCE',
            'PRIOR_NOT_ATTEMPTED',
          ]);
        }),
    );

    suite.effect('a proven acceptance sends nothing, however often the message is delivered', () =>
      Effect.gen(function* acceptedStaysAccepted() {
        const { attemptId, intentId, target, world } = yield* submitted(answers.timeout);
        const adapter = yield* boundary(world);
        const next = handoffDouble(answers.accepted);
        yield* adapter.issue(
          step22Double.acceptanceProven(target, { key: 'recon-2', observedAt: at(4) }, 'RECONCILIATION'),
        );
        for (let delivery = 0; delivery < 3; delivery += 1) {
          yield* deliver(world, { attemptId, intentId }, next);
        }
        expect(next.calls).toEqual([]);
        expect(yield* attemptsOf(world, intentId)).toHaveLength(1);
      }),
    );
  },
);

/** Longer than the 30 second call window of an attempt, measured from when it was prepared. */
const untilPastWindowOf = (preparedAt: Date | undefined, now: DateTime.Utc) =>
  Math.max(0, (preparedAt?.getTime() ?? 0) + PREPARE_MESSAGE_HANDOFF_LEASE_MS + 1000 - DateTime.toEpochMillis(now));

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'duplicate, reordered and conflicting observations through the public Action (#1654)',
  (suite) => {
    suite.effect(
      '[AC5] a reconciliation recorded AFTER a conflict that decides the disputed fact is settled by the owner worker from stored facts; every fact stays',
      () =>
        Effect.gen(function* settledThroughThePublicPath() {
          const { attemptId, handoff, intentId, requestId, target, world } = yield* submitted(answers.timeout);
          const adapter = yield* boundary(world);
          const next = handoffDouble(answers.accepted);
          const payload = { attemptId, intentId };
          const first = step22Double.acceptanceProven(target, { key: 'recon-1', observedAt: at(10) });
          expect(yield* adapter.issue(first)).toEqual({ outcome: 'RECORDED' });
          expect(
            yield* adapter.issue(step22Double.acceptanceProven(target, { key: 'recon-1', observedAt: at(11) })),
          ).toEqual({ outcome: 'CONFLICT' });
          // the only reconciliation was recorded BEFORE the conflict: it settles nothing and the guard stays
          yield* deliver(world, payload, next);
          expect(yield* resolutionsOf(world, intentId)).toEqual([]);
          expect((yield* intentHistoryOf(world, requestId)).history.summary.needsReconciliation).toBe(true);
          // an event of the provider is no reconciliation and settles nothing either
          yield* adapter.issue(step22Double.delivered(target, { key: 'event-1', observedAt: at(12) }));
          yield* deliver(world, payload, next);
          expect(yield* resolutionsOf(world, intentId)).toEqual([]);
          // the qualified reconciliation that follows settles the exact conflict, by one appended resolution
          expect(
            yield* adapter.issue(step22Double.acceptanceProven(target, { key: 'recon-2', observedAt: at(13) })),
          ).toEqual({ outcome: 'RECORDED' });
          yield* deliver(world, payload, next);
          yield* deliver(world, payload, next);
          const [conflict] = yield* conflictsOf(world, intentId);
          const resolutions = yield* resolutionsOf(world, intentId);
          expect(resolutions).toMatchObject([
            { conflictId: conflict?.conflictId, reasonCode: 'RECONCILED_BY_PROVIDER_EVIDENCE' },
          ]);
          expect(yield* conflictsOf(world, intentId)).toHaveLength(1);
          expect(yield* observationsOf(world, intentId)).toHaveLength(3);
          // settling the conflict is no send authority
          expect(next.calls).toEqual([]);
          expect(handoff.calls).toHaveLength(1);
          const { summary } = (yield* intentHistoryOf(world, requestId)).history;
          expect(summary).toMatchObject({ needsReconciliation: false, status: 'DELIVERED' });
        }),
    );

    suite.effect(
      '[AC5] a later reconciliation that does not decide the disputed fact leaves the conflict unresolved and blocking',
      () =>
        Effect.gen(function* notDecided() {
          for (const disputedFact of ['delivery', 'non-acceptance'] as const) {
            const { attemptId, intentId, requestId, target, world } = yield* submitted(answers.timeout);
            const adapter = yield* boundary(world);
            const next = handoffDouble(answers.accepted);
            const disputed = (minutes: number) =>
              disputedFact === 'delivery'
                ? step22Double.delivered(target, { key: 'event-1', observedAt: at(minutes) })
                : step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(minutes) });
            expect(yield* adapter.issue(disputed(10))).toEqual({ outcome: 'RECORDED' });
            expect(yield* adapter.issue(disputed(11))).toEqual({ outcome: 'CONFLICT' });
            // an acceptance proves neither a delivery nor that nothing was accepted
            expect(
              yield* adapter.issue(step22Double.acceptanceProven(target, { key: 'recon-2', observedAt: at(12) })),
            ).toEqual({ outcome: 'RECORDED' });
            yield* deliver(world, { attemptId, intentId }, next);
            expect(yield* resolutionsOf(world, intentId)).toEqual([]);
            expect(next.calls).toEqual([]);
            expect((yield* intentHistoryOf(world, requestId)).history.summary.needsReconciliation).toBe(true);
          }
        }),
    );

    suite.effect(
      '[AC5] once settled, a proven non-acceptance lets the SAME intent continue under its approved rule, exactly once',
      () =>
        Effect.gen(function* settledAndContinued() {
          const { attemptId, intentId, target, world } = yield* submitted(answers.timeout);
          const adapter = yield* boundary(world);
          const next = handoffDouble(answers.accepted);
          yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(10) }));
          yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt: at(11) }));
          yield* adapter.issue(step22Double.nonAcceptanceProven(target, { key: 'recon-2', observedAt: at(12) }));
          yield* deliver(world, { attemptId, intentId }, next);
          yield* deliver(world, { attemptId, intentId }, next);
          expect(yield* resolutionsOf(world, intentId)).toHaveLength(1);
          expect(next.calls).toHaveLength(1);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['INDETERMINATE', 'ACCEPTED']);
        }),
    );

    suite.effect(
      'a non-acceptance recorded inside the call window defers its delivery; after the window the attempt is closed and continues',
      () =>
        Effect.gen(function* insideTheWindow() {
          const world = yield* setup({ types: [recoverableType()] });
          const handoff = handoffDouble(answers.accepted);
          const { intentId } = yield* decideOne(world);
          yield* crashAfterProviderCall(world, handoff, intentId);
          const [prepared] = yield* attemptsOf(world, intentId);
          const attemptId = prepared?.attemptId ?? '';
          const adapter = yield* boundary(world);
          const next = handoffDouble(answers.accepted);
          yield* adapter.issue(
            step22Double.nonAcceptanceProven(targetOf(world, intentId, attemptId), {
              key: 'recon-early',
              observedAt: at(1),
            }),
          );
          expect(yield* Effect.flip(deliver(world, { attemptId, intentId }, next))).toEqual(
            new OutboxWorkerDeferred({
              wakeAtMs: (prepared?.preparedAt.getTime() ?? 0) + PREPARE_MESSAGE_HANDOFF_LEASE_MS,
            }),
          );
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['PREPARED']);
          expect(next.calls).toEqual([]);
          yield* Effect.sleep(untilPastWindowOf(prepared?.preparedAt, yield* DateTime.now));
          yield* deliver(world, { attemptId, intentId }, next);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['INDETERMINATE', 'ACCEPTED']);
          expect(next.calls).toHaveLength(1);
        }),
      { timeout: 90_000 },
    );

    suite.effect(
      'records evidence that arrives before the answer of the call: both stay and there is one submission',
      () =>
        Effect.gen(function* beforeTheReceipt() {
          const world = yield* setup({ types: [recoverableType()] });
          const adapter = yield* boundary(world);
          const providerRef = 'ref-early';
          const handoff = handoffDouble((message) =>
            adapter
              .issue(
                step22Double.delivered(targetOf(world, message.intentId, message.attemptId), {
                  key: 'event-before-receipt',
                  observedAt: at(1),
                  providerRef,
                }),
              )
              .pipe(
                Effect.orDie,
                Effect.as({ kind: 'ACCEPTED' as const, providerKey: 'fixture-provider', providerRef }),
              ),
          );
          const { intentId, requestId } = yield* decideOne(world);
          yield* stepWith(world, handoff, intentId);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual(['ACCEPTED']);
          expect((yield* observationsOf(world, intentId)).map(({ kind }) => kind)).toEqual(['DELIVERY_PROVEN']);
          expect((yield* intentHistoryOf(world, requestId)).history.summary).toMatchObject({
            contradictory: false,
            deliveryProven: true,
            providerAccepted: true,
            status: 'DELIVERED',
          });
          expect(handoff.calls).toHaveLength(1);
        }),
    );

    suite.effect('keeps a bounce when an older acceptance arrives after it, and flags the order', () =>
      Effect.gen(function* reordered() {
        const { handoff, intentId, requestId, target, world } = yield* submitted(answers.timeout);
        const adapter = yield* boundary(world);
        const earlier = yield* minutesFromNow(1);
        const later = yield* minutesFromNow(2);
        yield* adapter.issue(step22Double.bounced(target, { key: 'event-bounce', observedAt: later }));
        expect(
          yield* adapter.issue(
            step22Double.acceptanceProven(target, { key: 'event-sent', observedAt: earlier }, 'PROVIDER_EVENT'),
          ),
        ).toEqual({ outcome: 'RECORDED' });
        const { history } = yield* intentHistoryOf(world, requestId);
        expect(history.summary).toMatchObject({ providerAccepted: true, status: 'FAILED' });
        expect(
          history.entries
            .filter(({ kind }) => kind === 'PROVIDER_OBSERVED')
            .map(({ observationKind, outOfOrder }) => `${String(observationKind)}:${String(outOfOrder)}`),
        ).toEqual(['ACCEPTANCE_PROVEN:true', 'DELIVERY_FAILED:false']);
        expect(kindOf(yield* stepWith(world, handoff, intentId))).toMatch(/^SKIPPED:/u);
        expect(handoff.calls).toHaveLength(1);
      }),
    );

    suite.effect('never merges the same event identity of another provider account into the attempt', () =>
      Effect.gen(function* otherAccount() {
        const { intentId, target, world } = yield* submitted(answers.timeout);
        const adapter = yield* boundary(world);
        expect(
          yield* adapter.issue(
            step22Double.acceptanceProven(target, {
              key: 'event-1',
              observedAt: at(1),
              providerKey: 'fixture-provider:other-account',
            }),
          ),
        ).toEqual({ outcome: 'PROVIDER_MISMATCH' });
        expect(yield* observationsOf(world, intentId)).toEqual([]);
        expect(adapter.queued()).toEqual([]);
      }),
    );
  },
);

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'late provider evidence races the continuation of a proven non-acceptance (#1658)',
  (suite) => {
    const proven = Effect.fn('ObservationIngestTest.proven')(function* provenAbsent(kind: 'acceptance' | 'delivery') {
      const first = yield* submitted(answers.timeout);
      const adapter = yield* boundary(first.world);
      expect(
        yield* adapter.issue(step22Double.nonAcceptanceProven(first.target, { key: 'recon-1', observedAt: at(3) })),
      ).toEqual({ outcome: 'RECORDED' });
      const details = { key: 'event-late', observedAt: at(4) };
      const late = adapter
        .issue(
          kind === 'delivery'
            ? step22Double.delivered(first.target, details)
            : step22Double.acceptanceProven(first.target, details, 'PROVIDER_EVENT'),
        )
        .pipe(Effect.tap((result) => Effect.sync(() => expect(result).toEqual({ outcome: 'RECORDED' }))));
      const check = Effect.gen(function* checkOriginal() {
        const observed = yield* observationsOf(first.world, first.intentId);
        expect(observed.map(({ attemptId }) => attemptId)).toEqual([first.attemptId, first.attemptId]);
        expect(observed.map(({ kind: recorded }) => recorded).toSorted()).toEqual([
          kind === 'delivery' ? 'DELIVERY_PROVEN' : 'ACCEPTANCE_PROVEN',
          'NON_ACCEPTANCE_PROVEN',
        ]);
        expect((yield* intentHistoryOf(first.world, first.requestId)).history.summary).toMatchObject({
          contradictory: true,
          status: 'INDETERMINATE',
        });
      });
      return { ...first, check, late };
    });

    suite.effect.each(['acceptance', 'delivery'] as const)(
      'late %s while the owners are asked again prevents another attempt',
      (kind) =>
        Effect.gen(function* duringTheGates() {
          const { attemptId, check, intentId, late, world } = yield* proven(kind);
          const next = handoffDouble(answers.accepted);
          const release = world.release.state.answer;
          world.release.state.answer = (request) => late.pipe(Effect.orDie, Effect.andThen(release(request)));
          yield* deliver(world, { attemptId, intentId }, next);
          expect(next.calls).toEqual([]);
          expect(yield* attemptsOf(world, intentId)).toHaveLength(1);
          yield* check;
        }),
    );

    const interleaveLateEvidence = (
      real: ReturnType<typeof scopedIn>,
      late: Effect.Success<ReturnType<typeof proven>>['late'],
    ) => {
      let programs = 0;
      // programs of the step: 1 reads and gates, 2 begins the attempt, 3 takes the call permit
      const interleaved: typeof real = (program) =>
        Effect.suspend(() => {
          programs += 1;
          return programs === 3 ? late.pipe(Effect.orDie, Effect.andThen(real(program))) : real(program);
        });
      return interleaved;
    };
    suite.effect.each(['acceptance', 'delivery'] as const)(
      'late %s after the new attempt began prevents its call permit and submission',
      (kind) =>
        Effect.gen(function* beforeThePermit() {
          const { check, intentId, late, world } = yield* proven(kind);
          const next = handoffDouble(answers.accepted);
          const real = scopedIn(world);
          const interleaved = interleaveLateEvidence(real, late);
          yield* stepWith(world, next, intentId, world.types, undefined, interleaved);
          yield* check;
          expect(next.calls).toEqual([]);
          expect((yield* attemptsOf(world, intentId)).map(({ state }) => state)).toEqual([
            'INDETERMINATE',
            'NOT_ATTEMPTED',
          ]);
        }),
    );
  },
);
