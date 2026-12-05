import { OutboxDeliveryFactSchema } from '@app/core-runtime/sdk/core';
import type { OutboxDeliveryFact } from '@app/core-runtime/sdk/core';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { MessageHistoryItemSchema, MessageHistoryTimelineEntrySchema } from '../../shared/message-history-read.ts';
import { coreDeliveryTimelineOf, withCoreDeliveries } from '../../src/history/core-delivery-facts.ts';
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

const fact = (
  state: OutboxDeliveryFact['state'],
  options: { readonly attempts?: number; readonly intentId?: string; readonly worker?: string } = {},
): OutboxDeliveryFact => {
  const fields = {
    attemptsCount: options.attempts ?? 0,
    enqueuedAt: '2026-11-19T12:00:00.000Z',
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
        const item = withCoreDeliveries(before, [fact('DEAD', { attempts: 5 })]);
        expect(shown(item)).toEqual({
          attention: before.headline.attention,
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

  it.effect('a waiting, deferred or running delivery says so, and the step is to wait for Core', () =>
    Effect.gen(function* waiting() {
      const before = yield* unevaluated();
      for (const state of ['WAITING', 'DEFERRED', 'IN_PROGRESS'] as const) {
        expect(shown(withCoreDeliveries(before, [fact(state)]))).toEqual({
          attention: before.headline.attention,
          capability: 'CORE_DELIVERY',
          nextStep: 'AWAIT_CORE_DELIVERY',
          reasons: [`CORE_DELIVERY_${state}`],
        });
      }
      expect(withCoreDeliveries(before, [fact('DEFERRED')]).coreDeliveries?.[0]?.nextAttemptAt).toEqual(
        fact('DEFERRED').nextAttemptAt,
      );
    }),
  );

  it.effect('a released delivery is final for the message: the source owner decides, nothing is redriven', () =>
    Effect.gen(function* released() {
      const item = withCoreDeliveries(yield* unevaluated(), [fact('RELEASED', { attempts: 5 })]);
      expect(shown(item)).toMatchObject({
        capability: 'COMMUNICATIONS',
        nextStep: 'SOURCE_OWNER_DECIDES',
        reasons: ['CORE_DELIVERY_RELEASED'],
      });
    }),
  );

  it.effect('the most urgent unfinished hop decides: a dead preparation after a completed relay', () =>
    Effect.gen(function* preparation() {
      const item = withCoreDeliveries(yield* unevaluated(), [
        fact('COMPLETED', { attempts: 1 }),
        fact('DEAD', { attempts: 5, worker: PREPARE }),
      ]);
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
      const item = withCoreDeliveries(before, [fact('DEAD', { attempts: 5, worker: PREPARE })]);
      expect(shown(item)).toEqual({
        attention: before.headline.attention,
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
      const item = withCoreDeliveries(delivered, [
        fact('COMPLETED', { attempts: 1 }),
        fact('DEAD', { intentId: OTHER_INTENT }),
      ]);
      expect(item.headline).toEqual(delivered.headline);
      expect(item.coreDeliveries?.map(({ state }) => state)).toEqual(['COMPLETED']);
    }),
  );

  it.effect('Core answering no delivery leaves the message pointing at Core, now with an empty list', () =>
    Effect.gen(function* none() {
      const before = yield* unevaluated();
      const item = withCoreDeliveries(before, []);
      expect(shown(item)).toEqual(shown(before));
      expect(item.coreDeliveries).toEqual([]);
      expect(before).not.toHaveProperty('coreDeliveries');
    }),
  );

  it.effect('the timeline shows each unfinished delivery as a fact of the message, never a completed one', () =>
    Effect.gen(function* timeline() {
      const item = withCoreDeliveries(yield* unevaluated(), [
        fact('COMPLETED', { attempts: 1 }),
        fact('DEAD', { attempts: 5, worker: PREPARE }),
      ]);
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
