import type { CallOutcome } from '@app/core-runtime/sdk';
import { OutboxDeliveryFactSchema, OutboxDeliveryStateCursorSchema } from '@app/core-runtime/sdk/core';
import type {
  OutboxDeliveryFact,
  OutboxDeliveryStateRequestSchema,
  OutboxDeliveryStateResponseSchema,
} from '@app/core-runtime/sdk/core';
import { DateTime, Duration, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { MessageHistoryItemSchema, MessageHistoryTimelineEntrySchema } from '../../shared/message-history-read.ts';
import { coreStuckIntentsOf } from '../../src/api/message-history-core-delivery.ts';
import { OUTBOX_WORKER_GENERATED_DEFAULTS } from '../../src/handoff/outbox-worker-defaults.ts';
import {
  CORE_DELIVERY_STALLED_AFTER,
  coreDeliveryTimelineOf,
  withCoreDeliveries,
} from '../../src/history/core-delivery-facts.ts';
import { projectMessageHistoryItem } from '../../src/history/message-history-projection.ts';
import { intentRecord, requestRecord } from './support/access-fixtures.ts';
import { INTENT_ID, attempt, factsOf, observation } from './support/history-fixtures.ts';

/*
 * A relay or preparation delivery that waits, is deferred or died in Core is a fact of the message's history (#1660, #1672):
 * the item carries Core's delivery facts, a message without a recorded evaluation names the Core state as its reason with its
 * owner and one permitted next step, and the detail timeline shows every unfinished delivery. `attention` stays the one the
 * source outcome feed derives.
 */

const strict = { onExcessProperty: 'error' } as const;
const decodeItem = Schema.decodeUnknownSync(Schema.toEncoded(MessageHistoryItemSchema), strict);
const encodeItem = Schema.encodeSync(MessageHistoryItemSchema);
const decodeEntry = Schema.decodeUnknownSync(MessageHistoryTimelineEntrySchema);
const RELAY = 'communications.core.request-message-handoff';
const PREPARE = 'communications.core.prepare-message-handoff';
const OTHER_INTENT = '22222222-2222-4222-8222-222222222222';
/** Four minutes after the facts were enqueued: within what Core's own retry policy keeps a delivery unfinished. */
const SOON = DateTime.makeUnsafe('2026-11-19T12:04:00.000Z');
/** An hour later: past it, so a delivery still unfinished is stuck in Core. */
const LATE = DateTime.makeUnsafe('2026-11-19T13:00:00.000Z');

const fact = (
  state: OutboxDeliveryFact['state'],
  options: {
    readonly attempts?: number;
    /** The minute after 12:00 the message entered the Outbox; 0 by default. */
    readonly enqueuedMinute?: number;
    readonly intentId?: string;
    readonly worker?: string;
  } = {},
): OutboxDeliveryFact => {
  const fields = {
    attemptsCount: options.attempts ?? 0,
    enqueuedAt: `2026-11-19T12:${String(options.enqueuedMinute ?? 0).padStart(2, '0')}:00.000Z`,
    outboxDeliveryId: '33333333-3333-4333-8333-333333333333',
    outboxMessageId: '44444444-4444-4444-8444-444444444444',
    state,
    stateSince: '2026-11-19T12:03:00.000Z',
    subjectResourceId: options.intentId ?? INTENT_ID,
    topic: 'communications.core.message-intent-prepared.v1',
    workerKey: options.worker ?? RELAY,
  };
  // Core names the next attempt of a waiting or deferred delivery only
  const decode = Schema.decodeUnknownSync(OutboxDeliveryFactSchema);
  if (state === 'WAITING' || state === 'DEFERRED') {
    return decode({ ...fields, nextAttemptAt: '2026-11-19T12:05:00.000Z' });
  }
  return decode(fields);
};

const project = (intent = intentRecord()) =>
  projectMessageHistoryItem(requestRecord([intent]), intent, { includeEndpointMask: true });
const unevaluated = () => project();
const brokenConfiguration = () =>
  project(intentRecord({ facts: factsOf({ attempts: [attempt('UNAVAILABLE', { reason: 'configuration' })] }) }));

const shown = (item: Effect.Success<ReturnType<typeof project>>) => ({
  attention: item.headline.attention,
  capability: item.headline.responsibleCapability,
  nextStep: item.headline.permittedNextStep,
  reasons: item.headline.reasonCodes,
});

describe('Core delivery facts in the message history (#1660, #1672)', () => {
  it.effect(
    'a dead relay delivery is the reason of a message never evaluated, with Core as owner and a redrive as step',
    () =>
      Effect.gen(function* deadRelay() {
        const before = yield* unevaluated();
        const item = withCoreDeliveries(before, [fact('DEAD', { attempts: 5 })], SOON);
        expect(before.headline.attention).toBe('IN_PROGRESS');
        // stopped without an evaluation: the backlog lists it under NEEDS_REEVALUATION, never as in progress
        expect(shown(item)).toEqual({
          attention: 'NEEDS_REEVALUATION',
          capability: 'CORE_DELIVERY',
          nextStep: 'REDRIVE_CORE_DELIVERY',
          reasons: ['CORE_DELIVERY_DEAD'],
        });
        expect(item.coreDeliveries).toEqual([
          {
            attemptsCount: 5,
            enqueuedAt: fact('DEAD').enqueuedAt,
            outboxMessageId: fact('DEAD').outboxMessageId,
            stage: 'HANDOFF_RELAY',
            state: 'DEAD',
            stateSince: fact('DEAD').stateSince,
            workerKey: RELAY,
          },
        ]);
        expect(() => decodeItem(encodeItem(item))).not.toThrow();
      }),
  );

  it.effect("a waiting, deferred or running delivery says so, and within Core's own retries the step is to wait", () =>
    Effect.gen(function* waiting() {
      const before = yield* unevaluated();
      for (const state of ['WAITING', 'DEFERRED', 'IN_PROGRESS'] as const) {
        expect(shown(withCoreDeliveries(before, [fact(state)], SOON))).toEqual({
          attention: before.headline.attention,
          capability: 'CORE_DELIVERY',
          nextStep: 'AWAIT_CORE_DELIVERY',
          reasons: [`CORE_DELIVERY_${state}`],
        });
      }
      expect(withCoreDeliveries(before, [fact('DEFERRED')], SOON).coreDeliveries?.[0]?.nextAttemptAt).toEqual(
        fact('DEFERRED').nextAttemptAt,
      );
    }),
  );

  it.effect(
    "a delivery still unfinished after Core's own retries is stuck: Core inspects it and it needs attention",
    () =>
      Effect.gen(function* stalled() {
        const before = yield* unevaluated();
        for (const state of ['WAITING', 'DEFERRED', 'IN_PROGRESS'] as const) {
          expect(shown(withCoreDeliveries(before, [fact(state)], LATE))).toEqual({
            attention: 'NEEDS_REEVALUATION',
            capability: 'CORE_DELIVERY',
            nextStep: 'INSPECT_CORE_DELIVERY',
            reasons: [`CORE_DELIVERY_${state}`, 'CORE_DELIVERY_STALLED'],
          });
        }
        // the bound is what the handoff workers' own retry policy allows, from the moment the message entered the Outbox
        expect(Duration.toMillis(CORE_DELIVERY_STALLED_AFTER)).toBe(
          OUTBOX_WORKER_GENERATED_DEFAULTS.retryPolicy.maxAttempts *
            (OUTBOX_WORKER_GENERATED_DEFAULTS.retryPolicy.maxBackoffMs +
              OUTBOX_WORKER_GENERATED_DEFAULTS.leaseDurationMs),
        );
      }),
  );

  it.effect('a released delivery is final for the message: the source owner decides, nothing is redriven', () =>
    Effect.gen(function* released() {
      const item = withCoreDeliveries(yield* unevaluated(), [fact('RELEASED', { attempts: 5 })], SOON);
      expect(shown(item)).toEqual({
        attention: 'NEEDS_REEVALUATION',
        capability: 'COMMUNICATIONS',
        nextStep: 'SOURCE_OWNER_DECIDES',
        reasons: ['CORE_DELIVERY_RELEASED'],
      });
    }),
  );

  it.effect('the most urgent unfinished hop decides: a dead preparation after a completed relay', () =>
    Effect.gen(function* preparation() {
      const item = withCoreDeliveries(
        yield* unevaluated(),
        [fact('COMPLETED', { attempts: 1 }), fact('DEAD', { attempts: 5, worker: PREPARE })],
        SOON,
      );
      expect(shown(item)).toMatchObject({ nextStep: 'REDRIVE_CORE_DELIVERY', reasons: ['CORE_DELIVERY_DEAD'] });
      expect(item.coreDeliveries?.map(({ stage, state }) => [stage, state])).toEqual([
        ['HANDOFF_RELAY', 'COMPLETED'],
        ['HANDOFF_PREPARATION', 'DEAD'],
      ]);
    }),
  );

  it.effect('a dead delivery behind another reason adds its reason and keeps the owner step of that reason', () =>
    Effect.gen(function* repairFirst() {
      const before = yield* brokenConfiguration();
      const item = withCoreDeliveries(before, [fact('DEAD', { attempts: 5, worker: PREPARE })], SOON);
      // in progress and now stopped in Core: it needs reevaluation once the configuration is repaired
      expect(before.headline.attention).toBe('IN_PROGRESS');
      expect(shown(item)).toEqual({
        attention: 'NEEDS_REEVALUATION',
        capability: 'MESSAGING_ADAPTER',
        nextStep: 'REPAIR_PROVIDER_CONFIGURATION',
        reasons: ['configuration', 'CORE_DELIVERY_DEAD'],
      });
    }),
  );

  it.effect('a finished message keeps its headline; Core facts of another message are never its facts', () =>
    Effect.gen(function* finished() {
      const delivered = yield* project(
        intentRecord({
          facts: factsOf({
            attempts: [attempt('ACCEPTED')],
            observations: [observation('DELIVERY_PROVEN', { observed: 5 })],
          }),
        }),
      );
      const item = withCoreDeliveries(
        delivered,
        [fact('COMPLETED', { attempts: 1 }), fact('DEAD', { intentId: OTHER_INTENT })],
        LATE,
      );
      expect(item.headline).toEqual(delivered.headline);
      expect(item.coreDeliveries?.map(({ state }) => state)).toEqual(['COMPLETED']);
    }),
  );

  it.effect('Core answering no delivery leaves the message pointing at Core, now with an empty list', () =>
    Effect.gen(function* none() {
      const before = yield* unevaluated();
      const item = withCoreDeliveries(before, [], LATE);
      expect(shown(item)).toEqual(shown(before));
      expect(item.coreDeliveries).toEqual([]);
      expect(before).not.toHaveProperty('coreDeliveries');
    }),
  );

  it.effect('the timeline shows each unfinished delivery as a fact of the message, never a completed one', () =>
    Effect.gen(function* timeline() {
      const item = withCoreDeliveries(
        yield* unevaluated(),
        [fact('COMPLETED', { attempts: 1 }), fact('DEAD', { attempts: 5, worker: PREPARE })],
        SOON,
      );
      const entries = coreDeliveryTimelineOf(item);
      expect(entries).toEqual([
        {
          coreDelivery: { attemptsCount: 5, stage: 'HANDOFF_PREPARATION', state: 'DEAD' },
          kind: 'CORE_DELIVERY_STATE',
          occurredAt: fact('DEAD').stateSince,
          outOfOrder: false,
          reasonCodes: ['CORE_DELIVERY_DEAD'],
          recordedAt: fact('DEAD').stateSince,
          status: item.headline.status,
        },
      ]);
      expect(() =>
        entries.map((entry) => decodeEntry(Schema.encodeSync(MessageHistoryTimelineEntrySchema)(entry))),
      ).not.toThrow();
      expect(coreDeliveryTimelineOf(yield* unevaluated())).toEqual([]);
    }),
  );
});

type DeliveryStateRequest = typeof OutboxDeliveryStateRequestSchema.Type;
type DeliveryStateAnswer = CallOutcome<typeof OutboxDeliveryStateResponseSchema.Type>;
const A = '55555555-5555-4555-8555-555555555551';
const B = '55555555-5555-4555-8555-555555555552';
const C = '55555555-5555-4555-8555-555555555553';
const CURSOR = Schema.decodeUnknownSync(OutboxDeliveryStateCursorSchema)({
  enqueuedAt: '2026-11-19T12:00:00.000Z',
  outboxDeliveryId: '33333333-3333-4333-8333-333333333333',
});

/** A scripted Core: the answers for the final and the unfinished states, page by page, and every request it was asked. */
const scriptedCore = (final: readonly DeliveryStateAnswer[], unfinished: readonly DeliveryStateAnswer[]) => {
  const asked: DeliveryStateRequest[] = [];
  const call = (request: DeliveryStateRequest) => {
    asked.push(request);
    const pages = request.states?.includes('DEAD') === true ? final : unfinished;
    const page = asked.filter(({ states }) => states?.includes('DEAD') === request.states?.includes('DEAD')).length - 1;
    return Effect.succeed(pages[page] ?? { _tag: 'Unavailable' as const, reason: 'no such page', retryable: false });
  };
  return { asked, call };
};
const ok = (deliveries: readonly OutboxDeliveryFact[], more = false): DeliveryStateAnswer => ({
  _tag: 'Ok',
  value: more ? { deliveries, nextCursor: CURSOR } : { deliveries },
});

describe('The backlog asks Core which messages are stuck before it filters (#1660, #1672)', () => {
  it.effect(
    "every dead or released delivery, and the unfinished ones only until the first still within Core's retries",
    () =>
      Effect.gen(function* stuckIntents() {
        const core = scriptedCore(
          [ok([fact('DEAD', { intentId: A })])],
          [
            ok([fact('WAITING', { intentId: B })], true),
            ok([fact('DEFERRED', { enqueuedMinute: 58, intentId: C })], true),
          ],
        );
        const stuck = yield* coreStuckIntentsOf(core.call, LATE);
        expect(stuck).toEqual(Option.some(new Set([A, B])));
        // Core answers oldest first: the page that reached a young delivery is the last one asked for
        expect(core.asked.map(({ cursor, states }) => [states, cursor === undefined])).toEqual([
          [['DEAD', 'RELEASED'], true],
          [['WAITING', 'DEFERRED', 'IN_PROGRESS'], true],
          [['WAITING', 'DEFERRED', 'IN_PROGRESS'], false],
        ]);
        expect(
          core.asked.every((request) => request.subjectResourceType === 'communications.core.message-intent'),
        ).toBe(true);
      }),
  );

  it.effect('a backlog Core did not answer whole is no answer: never a partial list of stuck messages', () =>
    Effect.gen(function* incomplete() {
      const refused = scriptedCore([{ _tag: 'Forbidden', reason: 'no' }], [ok([])]);
      expect(yield* coreStuckIntentsOf(refused.call, LATE)).toEqual(Option.none());
      const endless = scriptedCore(
        [ok([])],
        Array.from({ length: 20 }, () => ok([fact('WAITING', { intentId: B })], true)),
      );
      expect(yield* coreStuckIntentsOf(endless.call, LATE)).toEqual(Option.none());
      expect(endless.asked.filter(({ states }) => states?.includes('WAITING') === true)).toHaveLength(10);
    }),
  );
});
