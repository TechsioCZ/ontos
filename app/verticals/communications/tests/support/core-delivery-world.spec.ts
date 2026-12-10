import {
  extractOutboxWorkerSubscriptions,
  loadActiveApplicationComposition,
  loadDatabaseConnectionPair,
  DATABASE_POOLS,
} from '@app/core-runtime';
import { CoreDatabase, makeCoreDatabase } from '@app/core-runtime/db/client';
import {
  OutboxWorkerTenantScope,
  OutboxWorkerTenantScopeError,
  OutboxWorkerTenantScopeLive,
} from '@app/core-runtime/outbox/worker';
import type { OutboxWorkerTenantScopeService } from '@app/core-runtime/outbox/worker';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { eq } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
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
import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import type { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import { prepareMessageHandoffWorker } from '../../src/workers/prepare-message-handoff.worker.ts';
import { relayPreparedHandoff } from './handoff-relay.ts';
import type { intakeWorld } from './intake-world.ts';
import { decided } from './intake-world.ts';
import { makeRuntimeDatabase, nativeServices, nextId } from './persistence.fixture.ts';

/**
 * TEST-ONLY wiring of the REAL pre-handoff worker under Core's own outbox runtime (claim, retry, dead letter, redrive) on an
 * isolated clone of the native database, so the Core rows and the diagnostics of a delivery are the production ones. The
 * owners, the protected release and the Messaging Adapter a test supplies are LABELLED doubles.
 */

const MODULE_KEY = 'communications.core';
const registrations = [prepareMessageHandoffWorker];
export const MAX_DELIVERIES = prepareMessageHandoffWorker.descriptor.retryPolicy.maxAttempts;

export const coreDeliveryServices = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Reactivity.layer,
  nativeServices,
);

/**
 * What goes wrong in one Core delivery. A step that calls runs four scoped transactions: read, begin the attempt, take the
 * call permit and, after the provider call, record the answer.
 */
const FaultSchema = Schema.Literals([
  'ANSWER_NOT_STORED',
  'ANSWER_STORED_ACK_LOST',
  'BEGIN_ACK_LOST',
  'NONE',
  'STORE_UNREACHABLE',
]);
type Fault = typeof FaultSchema.Type;
const BEGIN_TRANSACTION = 2;
const PERMIT_TRANSACTION = 3;
const FINISH_TRANSACTION = 4;

/** How one cycle differs from the plain one. */
interface CycleOptions {
  /** Runs right after the call permit of the delivery was committed: a stalled owner of the permit waits here. */
  readonly afterPermit?: Effect.Effect<unknown> | undefined;
  /** Runs right before the call permit of the delivery: a stalled owner waits here. */
  readonly beforePermit?: Effect.Effect<unknown> | undefined;
  /** The cycle runs at the real time, so a claim lease and a deferral are Core's own. */
  readonly realTime?: true;
}

const lostScope = Effect.fail(
  new OutboxWorkerTenantScopeError({
    code: 'outbox_worker_tenant_scope_unavailable',
    reason: 'injected loss of the worker Tenant scope',
    retryable: true,
  }),
);

const faultyScope = (
  real: OutboxWorkerTenantScopeService,
  fault: Fault,
  { afterPermit = Effect.void, beforePermit = Effect.void }: Pick<CycleOptions, 'afterPermit' | 'beforePermit'> = {},
): OutboxWorkerTenantScopeService => {
  let transaction = 0;
  return {
    run: (context, observe) =>
      Effect.suspend(() => {
        transaction += 1;
        if (fault === 'STORE_UNREACHABLE' || (fault === 'ANSWER_NOT_STORED' && transaction === FINISH_TRANSACTION)) {
          return lostScope;
        }
        const run =
          transaction === PERMIT_TRANSACTION
            ? beforePermit.pipe(
                Effect.andThen(real.run(context, observe)),
                Effect.tap(() => afterPermit),
              )
            : real.run(context, observe);
        // the commit happened; only its acknowledgement is lost
        return (fault === 'ANSWER_STORED_ACK_LOST' && transaction === FINISH_TRANSACTION) ||
          (fault === 'BEGIN_ACK_LOST' && transaction === BEGIN_TRANSACTION)
          ? run.pipe(Effect.andThen(lostScope))
          : run;
      }),
  };
};

type World = Effect.Success<ReturnType<typeof intakeWorld>>;
type Submitted = Effect.Success<ReturnType<World['runner']['submit']>>;

