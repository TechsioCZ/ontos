import { NodeCrypto } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { DateTime, Effect, Layer, Redacted } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { accessReads, visibilityDouble } from '../support/access-reads.ts';
import { coreDeliveryServices, makeCoreDeliveryWorld, MAX_DELIVERIES } from '../support/core-delivery-world.spec.ts';
import { intentIdAt } from '../support/history-world.ts';
import { handoffDouble } from '../support/intake-fixtures.ts';
import { compositionSnapshot } from '../support/production-composition.fixture.ts';
import { decided, intakeWorld, requestFor } from '../support/intake-world.ts';
import { recoverableType } from '../support/recovery-world.ts';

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
  const ports = Layer.mergeAll(world.portsFor(world.types), handoff.layer, NodeCrypto.layer);
  for (let delivery = 1; delivery <= MAX_DELIVERIES; delivery += 1) {
    yield* core.cycle(ports, 'STORE_UNREACHABLE');
  }
  expect(yield* core.delivery(outboxMessageId)).toEqual([{ attemptsCount: MAX_DELIVERIES, status: 'dead' }]);
  expect(handoff.calls).toEqual([]);
  const client = yield* PgClient.makeClient({ url: Redacted.make(core.connections.runtime.connectionString) });
  return { client, composition: yield* compositionSnapshot(), intentId, outboxMessageId, tenantId };
});

const failureOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((failure) => failure._tag),
  );

describe('A delivery that died in Core in the message history (#1660, #1672)', () => {
  it.live(
    'a history reader with no other grant sees it as the reason, owner and step, and the backlog lists it as needing reevaluation',
    () =>
      Effect.gen(function* shown() {
        const { client, composition, intentId, outboxMessageId, tenantId } = yield* deadDelivery();
        const reads = yield* accessReads(client, { access: HISTORY, composition, tenantId });
        const visibility = visibilityDouble(() => 'VISIBLE');
        const backlog = yield* reads.list({ attention: ['NEEDS_REEVALUATION'] }).pipe(Effect.provide(visibility.layer));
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
        const inProgress = yield* reads.list({ attention: ['IN_PROGRESS'] }).pipe(Effect.provide(visibility.layer));
        expect(inProgress.items).toEqual([]);
        const unfinished = yield* reads.list({ attention: UNFINISHED }).pipe(Effect.provide(visibility.layer));
        expect(unfinished.items).toEqual([item]);
        const all = yield* reads.list().pipe(Effect.provide(visibility.layer));
        expect(all.items).toEqual([item]);
        const detail = yield* reads.detail({ intentId }).pipe(Effect.provide(visibility.layer));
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
      }).pipe(Effect.scoped, Effect.provide(coreDeliveryServices)),
    { timeout: 120_000 },
  );

  it.live(
    'a person without the history permission reads nothing of it, Core facts included',
    () =>
      Effect.gen(function* withoutHistory() {
        const { client, composition, intentId, tenantId } = yield* deadDelivery();
        const reads = yield* accessReads(client, { access: 'denied', composition, tenantId });
        const visibility = visibilityDouble(() => 'VISIBLE');
        expect(yield* failureOf(reads.list().pipe(Effect.provide(visibility.layer)))).toBe('ReadPermissionDenied');
        expect(
          yield* failureOf(reads.list({ attention: ['NEEDS_REEVALUATION'] }).pipe(Effect.provide(visibility.layer))),
        ).toBe('ReadPermissionDenied');
        expect(yield* failureOf(reads.detail({ intentId }).pipe(Effect.provide(visibility.layer)))).toBe(
          'ReadPermissionDenied',
        );
      }).pipe(Effect.scoped, Effect.provide(coreDeliveryServices)),
    { timeout: 120_000 },
  );

  it.live(
    'when Core cannot answer, the history is the same without Core facts and the backlog is unavailable, never one that hides it',
    () =>
      Effect.gen(function* withoutCore() {
        const { client, intentId, tenantId } = yield* deadDelivery();
        // no installed composition: the kernel cannot route the call, so every call to Core is Unavailable
        const reads = yield* accessReads(client, { access: HISTORY, tenantId });
        const visibility = visibilityDouble(() => 'VISIBLE');
        const page = yield* reads.list().pipe(Effect.provide(visibility.layer));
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
          yield* failureOf(reads.list({ attention: ['NEEDS_REEVALUATION'] }).pipe(Effect.provide(visibility.layer))),
        ).toBe('ReadHandlerUnavailable');
        const detail = yield* reads.detail({ intentId }).pipe(Effect.provide(visibility.layer));
        expect(detail.timeline.map(({ kind }) => kind)).not.toContain('CORE_DELIVERY_STATE');
      }).pipe(Effect.scoped, Effect.provide(coreDeliveryServices)),
    { timeout: 120_000 },
  );
});
