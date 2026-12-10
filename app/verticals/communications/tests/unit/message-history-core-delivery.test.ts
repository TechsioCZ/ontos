import { readFileSync } from 'node:fs';
import path from 'node:path';

import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { OutboxDeliveryFactSchema, OutboxDeliveryStateCursorSchema } from '@app/core-runtime/sdk/core';
import type {
  OutboxDeliveryFact,
  OutboxDeliveryStateRequestSchema,
  OutboxDeliveryStateResponseSchema,
} from '@app/core-runtime/sdk/core';
import { DateTime, Duration, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import { MessageHistoryItemSchema, MessageHistoryTimelineEntrySchema } from '../../shared/message-history-read.ts';
import type { MessageHistoryItem } from '../../shared/message-history-read.ts';
import {
  attentionDependsOnCore,
  coreDeliveryFactsOf,
  decorateWithCore,
  NO_KNOWN_CORE_FACTS,
  settleWithCore,
} from '../../src/api/message-history-core-delivery.ts';
import { OUTBOX_WORKER_GENERATED_DEFAULTS } from '../../src/handoff/outbox-worker-defaults.ts';
import {
  CORE_DELIVERY_DUE_SLACK,
  CORE_DELIVERY_RUNNING_LIMIT,
  coreDeliveryTimelineOf,
  isStuckCoreDelivery,
  withCoreDeliveries,
} from '../../src/history/core-delivery-facts.ts';
import { projectMessageHistoryItem } from '../../src/history/message-history-projection.ts';
import type { ScannedPage } from '../../src/services/message-history-scan.ts';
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
const NOON = DateTime.makeUnsafe('2026-11-19T12:00:00.000Z');
/** The instant `seconds` after noon, as Core publishes it. */
const after = (seconds: number) => DateTime.addDuration(NOON, Duration.seconds(seconds));
/** 12:04: a minute before the fixtures' next attempt is due, and within the lease of an attempt begun at 12:03. */
const SOON = after(240);
const justPast = (moment: DateTime.Utc) => DateTime.addDuration(moment, Duration.millis(1));
/** 13:00: long past both, so a delivery that still has not moved is stuck in Core. */
const LATE = after(3600);

const fact = (
  state: OutboxDeliveryFact['state'],
  options: {
    readonly attempts?: number;
    /** When Core next runs a waiting or deferred delivery, in seconds after noon; 12:05 by default. */
    readonly dueSecond?: number;
    /** When the message entered the Outbox, in seconds after noon; noon by default. */
    readonly enqueuedSecond?: number;
    readonly intentId?: string;
    /** When the delivery entered its state, in seconds after noon; 12:03 by default. */
    readonly sinceSecond?: number;
    readonly worker?: string;
  } = {},
): OutboxDeliveryFact => {
  const fields = {
    attemptsCount: options.attempts ?? 0,
    enqueuedAt: DateTime.formatIso(after(options.enqueuedSecond ?? 0)),
    outboxDeliveryId: '33333333-3333-4333-8333-333333333333',
    outboxMessageId: '44444444-4444-4444-8444-444444444444',
    state,
    stateSince: DateTime.formatIso(after(options.sinceSecond ?? 180)),
    subjectResourceId: options.intentId ?? INTENT_ID,
    topic: 'communications.core.message-intent-prepared.v1',
    workerKey: options.worker ?? RELAY,
  };
  // Core names the next attempt of a waiting or deferred delivery only
  const decode = Schema.decodeUnknownSync(OutboxDeliveryFactSchema);
  if (state === 'WAITING' || state === 'DEFERRED') {
    return decode({ ...fields, nextAttemptAt: DateTime.formatIso(after(options.dueSecond ?? 300)) });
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
    'a delivery that has not moved when Core said it would is stuck: Core inspects it and it needs attention',
    () =>
      Effect.gen(function* stalled() {
        const before = yield* unevaluated();
        // due at 12:05 and still waiting, or begun at 12:03 and still running, at 13:00
        for (const state of ['WAITING', 'IN_PROGRESS'] as const) {
          expect(shown(withCoreDeliveries(before, [fact(state)], LATE))).toEqual({
            attention: 'NEEDS_REEVALUATION',
            capability: 'CORE_DELIVERY',
            nextStep: 'INSPECT_CORE_DELIVERY',
            reasons: [`CORE_DELIVERY_${state}`, 'CORE_DELIVERY_POSSIBLY_STALLED'],
          });
        }
        // deferred to 14:00: Core will run it then, however long ago its message entered the Outbox
        expect(shown(withCoreDeliveries(before, [fact('DEFERRED', { dueSecond: 7200 })], LATE))).toEqual({
          attention: 'IN_PROGRESS',
          capability: 'CORE_DELIVERY',
          nextStep: 'AWAIT_CORE_DELIVERY',
          reasons: ['CORE_DELIVERY_DEFERRED'],
        });
      }),
  );

  it('stuck is judged per state from Core own redelivery policy, with no number of this module: it is only possibly stalled', () => {
    const { leaseDurationMs, retryPolicy } = OUTBOX_WORKER_GENERATED_DEFAULTS;
    // pinned against the Core generator template, so the derived limits below cannot drift with the constants themselves
    const template = readFileSync(
      path.join(import.meta.dirname, '..', '..', '..', '..', 'scripts', 'scaffolding', 'outbox-worker', 'scaffold.mts'),
      'utf-8',
    );
    const generated = (key: string) =>
      Number((template.split(`${key}:`)[1] ?? 'NaN').trimStart().split(',')[0]?.replaceAll('_', ''));
    expect(leaseDurationMs).toBe(generated('leaseDurationMs'));
    expect(retryPolicy.maxBackoffMs).toBe(generated('maxBackoffMs'));
    expect(Duration.toMillis(CORE_DELIVERY_DUE_SLACK)).toBe(retryPolicy.maxBackoffMs);
    expect(Duration.toMillis(CORE_DELIVERY_RUNNING_LIMIT)).toBe(leaseDurationMs + retryPolicy.maxBackoffMs);
    // due at 12:05, possibly stalled once Core's longest redelivery wait has passed
    const dueLimit = DateTime.addDuration(after(300), CORE_DELIVERY_DUE_SLACK);
    expect(isStuckCoreDelivery(fact('WAITING'), dueLimit)).toBe(false);
    expect(isStuckCoreDelivery(fact('WAITING'), justPast(dueLimit))).toBe(true);
    // begun at 12:03, once its lease and that wait have passed
    const runningLimit = DateTime.addDuration(after(180), CORE_DELIVERY_RUNNING_LIMIT);
    expect(isStuckCoreDelivery(fact('IN_PROGRESS'), runningLimit)).toBe(false);
    expect(isStuckCoreDelivery(fact('IN_PROGRESS'), justPast(runningLimit))).toBe(true);
    // deferred: never while its next attempt is ahead
    expect(isStuckCoreDelivery(fact('DEFERRED', { dueSecond: 86_400 }), LATE)).toBe(false);
    for (const state of ['DEAD', 'RELEASED'] as const) {
      expect(isStuckCoreDelivery(fact(state), SOON)).toBe(true);
    }
    expect(isStuckCoreDelivery(fact('COMPLETED'), LATE)).toBe(false);
  });

  it.effect(
    'a redriven delivery is waiting again with a fresh attempt budget: its old message time does not make it stuck',
    () =>
      Effect.gen(function* redriven() {
        const before = yield* unevaluated();
        // the message entered the Outbox at noon; the operator redrove its dead delivery at 12:59:50
        const waiting = fact('WAITING', { dueSecond: 3590, enqueuedSecond: 0, sinceSecond: 3590 });
        const running = fact('IN_PROGRESS', { attempts: 1, enqueuedSecond: 0, sinceSecond: 3570 });
        for (const delivery of [waiting, running]) {
          expect(isStuckCoreDelivery(delivery, LATE)).toBe(false);
          expect(shown(withCoreDeliveries(before, [delivery], LATE))).toEqual({
            attention: 'IN_PROGRESS',
            capability: 'CORE_DELIVERY',
            nextStep: 'AWAIT_CORE_DELIVERY',
            reasons: [`CORE_DELIVERY_${delivery.state}`],
          });
        }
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
const CORE_PAGE = 100;
const CURSOR = Schema.decodeUnknownSync(OutboxDeliveryStateCursorSchema)({
  enqueuedAt: '2026-11-19T12:00:00.000Z',
  outboxDeliveryId: '33333333-3333-4333-8333-333333333333',
});
const intentNumbered = (index: number) => `66666666-6666-4666-8666-${String(index).padStart(12, '0')}`;

/**
 * A Core that holds `facts` and answers as the published Read does: only the named subjects in the named states, a page at a
 * time. Every request it was asked is kept.
 */
const storedCore = (facts: readonly OutboxDeliveryFact[]) => {
  const asked: DeliveryStateRequest[] = [];
  const call = (request: DeliveryStateRequest) => {
    asked.push(request);
    const subjects = request.subjectResourceIds?.map(String);
    const matching = facts.filter(
      (delivery) =>
        (subjects === undefined || subjects.includes(String(delivery.subjectResourceId))) &&
        (request.states === undefined || request.states.includes(delivery.state)),
    );
    const start = request.cursor === undefined ? 0 : CORE_PAGE;
    const page = matching.slice(start, start + CORE_PAGE);
    const answer: DeliveryStateAnswer = {
      _tag: 'Ok',
      value: matching.length > start + CORE_PAGE ? { deliveries: page, nextCursor: CURSOR } : { deliveries: page },
    };
    return Effect.succeed(answer);
  };
  return { asked, call };
};
const unavailableCore = () =>
  Effect.succeed<DeliveryStateAnswer>({ _tag: 'Unavailable', reason: 'down', retryable: true });

const withIntent = (item: MessageHistoryItem, intentId: string): MessageHistoryItem => ({
  ...item,
  intentId: MessageIntentIdSchema.make(intentId),
});
const scanned = (items: readonly MessageHistoryItem[]): ScannedPage => ({
  more: false,
  rows: items.map((item) => ({
    projected: { item, kind: 'message' },
    source: { at: NOON, id: item.intentId, kind: 'intent', requestId: '77777777-7777-4777-8777-777777777777' },
  })),
});
const attentionOf = (page: ScannedPage) =>
  page.rows.flatMap(({ projected }) =>
    projected.kind === 'message' ? [[projected.item.intentId, projected.item.headline.attention]] : [],
  );

describe('The backlog asks Core about each scanned page before it filters (#1660, #1672)', () => {
  it('only a filter on IN_PROGRESS or NEEDS_REEVALUATION depends on Core', () => {
    expect(attentionDependsOnCore(['IN_PROGRESS'])).toBe(true);
    expect(attentionDependsOnCore(['FAILURE', 'NEEDS_REEVALUATION'])).toBe(true);
    expect(attentionDependsOnCore(['FAILURE', 'UNKNOWN', 'NEEDS_RECONCILIATION', 'NO_FAILURE'])).toBe(false);
    expect(attentionDependsOnCore([])).toBe(false);
  });

  it.effect(
    "only the page's messages in progress are asked about, by id, and the stuck one needs reevaluation, past 1000 dead deliveries",
    () =>
      Effect.gen(function* settled() {
        const inProgress = yield* unevaluated();
        const failed = yield* brokenConfiguration();
        // 1100 dead deliveries of other messages: more than ten of Core's full pages
        const others = Array.from({ length: 1100 }, (_, index) =>
          fact('DEAD', { attempts: 5, intentId: intentNumbered(index) }),
        );
        const core = storedCore([
          ...others,
          fact('DEAD', { attempts: 5, intentId: A }),
          fact('WAITING', { dueSecond: 3590, intentId: B, sinceSecond: 3590 }),
        ]);
        const { known, page } = yield* settleWithCore(
          core.call,
          scanned([
            withIntent(inProgress, A),
            withIntent(inProgress, B),
            withIntent({ ...failed, headline: { ...failed.headline, attention: 'FAILURE' } }, C),
          ]),
          LATE,
        );
        expect(attentionOf(page)).toEqual([
          [A, 'NEEDS_REEVALUATION'],
          [B, 'IN_PROGRESS'],
          [C, 'FAILURE'],
        ]);
        expect(core.asked).toEqual([
          { subjectResourceIds: [A, B], subjectResourceType: 'communications.core.message-intent' },
        ]);
        // what Core answered is kept, so the page's items show exactly these facts
        expect([...known.asked]).toEqual([A, B]);
        expect(known.facts.map(({ state, subjectResourceId }) => [subjectResourceId, state])).toEqual([
          [A, 'DEAD'],
          [B, 'WAITING'],
        ]);
      }),
  );

  it.effect('a page with no message in progress never calls Core', () =>
    Effect.gen(function* untouched() {
      const failed = yield* brokenConfiguration();
      const core = storedCore([]);
      const page = scanned([withIntent({ ...failed, headline: { ...failed.headline, attention: 'FAILURE' } }, C)]);
      expect(yield* settleWithCore(core.call, page, LATE)).toEqual({ known: NO_KNOWN_CORE_FACTS, page });
      expect(core.asked).toEqual([]);
    }),
  );

  it.effect('a page Core cannot answer for makes the backlog unavailable, never one that hides a stuck message', () =>
    Effect.gen(function* unanswered() {
      const failure = yield* settleWithCore(unavailableCore, scanned([yield* unevaluated()]), LATE).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(ReadHandlerUnavailable);
    }),
  );

  it.effect(
    'the items show the facts their page was filtered on: Core is asked again only about the intents it was not asked about',
    () =>
      Effect.gen(function* consistent() {
        const inProgress = yield* unevaluated();
        const failed = yield* brokenConfiguration();
        const failure = withIntent({ ...failed, headline: { ...failed.headline, attention: 'FAILURE' } }, C);
        // Core's first answer: A was redriven and waits again; by the second one it died
        const first = storedCore([fact('WAITING', { dueSecond: 3590, intentId: A, sinceSecond: 3590 })]);
        const second = storedCore([fact('DEAD', { attempts: 5, intentId: A }), fact('COMPLETED', { intentId: C })]);
        const { known, page } = yield* settleWithCore(first.call, scanned([withIntent(inProgress, A), failure]), LATE);
        const items = page.rows.flatMap(({ projected }) => (projected.kind === 'message' ? [projected.item] : []));
        const decorated = yield* decorateWithCore(second.call, items, known, LATE);
        expect(second.asked.map(({ subjectResourceIds }) => subjectResourceIds)).toEqual([[C]]);
        expect(
          decorated.map((item) => [
            item.intentId,
            item.headline.attention,
            item.coreDeliveries?.map(({ state }) => state),
          ]),
        ).toEqual([
          [A, 'IN_PROGRESS', ['WAITING']],
          [C, 'FAILURE', ['COMPLETED']],
        ]);
        // Core cannot answer the rest: those items come without Core facts, the others keep theirs
        const partial = yield* decorateWithCore(unavailableCore, items, known, LATE);
        expect(partial.map((item) => [item.intentId, item.coreDeliveries?.map(({ state }) => state)])).toEqual([
          [A, ['WAITING']],
          [C, undefined],
        ]);
        // nothing known: every item is asked about, once
        const fresh = storedCore([]);
        yield* decorateWithCore(fresh.call, items, NO_KNOWN_CORE_FACTS, LATE);
        expect(fresh.asked.map(({ subjectResourceIds }) => subjectResourceIds)).toEqual([[A, C]]);
      }),
  );

  it.effect('Core is asked about at most 50 intents per call, each intent once', () =>
    Effect.gen(function* chunks() {
      const intents = Array.from({ length: 120 }, (_, index) => intentNumbered(index));
      const core = storedCore(intents.map((intentId) => fact('COMPLETED', { attempts: 1, intentId })));
      const facts = yield* coreDeliveryFactsOf(core.call, [...intents, ...intents.slice(0, 10)]);
      expect(facts.pipe(Option.map((known) => known.length))).toEqual(Option.some(120));
      expect(core.asked.map(({ subjectResourceIds }) => subjectResourceIds?.length)).toEqual([50, 50, 20]);
      expect(yield* coreDeliveryFactsOf(core.call, [])).toEqual(Option.some([]));
      expect(core.asked).toHaveLength(3);
    }),
  );

  it.effect('an answer Core could not give whole is no answer: never a partial picture of a message', () =>
    Effect.gen(function* incomplete() {
      expect(yield* coreDeliveryFactsOf(unavailableCore, [A])).toEqual(Option.none());
      // more pages than one page of intents can have
      const endless = (request: DeliveryStateRequest) =>
        Effect.succeed<DeliveryStateAnswer>({
          _tag: 'Ok',
          value: {
            deliveries: [fact('WAITING', { intentId: String(request.subjectResourceIds?.[0] ?? A) })],
            nextCursor: CURSOR,
          },
        });
      expect(yield* coreDeliveryFactsOf(endless, [A])).toEqual(Option.none());
    }),
  );
});
