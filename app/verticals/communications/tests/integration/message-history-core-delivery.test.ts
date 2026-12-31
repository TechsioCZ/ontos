import { openNativeClient, nativePlatform } from '../support/persistence.fixture.ts';

import { eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Layer } from 'effect';

import { domainEvents, outboxDeliveries, outboxMessages } from '../../../../packages/core-runtime/src/db/schema.ts';
import { expect, it } from 'effect-rstest';

import { accessReads, visibilityDouble } from '../support/access-reads.ts';
import { makeCoreDeliveryWorld, MAX_DELIVERIES } from '../support/core-delivery-world.spec.ts';
import { intentIdAt } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { compositionSnapshot } from '../support/production-composition.fixture.ts';
import { decided, intakeWorld, requestFor } from '../support/intake-world.ts';
import { recoverableType } from '../support/recovery-world.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [#1660, #1672] A message whose pre-handoff delivery died in Core's REAL Outbox is a fact of its history and an entry of the
 * bounded backlog: the real worker runs under Core's own outbox runtime until its retries are spent (its store is unreachable,
 * so no evaluation is ever recorded), and the public history Reads, through Core's REAL Read lifecycle, ask Core's published
 * delivery-state Read for it. Core's Read is no capability: a person who may read the history sees Core's facts with no other
 * grant, and one who may not reads nothing. LABELLED: the access gate is a script, the owners and the Messaging Adapter are
 * doubles.
 */

const HISTORY = {
  'communications.core.message-history-recipient-mask.list': 'allowed',
  'communications.core.message-history-recipient-mask.read': 'allowed',
  'communications.core.message-history.list': 'allowed',
  'communications.core.message-history.read': 'allowed',
} as const;
/** The bounded backlog: every message that is not accepted or delivered without dispute. */
const UNFINISHED = ['FAILURE', 'IN_PROGRESS', 'NEEDS_RECONCILIATION', 'NEEDS_REEVALUATION', 'UNKNOWN'] as const;
const PREPARE_WORKER = 'communications.core.prepare-message-handoff';

const deadDelivery = Effect.fn('HistoryCoreDelivery.dead')(function* deadDelivery() {
  const core = yield* makeCoreDeliveryWorld(yield* DateTime.now);
  const tenantId = yield* core.newTenant();
  const world = yield* intakeWorld(core.database, { tenantId, types: [recoverableType(MAX_DELIVERIES)] });
  const submitted = yield* world.runner.submit(tenantId, requestFor(tenantId));
  const outboxMessageId = yield* core.publish(tenantId, submitted);
  const { decision } = decided(submitted);
  const intentId = yield* intentIdAt(decision.kind === 'MESSAGE_INTENTS' ? decision.intents : []);
  const handoff = handoffDouble();
  const ports = Layer.merge(world.portsFor(world.types), handoff.layer);
  for (let delivery = 1; delivery <= MAX_DELIVERIES; delivery += 1) {
    yield* core.cycle(ports, 'STORE_UNREACHABLE');
  }
  expect(yield* core.delivery(outboxMessageId)).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
  expect(handoff.calls).toEqual([]);
  const client = yield* openNativeClient(core.connections.runtime);
  return { client, composition: yield* compositionSnapshot(), core, intentId, outboxMessageId, tenantId };
});

/** How many dead deliveries of other messages the Tenant holds: more than ten of Core's full answer pages. */
const OTHER_DEAD_DELIVERIES = 1001;

/** Dead deliveries of other messages of the same Tenant, stored as Core stores them: the backlog a busy Tenant carries. */
const otherDeadDeliveries = Effect.fn('HistoryCoreDelivery.otherDead')(function* otherDeadDeliveries(
  core: Effect.Success<ReturnType<typeof deadDelivery>>['core'],
  tenantId: string,
) {
  const events = yield* core.admin.executor
    .insert(domainEvents)
    .values(
      Array.from({ length: OTHER_DEAD_DELIVERIES }, () => ({
        eventType: 'communications.core.message-intent-prepared.v1',
        payloadJson: {},
        producerModuleKey: 'communications.core',
        subjectModuleKey: 'communications.core',
        subjectResourceId: sql`gen_random_uuid()::text`,
        subjectResourceType: 'communications.core.message-intent',
        tenantId,
      })),
    )
    .returning({ id: domainEvents.domainEventId });
  const messages = yield* core.admin.executor
    .insert(outboxMessages)
    .values(
      events.map(({ id }) => ({
        domainEventId: id,
        payloadJson: {},
        producerModuleKey: 'communications.core',
        tenantId,
        topic: 'communications.core.message-intent-prepared.v1',
      })),
    )
    .returning({ id: outboxMessages.outboxMessageId });
  yield* core.admin.executor.insert(outboxDeliveries).values(
    messages.map(({ id }) => ({
      attemptsCount: MAX_DELIVERIES,
      consumerModuleKey: 'communications.core',
      outboxMessageId: id,
      status: 'dead',
      workerKey: PREPARE_WORKER,
    })),
  );
});

const failureOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) => failure._tag),
  );

it.layer(Layer.merge(nativePlatform, standInDatabaseClock), { excludeTestServices: true })(
  'A delivery that died in Core in the message history (#1660, #1672)',
  (suite) => {
    suite.effect(
      'a history reader with no other grant sees it as the reason, owner and step, and the backlog lists it as needing reevaluation',
      () =>
        Effect.gen(function* shown() {
          const { client, composition, intentId, outboxMessageId, tenantId } = yield* deadDelivery();
          const reads = yield* accessReads(client, { access: HISTORY, composition, tenantId });
          const visibility = visibilityDouble(() => 'VISIBLE');
          const backlog = yield* reads
            .list({ attention: ['NEEDS_REEVALUATION'] })
            .pipe(Effect.provideContext(visibility.context));
          expect(backlog.items.map((item) => item.intentId)).toEqual([intentId]);
          const [item] = backlog.items;
          expect(item?.headline).toMatchObject({
            attention: 'NEEDS_REEVALUATION',
            permittedNextStep: 'REDRIVE_CORE_DELIVERY',
            reasonCodes: ['CORE_DELIVERY_DEAD'],
            responsibleCapability: 'CORE_DELIVERY',
          });
          expect(item?.coreDeliveries).toEqual([
            expect.objectContaining({
              attemptsCount: MAX_DELIVERIES,
              outboxMessageId,
              stage: 'HANDOFF_PREPARATION',
              state: 'DEAD',
              workerKey: PREPARE_WORKER,
            }),
          ]);
          // it is no longer "in progress": that backlog does not list it, and every unfinished value together does
          const inProgress = yield* reads
            .list({ attention: ['IN_PROGRESS'] })
            .pipe(Effect.provideContext(visibility.context));
          expect(inProgress.items).toEqual([]);
          const unfinished = yield* reads
            .list({ attention: UNFINISHED })
            .pipe(Effect.provideContext(visibility.context));
          expect(unfinished.items).toEqual([item]);
          const all = yield* reads.list().pipe(Effect.provideContext(visibility.context));
          expect(all.items).toEqual([item]);
          const detail = yield* reads.detail({ intentId }).pipe(Effect.provideContext(visibility.context));
          expect(detail.message).toEqual(item);
          expect(detail.timeline.at(-1)).toMatchObject({
            coreDelivery: { attemptsCount: MAX_DELIVERIES, stage: 'HANDOFF_PREPARATION', state: 'DEAD' },
            kind: 'CORE_DELIVERY_STATE',
            reasonCodes: ['CORE_DELIVERY_DEAD'],
          });
          // facts only: no payload of the Outbox message travels with them
          for (const text of [JSON.stringify(backlog), JSON.stringify(detail)]) {
            expect(text).not.toMatch(/"(?:payload|payloadJson|error|errorMessage|topic)"/u);
          }
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'a redriven delivery whose message entered the Outbox long ago is waiting again: in progress, not stuck',
      () =>
        Effect.gen(function* redriven() {
          const { client, composition, core, intentId, outboxMessageId, tenantId } = yield* deadDelivery();
          // the message entered the Outbox two hours ago; a redrive keeps that time and starts a fresh attempt budget
          yield* core.admin.executor
            .update(outboxMessages)
            .set({ createdAt: sql`now() - interval '2 hours'` })
            .where(eq(outboxMessages.outboxMessageId, outboxMessageId));
          yield* core.redrive(tenantId, outboxMessageId);
          const reads = yield* accessReads(client, { access: HISTORY, composition, tenantId });
          const visibility = visibilityDouble(() => 'VISIBLE');
          const waiting = yield* reads
            .list({ attention: ['IN_PROGRESS'] })
            .pipe(Effect.provideContext(visibility.context));
          expect(waiting.items.map((item) => item.intentId)).toEqual([intentId]);
          expect(waiting.items[0]?.headline).toMatchObject({
            attention: 'IN_PROGRESS',
            permittedNextStep: 'AWAIT_CORE_DELIVERY',
            reasonCodes: ['CORE_DELIVERY_WAITING'],
            responsibleCapability: 'CORE_DELIVERY',
          });
          expect(waiting.items[0]?.coreDeliveries).toEqual([
            expect.objectContaining({ attemptsCount: 0, outboxMessageId, state: 'WAITING' }),
          ]);
          const stuck = yield* reads
            .list({ attention: ['NEEDS_REEVALUATION'] })
            .pipe(Effect.provideContext(visibility.context));
          expect(stuck.items).toEqual([]);
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'a Tenant with more than 1000 dead deliveries still has a backlog: Core is asked only about the scanned messages',
      () =>
        Effect.gen(function* busyTenant() {
          const { client, composition, core, intentId, tenantId } = yield* deadDelivery();
          yield* otherDeadDeliveries(core, tenantId);
          const reads = yield* accessReads(client, { access: HISTORY, composition, tenantId });
          const visibility = visibilityDouble(() => 'VISIBLE');
          for (const attention of [
            ['NEEDS_REEVALUATION'],
            ['IN_PROGRESS', 'NEEDS_REEVALUATION'],
            UNFINISHED,
          ] as const) {
            const backlog = yield* reads.list({ attention }).pipe(Effect.provideContext(visibility.context));
            expect(backlog.items.map((item) => [item.intentId, item.headline.attention])).toEqual([
              [intentId, 'NEEDS_REEVALUATION'],
            ]);
          }
          expect(
            (yield* reads.list({ attention: ['IN_PROGRESS'] }).pipe(Effect.provideContext(visibility.context))).items,
          ).toEqual([]);
          expect(
            (yield* reads.list({ attention: ['FAILURE'] }).pipe(Effect.provideContext(visibility.context))).items,
          ).toEqual([]);
        }),
      { timeout: 180_000 },
    );

    suite.effect(
      'a person without the history permission reads nothing of it, Core facts included',
      () =>
        Effect.gen(function* withoutHistory() {
          const { client, composition, intentId, tenantId } = yield* deadDelivery();
          const reads = yield* accessReads(client, { access: 'denied', composition, tenantId });
          const visibility = visibilityDouble(() => 'VISIBLE');
          expect(yield* failureOf(reads.list().pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadPermissionDenied',
          );
          expect(
            yield* failureOf(
              reads.list({ attention: ['NEEDS_REEVALUATION'] }).pipe(Effect.provideContext(visibility.context)),
            ),
          ).toBe('ReadPermissionDenied');
          expect(yield* failureOf(reads.detail({ intentId }).pipe(Effect.provideContext(visibility.context)))).toBe(
            'ReadPermissionDenied',
          );
        }),
      { timeout: 120_000 },
    );

    suite.effect(
      'when Core cannot answer, the history is the same without Core facts and the backlog is unavailable, never one that hides it',
      () =>
        Effect.gen(function* withoutCore() {
          const { client, intentId, tenantId } = yield* deadDelivery();
          // no installed composition: the kernel cannot route the call, so every call to Core is Unavailable
          const reads = yield* accessReads(client, { access: HISTORY, tenantId });
          const visibility = visibilityDouble(() => 'VISIBLE');
          const page = yield* reads.list().pipe(Effect.provideContext(visibility.context));
          const [item] = page.items;
          expect(item?.intentId).toBe(intentId);
          expect(item).not.toHaveProperty('coreDeliveries');
          expect(item?.headline).toMatchObject({
            attention: 'IN_PROGRESS',
            permittedNextStep: 'INSPECT_CORE_DELIVERY',
            reasonCodes: ['HANDOFF_NOT_EVALUATED'],
            responsibleCapability: 'CORE_DELIVERY',
          });
          expect(
            yield* failureOf(
              reads.list({ attention: ['NEEDS_REEVALUATION'] }).pipe(Effect.provideContext(visibility.context)),
            ),
          ).toBe('ReadHandlerUnavailable');
          const detail = yield* reads.detail({ intentId }).pipe(Effect.provideContext(visibility.context));
          expect(detail.timeline.map(({ kind }) => kind)).not.toContain('CORE_DELIVERY_STATE');
        }),
      { timeout: 120_000 },
    );
  },
);
