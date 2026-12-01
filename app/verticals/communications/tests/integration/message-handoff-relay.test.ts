import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { RelayMessageHandoffPayloadSchema } from '../../shared/message-handoff-relay.ts';
import type { RelayMessageHandoffPayload } from '../../shared/message-handoff-relay.ts';
import { relayMessageHandoffAction } from '../../src/actions/relay-message-handoff.action.ts';
import { MessageHandoffRelay, relayMessageHandoffService } from '../../src/services/relay-message-handoff.service.ts';
import { communicationsRegistration } from '../../vertical.registration.ts';
import { decideOne } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { intakeWorld } from '../support/intake-world.ts';
import { makeRuntimeDatabase, nativeServices, nextId } from '../support/persistence.fixture.ts';
import { answers, stepWith } from '../support/recovery-world.ts';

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
  const relay = MessageHandoffRelay.of({
    read: (payload) =>
      world.database
        .inTenant(world.tenantId, (transaction) =>
          relayMessageHandoffService(transaction).pipe(Effect.flatMap((services) => services.relay.read(payload))),
        )
        .pipe(Effect.orDie),
  });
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
        Effect.provide(NodeCrypto.layer),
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

describe('the handoff relay asks for the first evaluation of a prepared Message Intent only (#1618)', () => {
  it.live('queues the evaluation of a never-evaluated intent with identities only', () =>
    Effect.gen(function* firstEvaluation() {
      const world = yield* setup;
      const { intentId, requestId } = yield* decideOne(world);
      const relay = yield* boundary(world);

      expect(yield* relay.ask({ intentId, requestId })).toBe('REQUESTED');
      expect(relay.queued()).toStrictEqual([{ intentId, requestId }]);
    }).pipe(Effect.provide(nativeServices)),
  );

  it.live('refuses an intent that was already evaluated, and one this Tenant has not, and queues nothing', () =>
    Effect.gen(function* notFirst() {
      const world = yield* setup;
      const { intentId, requestId } = yield* decideOne(world);
      const handoff = handoffDouble(answers.accepted);
      yield* stepWith(world, handoff, intentId);
      const relay = yield* boundary(world);

      expect(yield* relay.ask({ intentId, requestId })).toBe('handoff_not_first');
      // another request's identity, and another Tenant's relay, name nothing this Tenant may continue
      const other = yield* decideOne(world, 'customer-2', 'fixture-occurrence-2');
      expect(yield* relay.ask({ intentId: other.intentId, requestId })).toBe('handoff_intent_unknown');
      const foreign = yield* boundary(yield* setup);
      expect(yield* foreign.ask(other)).toBe('handoff_intent_unknown');
      expect([relay.queued(), foreign.queued()]).toStrictEqual([[], []]);
      // the relay called no transport: the one call is the step's own
      expect(handoff.calls).toHaveLength(1);
    }).pipe(Effect.provide(nativeServices)),
  );
});
