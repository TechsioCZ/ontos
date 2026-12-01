import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { RelayMessageHandoffPayloadSchema } from '../../shared/message-handoff-relay.ts';
import type { RelayMessageHandoffPayload } from '../../shared/message-handoff-relay.ts';
import { relayMessageHandoffAction } from '../../src/actions/relay-message-handoff.action.ts';
import { MessageHandoffRelay } from '../../src/services/relay-message-handoff.service.ts';
import { communicationsRegistration } from '../../vertical.registration.ts';
import { relayAnswerOf } from '../support/handoff-relay.ts';
import { decideOne, ingest, minutesFromNow, targetOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativeServices, nextId } from '../support/persistence.fixture.ts';
import { answers, attemptsOf, recoverableType, reconcileOnly, stepWith } from '../support/recovery-world.ts';
import { step22Double } from '../support/step22-observation-double.ts';

/**
 * [#1618] The handoff relay THROUGH the public boundary of the Action runtime, as its integration principal calls it, over
 * native PostgreSQL and the real scoped read routine. It asks no owner and calls no transport; the handoff double only
 * shows what the pre-handoff step does to an intent before a late ask. Nothing here is delivery evidence.
 */
const HANDOFF_REQUESTED = 'communications.core.message-handoff-requested.v1';
const encode = Schema.encodeSync(RelayMessageHandoffPayloadSchema);

/** The relay's integration principal; its workload binding is the gate's concern (`message-handoff-relay-access`). */
const relayOf = (tenantId: string, principalId: string) => ({
  authBindingId: '99999999-9999-4999-8999-999999999999',
  authContextRef: 'api-key:fixture-handoff-relay',
  authMethod: 'api_key' as const,
  principalId,
  tenantId,
});

const boundary = Effect.fn('HandoffRelayTest.boundary')(function* relayBoundary(world: World) {
  const principalId = yield* nextId;
  const relay = MessageHandoffRelay.of({ read: (payload) => relayAnswerOf(world, payload) });
  const harness = yield* makeActionTestHarness({
    access: 'allowed',
    ownerRegistration: communicationsRegistration,
    services: [bindActionTestServices(relayMessageHandoffAction, { relay })],
  });
  let sequence = 0;
  const ask = (payload: RelayMessageHandoffPayload) => {
    sequence += 1;
    const key = `relay-call-${String(sequence)}`;
    return harness.runtime
      .runAction({
        payload: encode(payload),
        principal: relayOf(world.tenantId, principalId),
        registration: relayMessageHandoffAction,
        transport: { correlationId: key, idempotencyKey: key },
      })
      .pipe(
        Effect.match({
          onFailure: ({ code }) => code,
          onSuccess: ({ outcome }) => outcome,
        }),
        Effect.provide(world.portsFor(world.types)),
      );
  };
  const queued = () =>
    harness
      .snapshot()
      .committed.flatMap(({ evidence }) => evidence.outboxMessages.map(({ message }) => message))
      .filter(({ topic }) => topic === HANDOFF_REQUESTED)
      .map(({ payloadJson }) => payloadJson);
  return { ask, queued };
});

const setup = makeRuntimeDatabase().pipe(
  // both recipients get a Privacy answer: a question that fails stores nothing, so there would be no second intent
  Effect.flatMap((database) => intakeWorld(database, { recipients: ['customer-1', 'customer-2'] })),
);

describe('the handoff relay asks only for an evaluation that is due (#1618, #1632)', () => {
  it.live('queues the evaluation of a never-evaluated intent with identities only', () =>
    Effect.gen(function* firstEvaluation() {
      const world = yield* setup;
      const { intentId, requestId } = yield* decideOne(world);
      const relay = yield* boundary(world);

      expect(yield* relay.ask({ intentId, requestId })).toBe('REQUESTED');
      expect(relay.queued()).toStrictEqual([{ intentId, requestId }]);
    }).pipe(Effect.provide(nativeServices)),
  );

  it.live('relays an attempted intent only once its history proves non-acceptance and its type may retry', () =>
    Effect.gen(function* continuation() {
      const recoverable = yield* setup;
      const world = yield* intakeWorld(recoverable.database, { types: [recoverableType()] });
      const noRule = yield* intakeWorld(recoverable.database);
      for (const [owner, expected] of [
        [world, 'REQUESTED'],
        [noRule, 'handoff_not_first'],
      ] as const) {
        const { intentId, requestId } = yield* decideOne(owner);
        const handoff = handoffDouble(answers.timeout);
        yield* stepWith(owner, handoff, intentId);
        const relay = yield* boundary(owner);
        // an unknown effect is never continued
        expect(yield* relay.ask({ intentId, requestId })).toBe('handoff_not_first');

        const [attempt] = yield* attemptsOf(owner, intentId);
        const target = targetOf(owner, intentId, attempt?.attemptId ?? '');
        const observedAt = yield* minutesFromNow(1);
        yield* ingest(owner, step22Double.nonAcceptanceProven(target, { key: 'recon-1', observedAt }));
        yield* reconcileOnly(owner, intentId, []);

        expect(yield* relay.ask({ intentId, requestId })).toBe(expected);
        expect(relay.queued()).toStrictEqual(expected === 'REQUESTED' ? [{ intentId, requestId }] : []);
        // asking is no send: the one call is the first attempt's
        expect(handoff.calls).toHaveLength(1);
      }
    }).pipe(Effect.provide(nativeServices)),
  );

  it.live('refuses an intent a proven stop ended', () =>
    Effect.gen(function* stopped() {
      const base = yield* setup;
      const world = yield* intakeWorld(base.database, { types: [recoverableType()] });
      const { intentId, requestId } = yield* decideOne(world);
      const handoff = handoffDouble(answers.rateLimited);
      yield* stepWith(world, handoff, intentId);
      world.source.state.latestRevision = 2;
      yield* stepWith(world, handoff, intentId);
      const relay = yield* boundary(world);

      expect(yield* relay.ask({ intentId, requestId })).toBe('handoff_not_first');
      expect(relay.queued()).toStrictEqual([]);
    }).pipe(Effect.provide(nativeServices)),
  );

  it.live('refuses an accepted intent, and one this Tenant has not, and queues nothing', () =>
    Effect.gen(function* notFirst() {
      const world = yield* setup;
      const { intentId, requestId } = yield* decideOne(world);
      const handoff = handoffDouble(answers.accepted);
      yield* stepWith(world, handoff, intentId);
      const relay = yield* boundary(world);

      expect(yield* relay.ask({ intentId, requestId })).toBe('handoff_not_first');
      // another request's identity, and another Tenant's relay, name nothing this Tenant may continue
      const other = yield* decideOne(world, 'customer-1', 'fixture-occurrence-2');
      expect(yield* relay.ask({ intentId: other.intentId, requestId })).toBe('handoff_intent_unknown');
      const foreign = yield* boundary(yield* setup);
      expect(yield* foreign.ask(other)).toBe('handoff_intent_unknown');
      expect([relay.queued(), foreign.queued()]).toStrictEqual([[], []]);
      // the relay called no transport: the one call is the step's own
      expect(handoff.calls).toHaveLength(1);
    }).pipe(Effect.provide(nativeServices)),
  );
});