export const makeCoreDeliveryWorld = Effect.fn('CoreDeliveryWorld.make')(function* makeWorld(
  /** The time of the first cycle, read by the test that owns the clock. */
  startedAt: DateTime.Utc,
) {
  const composition = makeNativeOutboxWorkerFixture(registrations);
  const snapshot = yield* loadActiveApplicationComposition(composition.authority);
  const { revision } = snapshot.composition;
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    compositionSnapshot: snapshot,
    mode: 'schema-only',
    purpose: 'stabilization-1229-payment-entitlement',
    sourceConnections: yield* loadDatabaseConnectionPair(),
  });
  const core = yield* makeCoreDatabase(isolated.connections.runtime, DATABASE_POOLS.ownerRequest);
  const admin = yield* makeCoreDatabase(isolated.connections.admin, DATABASE_POOLS.operator);
  const crypto = yield* SecureRandom.SecureRandom;
  const outbox = makeOutboxRuntime(makeOutboxRepository(core.executor, crypto));
  const scope = Context.get(
    yield* Layer.build(OutboxWorkerTenantScopeLive.pipe(Layer.provide(Layer.succeed(CoreDatabase, core)))),
    OutboxWorkerTenantScope,
  );
  const database = yield* makeRuntimeDatabase(isolated.connections);
  let hours = 0;

  /** One new Tenant with Communications active. */
  const newTenant = Effect.fn('CoreDeliveryWorld.tenant')(function* newTenant() {
    const tenantId = yield* nextId;
    yield* core.executor
      .insert(tenants)
      .values({ defaultLocale: 'en', name: 'FICTIONAL delivery tenant', slug: tenantId, status: 'active', tenantId });
    yield* core.executor.insert(tenantModuleStates).values({ moduleKey: MODULE_KEY, state: 'active', tenantId });
    return tenantId;
  });

  /**
   * The real self-outbox message of a decision, taken through the real handoff relay, stored as Core stores it and
   * matched to the real worker.
   */
  const publish = Effect.fn('CoreDeliveryWorld.publish')(function* publish(tenantId: string, submitted: Submitted) {
    decided(submitted);
    const [prepared, ...others] = submitted.outbox;
    if (others.length > 0) {
      return yield* Effect.die('the fixture decision publishes one message');
    }
    const decision = yield* Effect.fromOption(Option.fromNullishOr(prepared));
    const message = yield* database.inTenant(tenantId, (transaction) =>
      relayPreparedHandoff(transaction, tenantId, decision),
    );
    // the subject the relay Action gives its event in production: the message intent (#1660, #1672)
    const intentId = yield* Schema.decodeUnknownEffect(Schema.Struct({ intentId: MessageIntentIdSchema }))(
      decision.payloadJson,
    ).pipe(Effect.orDie);
    const [event] = yield* core.executor
      .insert(domainEvents)
      .values({
        eventType: message.topic,
        payloadJson: {},
        producerModuleKey: MODULE_KEY,
        subjectModuleKey: MODULE_KEY,
        subjectResourceId: intentId.intentId,
        subjectResourceType: 'communications.core.message-intent',
        tenantId,
      })
      .returning({ id: domainEvents.domainEventId });
    const [stored] = yield* core.executor
      .insert(outboxMessages)
      .values({
        domainEventId: (yield* Effect.fromOption(Option.fromNullishOr(event))).id,
        payloadJson: message.payloadJson,
        producerModuleKey: MODULE_KEY,
        tenantId,
        topic: message.topic,
      })
      .returning({ id: outboxMessages.outboxMessageId });
    const outboxMessageId = (yield* Effect.fromOption(Option.fromNullishOr(stored))).id;
    yield* outbox.matchMessages({ compositionRevision: revision });
    return outboxMessageId;
  });

  /** One Core cycle, by default an hour later than the last so every backoff and lease has passed. */
  const cycle = <Failure, Requirements>(
    ports: Layer.Layer<Layer.Success<ReturnType<World['portsFor']>> | MessageHandoff, Failure, Requirements>,
    fault: Fault = 'NONE',
    { afterPermit, beforePermit, realTime }: CycleOptions = {},
  ) =>
    Effect.suspend(() => {
      hours += 1;
      const input = {
        claimOwner: 'communications-delivery-test',
        compositionRevision: revision,
        maxDeliveries: 1,
        registrations,
        subscriptions: extractOutboxWorkerSubscriptions(registrations),
      };
      return composition
        .bind(
          registrations,
          outbox.runCycle(
            realTime === true ? input : { ...input, now: DateTime.toDateUtc(DateTime.add(startedAt, { hours })) },
          ),
        )
        .pipe(
          Effect.provide(ports),
          Effect.provideService(OutboxWorkerTenantScope, faultyScope(scope, fault, { afterPermit, beforePermit })),
        );
    });

  const delivery = (outboxMessageId: string) =>
    core.executor
      .select({ attemptsCount: outboxDeliveries.attemptsCount, status: outboxDeliveries.status })
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.outboxMessageId, outboxMessageId));

  /** The operator's own decision for a dead delivery, exactly as `outbox-dead-delivery.mts` records it. */
  const redrive = (tenantId: string, outboxMessageId: string) =>
    admin.executor.transaction((transaction) =>
      resolveDeadOutboxDelivery(transaction, {
        action: 'redrive',
        operatorName: 'operator@example.test',
        outboxMessageId,
        reason: 'FICTIONAL redrive after the store recovered',
        tenantId,
        workerKey: prepareMessageHandoffWorker.descriptor.workerKey,
      }),
    );

  return { admin, connections: isolated.connections, cycle, database, delivery, newTenant, publish, redrive };
});
