import { NodeCrypto } from '@effect/platform-node';
import { eq, inArray } from 'drizzle-orm';
import { ConfigProvider, DateTime, Deferred, Effect, Fiber, Layer, Option, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS, makeCoreDatabase } from '../../src/db/client.ts';
import { DatabaseConfigLive, loadDatabaseConnectionPair } from '../../src/db/config.ts';
import {
  applicationCompositionAuthority,
  domainEvents,
  outboxAttempts,
  outboxDeliveries,
  outboxMessages,
  tenantModuleStates,
  tenants,
  workerCheckpoints,
} from '../../src/db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../../src/db/types.ts';
import { lockApplicationCompositionPublication } from '../../src/modules/application-composition-authority.ts';
import { defineTenantModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { defineOutboxWorker, extractOutboxWorkerSubscriptions } from '../../src/outbox/definition.ts';
import { defineOutboxWorkerEntry, runOutboxWorkerHost } from '../../src/outbox/process.ts';
import { OutboxRepositoryLive } from '../../src/outbox/repository.ts';
import { OutboxRuntimeLive } from '../../src/outbox/runtime.ts';
import { purgeFixtureRows } from '../support/fixture-cleanup.ts';
import {
  freshOutboxWorkerCompositionSnapshot,
  makeOutboxWorkerComposition,
  outboxWorkerCompositionLayer,
} from '../support/outbox-worker-composition.ts';

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const PRODUCER_MODULE = 'producer.host';
const TOPIC = 'producer.host.message-created';
const MESSAGES_PER_TOPIC = 6;
const MessageKeySchema = Schema.String.pipe(Schema.brand('MessageKey'));
const payloadSchema = Schema.Struct({ messageKey: MessageKeySchema });

interface HandledDelivery {
  readonly claimId: string;
  readonly deliveryId: string;
  readonly workerKey: string;
}

interface Handled {
  readonly all: Deferred.Deferred<null>;
  readonly deliveries: Ref.Ref<readonly HandledDelivery[]>;
  readonly finish: Deferred.Deferred<null>;
}

/** One consumer module's worker, recording which claim handled each delivery it received. */
const recordingWorker = (consumerModuleKey: string, handled: Handled) => {
  const workerKey = `${consumerModuleKey}.host-projector`;
  return defineOutboxWorker(
    {
      consumerModuleKey,
      entrypoint: defineTenantModuleEntrypoint({
        access: 'background',
        authorization: { kind: 'owner_local_background' },
        entrypointKey: workerKey,
        moduleKey: consumerModuleKey,
        role: 'worker',
      }),
      leaseDurationMs: 60_000,
      payloadSchema,
      producerModuleKey: PRODUCER_MODULE,
      retryPolicy: { initialBackoffMs: 1000, maxAttempts: 3, maxBackoffMs: 4000, multiplier: 2 },
      topic: TOPIC,
      workerKey,
    },
    (_payload, context) =>
      Ref.updateAndGet(handled.deliveries, (deliveries) => [
        ...deliveries,
        { claimId: context.claimId, deliveryId: context.deliveryId, workerKey },
      ]).pipe(
        Effect.flatMap((deliveries) =>
          deliveries.length === MESSAGES_PER_TOPIC * 2
            ? Deferred.succeed(handled.all, null).pipe(Effect.andThen(Deferred.await(handled.finish)))
            : Effect.void,
        ),
        Effect.asVoid,
      ),
  );
};

/**
 * Inserts one already-matched message with one pending delivery per owner. The test proves claiming, not
 * matching: a one-shot matcher here would share the global unmatched queue with concurrently running
 * integration files, whose matchers mark any unmatched message matched without this test's deliveries.
 */
const insertMatchedMessage = (
  database: CoreDatabaseExecutor,
  tenantId: string,
  workers: readonly ReturnType<typeof recordingWorker>[],
) =>
  Effect.gen(function* insertMatchedMessageEffect() {
    const messageKey = yield* nextUuid;
    const now = yield* DateTime.nowAsDate;
    const [event] = yield* database
      .insert(domainEvents)
      .values({
        eventType: TOPIC,
        payloadJson: { messageKey },
        producerModuleKey: PRODUCER_MODULE,
        subjectModuleKey: PRODUCER_MODULE,
        subjectResourceId: messageKey,
        subjectResourceType: 'outbox-host-test',
        tenantId,
      })
      .returning({ domainEventId: domainEvents.domainEventId });
    const domainEventId = Option.getOrThrow(Option.fromNullishOr(event?.domainEventId));
    const [message] = yield* database
      .insert(outboxMessages)
      .values({
        domainEventId,
        matchedAt: now,
        payloadJson: { messageKey },
        producerModuleKey: PRODUCER_MODULE,
        tenantId,
        topic: TOPIC,
      })
      .returning({ messageId: outboxMessages.outboxMessageId });
    const outboxMessageId = Option.getOrThrow(Option.fromNullishOr(message?.messageId));
    yield* database.insert(outboxDeliveries).values(
      workers.map(({ descriptor }) => ({
        availableAt: now,
        consumerModuleKey: descriptor.consumerModuleKey,
        outboxMessageId,
        workerKey: descriptor.workerKey,
      })),
    );
  });

const cleanupTenant = (database: CoreDatabaseExecutor, tenantId: string) =>
  Effect.gen(function* cleanupTenantEffect() {
    yield* database.delete(workerCheckpoints).where(eq(workerCheckpoints.tenantId, tenantId));
    const messageIds = (yield* database
      .select({ messageId: outboxMessages.outboxMessageId })
      .from(outboxMessages)
      .where(eq(outboxMessages.tenantId, tenantId))).map(({ messageId }) => messageId);
    const deliveryIds = (yield* database
      .select({ deliveryId: outboxDeliveries.outboxDeliveryId })
      .from(outboxDeliveries)
      .where(inArray(outboxDeliveries.outboxMessageId, messageIds))).map(({ deliveryId }) => deliveryId);
    yield* database.delete(outboxAttempts).where(inArray(outboxAttempts.outboxDeliveryId, deliveryIds));
    yield* database.delete(outboxDeliveries).where(inArray(outboxDeliveries.outboxMessageId, messageIds));
    yield* purgeFixtureRows([
      database.delete(outboxMessages).where(eq(outboxMessages.tenantId, tenantId)),
      database.delete(domainEvents).where(eq(domainEvents.tenantId, tenantId)),
      database.delete(tenantModuleStates).where(eq(tenantModuleStates.tenantId, tenantId)),
      database.delete(tenants).where(eq(tenants.tenantId, tenantId)),
    ]);
  });

/** Each hosted entry builds its own PostgreSQL pool, exactly as the deployed host does. */
const ownerWorkerLayer = OutboxRuntimeLive.pipe(
  Layer.provide(OutboxRepositoryLive),
  Layer.provide(CoreDatabaseLive),
  Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.worker)),
  Layer.provide(DatabaseConfigLive),
  Layer.provide(NodeCrypto.layer),
);

