import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { ActionHandlerContext, ScopedTransactionExecutor } from '@app/core-runtime';
import {
  bindActionTestServices,
  createActionCollector,
  makeActionTestHarness,
} from '@app/core-runtime/testing/actions';
import { Layer, Context, Effect, Option, Schema } from 'effect';

import { RelayMessageHandoffPayloadSchema } from '../../shared/message-handoff-relay.ts';
import {
  handleRelayMessageHandoff,
  relayMessageHandoffAction,
} from '../../src/actions/relay-message-handoff.action.ts';
import { productionCatalogLayer } from '../../src/domain/intake/message-type-catalog.ts';
import { MessageHandoffRelay, relayMessageHandoffService } from '../../src/services/relay-message-handoff.service.ts';
import { communicationsRegistration } from '../../vertical.registration.ts';
import { nextId } from './persistence.fixture.ts';
import type { RelayMessageHandoffPayload } from '../../shared/message-handoff-relay.ts';
import type { World } from './history-world.ts';

/**
 * TEST-ONLY relay of one prepared intent (#1618): the REAL relay Action handler over its real scoped read, under a
 * fictional integration principal, in one transaction of the runtime role. It answers the one self-outbox message the
 * Action queued, which is what the pre-handoff worker consumes. Who may run the Action, and the Shell's admission of its
 * invocation, are proven elsewhere.
 */
const COMPOSITION_REVISION = 'a'.repeat(64);

export const relayPreparedHandoff = Effect.fn('HandoffRelayTest.relay')(function* relay(
  transaction: ScopedTransactionExecutor,
  tenantId: string,
  prepared: { readonly payloadJson: unknown },
) {
  const payload = yield* Schema.decodeUnknownEffect(RelayMessageHandoffPayloadSchema)(prepared.payloadJson).pipe(
    Effect.orDie,
  );
  const scope = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
    authBindingId: '00000000-0000-4000-8000-0000000000c1',
    authContextRef: 'api-key:fixture-handoff-relay',
    authMethod: 'api_key',
    principalId: '00000000-0000-4000-8000-0000000000c2',
    tenantId,
  }).pipe(Effect.orDie);
  const collector = createActionCollector(
    relayMessageHandoffAction.descriptor.domainEvents,
    'communications.core',
    relayMessageHandoffAction.descriptor.accessEvidencePolicy,
    undefined,
    COMPOSITION_REVISION,
  );
  const services = yield* relayMessageHandoffService(transaction);
  const context: ActionHandlerContext<typeof relayMessageHandoffAction.descriptor.domainEvents, typeof services> = {
    actionInvocationId: '00000000-0000-4000-8000-0000000000c3',
    addDomainEvent: collector.addDomainEvent,
    addOutboxMessage: collector.addOutboxMessage,
    compositionRevision: COMPOSITION_REVISION,
    recordAuditEvidence: collector.recordAuditEvidence,
    recordDataAccess: collector.recordDataAccess,
    scope: { ...scope, correlationId: 'communications-handoff-relay-tests' },
    services,
  };
  // the relay reads the catalog only for an intent that was already evaluated, which this helper never relays
  yield* handleRelayMessageHandoff(payload, context).pipe(
    Effect.provideContext(yield* Layer.build(productionCatalogLayer)),
  );
  const [queued] = collector.snapshot().outboxMessages;
  const { message } = yield* Effect.fromOption(Option.fromNullishOr(queued));
  return { payloadJson: message.payloadJson, topic: message.topic };
});

/** What the REAL relay read says of an intent, over the world's native store and its own approved types. */
export const relayAnswerOf = (world: World, payload: RelayMessageHandoffPayload) =>
  world.database
    .inTenant(
      world.tenantId,
      Effect.fnUntraced(function* readRelay(transaction: ScopedTransactionExecutor) {
        const ports = yield* Layer.build(world.portsFor(world.types));
        const { relay } = yield* relayMessageHandoffService(transaction).pipe(Effect.provideContext(ports));
        return yield* relay.read(payload).pipe(Effect.provideContext(ports));
      }),
    )
    .pipe(Effect.orDie);

/**
 * The relay Action THROUGH the public boundary of the Action runtime, as its integration principal calls it, over the world's
 * native store and its own approved types. `ask` answers the Action's outcome or its refusal code; `queued` is what it queued.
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

export const relayActionOf = Effect.fn('HandoffRelayTest.relayAction')(function* relayAction(world: World) {
  const principalId = yield* nextId;
  const transaction = Context.Reference<Option.Option<ScopedTransactionExecutor>>(
    '@app/communications/tests/HandoffRelayTransaction',
    { defaultValue: () => Option.none() },
  );
  const relay = MessageHandoffRelay.of({
    read: (payload) =>
      Effect.gen(function* readInTransaction() {
        const services = yield* relayMessageHandoffService(Option.getOrThrow(yield* transaction));
        return yield* services.relay.read(payload);
      }),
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
    return world.database
      .inTenant(
        world.tenantId,
        Effect.fnUntraced(function* runAction(scoped: ScopedTransactionExecutor) {
          const ports = yield* Layer.build(world.portsFor(world.types));
          return yield* harness.runtime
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
              Effect.provideContext(ports),
              Effect.provideService(transaction, Option.some(scoped)),
            );
        }),
      )
      .pipe(Effect.orDie);
  };
  const queued = () =>
    harness
      .snapshot()
      .committed.flatMap(({ evidence }) => evidence.outboxMessages.map(({ message }) => message))
      .filter(({ topic }) => topic === HANDOFF_REQUESTED)
      .map(({ payloadJson }) => payloadJson);
  return { ask, queued };
});