it.layer(NodeCrypto.layer, { excludeTestServices: true })('outbox worker host', (suite) => {
  suite.effect('two hosts each running both owners claim only their own deliveries under their own claim owners', () =>
    Effect.gen(function* noCrossClaiming() {
      const configuration = yield* loadDatabaseConnectionPair();
      const { executor: database } = yield* makeCoreDatabase(configuration.runtime, DATABASE_POOLS.worker);
      const { executor: adminDatabase } = yield* makeCoreDatabase(configuration.admin, DATABASE_POOLS.operator);
      const suffix = (yield* nextUuid).slice(0, 8);
      const tenantId = yield* Effect.acquireRelease(
        Effect.gen(function* insertTenant() {
          const id = yield* nextUuid;
          yield* database.insert(tenants).values({
            defaultLocale: 'en',
            name: 'Outbox Worker Host Integration',
            slug: `outbox-worker-host-${id}`,
            status: 'active',
            tenantId: id,
          });
          return id;
        }),
        (id) => cleanupTenant(database, id).pipe(Effect.orDie),
      );
      const alphaModule = `alpha${suffix}.host`;
      const betaModule = `beta${suffix}.host`;
      yield* database.insert(tenantModuleStates).values([
        { moduleKey: alphaModule, state: 'active', tenantId },
        { moduleKey: betaModule, state: 'active', tenantId },
      ]);
      const handled: Handled = {
        all: yield* Deferred.make<null>(),
        deliveries: yield* Ref.make<readonly HandledDelivery[]>([]),
        finish: yield* Deferred.make<null>(),
      };
      const alphaWorker = recordingWorker(alphaModule, handled);
      const betaWorker = recordingWorker(betaModule, handled);
      const alphaDeployment = { appId: `alpha${suffix}-host`, buildMarker: `alpha${suffix}-host-build` };
      const betaDeployment = { appId: `beta${suffix}-host`, buildMarker: `beta${suffix}-host-build` };
      const composition = makeOutboxWorkerComposition([
        { appId: 'producer-host', moduleId: PRODUCER_MODULE },
        { ...alphaDeployment, moduleId: alphaModule, subscriptions: extractOutboxWorkerSubscriptions([alphaWorker]) },
        { ...betaDeployment, moduleId: betaModule, subscriptions: extractOutboxWorkerSubscriptions([betaWorker]) },
      ]);
      const snapshot = yield* freshOutboxWorkerCompositionSnapshot(composition);
      yield* Effect.acquireRelease(
        adminDatabase.transaction(
          Effect.fn('seedHostCompositionAuthority')(function* seedHostCompositionAuthority(
            transaction: CoreTransaction,
          ) {
            yield* lockApplicationCompositionPublication(transaction);
            const [previous] = yield* transaction
              .select()
              .from(applicationCompositionAuthority)
              .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
            const authority: typeof applicationCompositionAuthority.$inferInsert = {
              authorityKey: 'active',
              phase: 'active',
              revision: composition.revision,
              subscriptionsJson: extractOutboxWorkerSubscriptions([alphaWorker, betaWorker]),
              validUntil: DateTime.toDateUtc(snapshot.validUntil),
            };
            yield* transaction.insert(applicationCompositionAuthority).values(authority).onConflictDoUpdate({
              set: authority,
              target: applicationCompositionAuthority.authorityKey,
            });
            return previous;
          }),
        ),
        (previous) =>
          adminDatabase
            .transaction(
              Effect.fn('restoreHostCompositionAuthority')(function* restoreHostCompositionAuthority(
                transaction: CoreTransaction,
              ) {
                yield* lockApplicationCompositionPublication(transaction);
                yield* transaction
                  .delete(applicationCompositionAuthority)
                  .where(eq(applicationCompositionAuthority.revision, composition.revision));
                if (previous !== undefined) {
                  yield* transaction.insert(applicationCompositionAuthority).values(previous);
                }
              }),
            )
            .pipe(Effect.orDie),
      );
      const layer = Layer.merge(ownerWorkerLayer, outboxWorkerCompositionLayer(composition));
      yield* Effect.forEach(
        Array.from({ length: MESSAGES_PER_TOPIC }),
        () => insertMatchedMessage(database, tenantId, [alphaWorker, betaWorker]),
        { discard: true },
      );
      // Both owners subscribe to the same topic, so every message has one delivery per owner; each hosted
      // entry carries exactly its owner's registrations and deployed descriptor snapshot, as generated.
      const entries = [
        defineOutboxWorkerEntry({
          claimOwnerPrefix: `${alphaModule}-outbox-worker`,
          expectedDeployment: alphaDeployment,
          layer,
          registrations: [alphaWorker],
          subscriptions: extractOutboxWorkerSubscriptions([alphaWorker]),
        }),
        defineOutboxWorkerEntry({
          claimOwnerPrefix: `${betaModule}-outbox-worker`,
          expectedDeployment: betaDeployment,
          layer,
          registrations: [betaWorker],
          subscriptions: extractOutboxWorkerSubscriptions([betaWorker]),
        }),
      ];
      const host = (identity: string) =>
        runOutboxWorkerHost({ entries }).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.orElse(
              ConfigProvider.fromUnknown({
                OUTBOX_WORKER_MAX_DELIVERIES: '2',
                OUTBOX_WORKER_POLL_INTERVAL_MS: '25',
                OUTBOX_WORKER_PROCESS_IDENTITY: identity,
              }),
              ConfigProvider.fromEnv(),
            ),
          ),
          Effect.forkChild,
        );
      const hosts = [yield* host('host-a'), yield* host('host-b')];

      // The final handler signals before returning. A raw fiber interrupt here cancels that handler
      // and correctly refunds its claim. Exercise the host's graceful stop instead.
      yield* Deferred.await(handled.all).pipe(
        Effect.raceFirst(Effect.forEach(hosts, Fiber.join, { concurrency: hosts.length, discard: true })),
      );
      yield* Effect.sync(() => process.emit('SIGTERM', 'SIGTERM'));
      yield* Deferred.succeed(handled.finish, null);
      yield* Effect.forEach(hosts, Fiber.join, { concurrency: hosts.length, discard: true });

      const deliveries = yield* database
        .select({ status: outboxDeliveries.status, workerKey: outboxDeliveries.workerKey })
        .from(outboxDeliveries)
        .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
        .where(eq(outboxMessages.tenantId, tenantId));
      expect(deliveries).toHaveLength(MESSAGES_PER_TOPIC * 2);
      expect(deliveries.filter(({ status }) => status !== 'done')).toEqual([]);
      expect(deliveries.filter(({ workerKey }) => workerKey === alphaWorker.descriptor.workerKey)).toHaveLength(
        MESSAGES_PER_TOPIC,
      );
      const records = yield* Ref.get(handled.deliveries);
      // Leases hand each delivery to exactly one claim, and only to a loop of the delivery's owner.
      expect(new Set(records.map(({ deliveryId }) => deliveryId)).size).toBe(records.length);
      expect(records).toHaveLength(MESSAGES_PER_TOPIC * 2);
      for (const { claimId, workerKey } of records) {
        const owner = workerKey === alphaWorker.descriptor.workerKey ? alphaModule : betaModule;
        const escapedOwner = owner.replaceAll('.', String.raw`\.`);
        expect(claimId).toMatch(new RegExp(`^${escapedOwner}-outbox-worker:host-[ab]:`, 'u'));
      }
      const claimingHosts = new Set(records.map(({ claimId }) => claimId.split(':')[1]));
      expect([...claimingHosts].every((identity) => identity === 'host-a' || identity === 'host-b')).toBe(true);
    }),
  );
});
