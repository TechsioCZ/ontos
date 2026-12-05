import type { OutboxDeliveryFact, OutboxDeliveryState } from '@app/core-runtime/sdk/core';
import { DateTime, Duration } from 'effect';

import type {
  CoreDeliveryStage,
  MessageHistoryCoreDelivery,
  MessageHistoryItem,
  MessageHistoryTimelineEntry,
  PermittedNextStep,
  ResponsibleCapability,
} from '../../shared/message-history-read.ts';
import { OUTBOX_WORKER_LONGEST_UNFINISHED_MS } from '../handoff/outbox-worker-defaults.ts';

/**
 * Core's Outbox facts of a message in its history (#1660, #1672). Core publishes the state of this module's own deliveries
 * (`coreOperations.outboxDeliveryState`); the history Reads ask for the deliveries of the messages they return and this module
 * adds them to each item. Nothing here is stored or acted on, and `attention` stays the one the source outcome feed derives.
 *
 * A message with no recorded evaluation (`INSPECT_CORE_DELIVERY`) now says what Core is doing with it: the most urgent
 * unfinished delivery becomes its reason, with Core as owner and one permitted step. A dead delivery behind another reason adds
 * `CORE_DELIVERY_DEAD` and leaves that reason's owner and step in place.
 *
 * A message still IN_PROGRESS whose delivery is stuck in Core needs attention: its `attention` becomes NEEDS_REEVALUATION
 * (stopped without an evaluation: something must evaluate it again), so the backlog filter lists it. Stuck is a delivery that
 * died, that an operator released, or that is still unfinished after Core's own redelivery policy of the handoff workers
 * (`CORE_DELIVERY_STALLED_AFTER`). Only the history says so: the source outcome feed reads no Core state and keeps its
 * attention, because a source owner neither redrives nor releases a Core delivery.
 */

export const HANDOFF_RELAY_WORKER = 'communications.core.request-message-handoff';
export const HANDOFF_PREPARATION_WORKER = 'communications.core.prepare-message-handoff';
/** The subject type of every handoff event this owner emits: one message intent. */
export const MESSAGE_INTENT_SUBJECT_TYPE = 'communications.core.message-intent';
const HANDOFF_NOT_EVALUATED = 'HANDOFF_NOT_EVALUATED';

const stageOf = (workerKey: string): CoreDeliveryStage => {
  if (workerKey === HANDOFF_RELAY_WORKER) {
    return 'HANDOFF_RELAY';
  }
  return workerKey === HANDOFF_PREPARATION_WORKER ? 'HANDOFF_PREPARATION' : 'OTHER';
};

/** How urgent an unfinished state is; a completed delivery has nothing to say. */
const urgency = {
  COMPLETED: 0,
  DEAD: 5,
  DEFERRED: 3,
  IN_PROGRESS: 1,
  RELEASED: 4,
  WAITING: 2,
} as const satisfies Record<OutboxDeliveryState, number>;

const stepOf = {
  COMPLETED: null,
  DEAD: { capability: 'CORE_DELIVERY', nextStep: 'REDRIVE_CORE_DELIVERY' },
  DEFERRED: { capability: 'CORE_DELIVERY', nextStep: 'AWAIT_CORE_DELIVERY' },
  IN_PROGRESS: { capability: 'CORE_DELIVERY', nextStep: 'AWAIT_CORE_DELIVERY' },
  // an operator released it: nothing runs it again, so the message is final and the source decides what follows
  RELEASED: { capability: 'COMMUNICATIONS', nextStep: 'SOURCE_OWNER_DECIDES' },
  WAITING: { capability: 'CORE_DELIVERY', nextStep: 'AWAIT_CORE_DELIVERY' },
} as const satisfies Record<
  OutboxDeliveryState,
  { readonly capability: ResponsibleCapability; readonly nextStep: PermittedNextStep } | null
>;

export const coreDeliveryReasonOf = (state: OutboxDeliveryState) => `CORE_DELIVERY_${state}`;
const STALLED_REASON = 'CORE_DELIVERY_STALLED';
const STUCK_ATTENTION = 'NEEDS_REEVALUATION';

/**
 * How long Core's own policy keeps a delivery of the handoff workers unfinished (`OUTBOX_WORKER_LONGEST_UNFINISHED_MS`). A
 * delivery still waiting, deferred or running this long after its message entered the Outbox is not being moved by that
 * policy any more: the Outbox runner is not taking it, and Core's owner looks at why.
 */
export const CORE_DELIVERY_STALLED_AFTER = Duration.millis(OUTBOX_WORKER_LONGEST_UNFINISHED_MS);

const FINAL_STATES: ReadonlySet<OutboxDeliveryState> = new Set(['DEAD', 'RELEASED']);
const UNFINISHED_STATES: ReadonlySet<OutboxDeliveryState> = new Set(['DEFERRED', 'IN_PROGRESS', 'WAITING']);

/** Unfinished past what Core's own retries allow, measured from when the message entered the Outbox. */
const stalled = (delivery: Pick<MessageHistoryCoreDelivery, 'enqueuedAt' | 'state'>, now: DateTime.Utc) =>
  UNFINISHED_STATES.has(delivery.state) &&
  DateTime.isGreaterThan(now, DateTime.addDuration(delivery.enqueuedAt, CORE_DELIVERY_STALLED_AFTER));

/** A delivery that will not bring the message's evaluation by itself: dead, released, or stalled. */
export const isStuckCoreDelivery = (
  delivery: Pick<MessageHistoryCoreDelivery, 'enqueuedAt' | 'state'>,
  now: DateTime.Utc,
): boolean => FINAL_STATES.has(delivery.state) || stalled(delivery, now);

/** The attention of a message once Core's facts are known: an in-progress message stuck in Core needs reevaluation. */
export const attentionWithCore = (
  attention: MessageHistoryItem['headline']['attention'],
  stuck: boolean,
): MessageHistoryItem['headline']['attention'] => (stuck && attention === 'IN_PROGRESS' ? STUCK_ATTENTION : attention);

const deliveryOf = (fact: OutboxDeliveryFact): MessageHistoryCoreDelivery => {
  const delivery = {
    attemptsCount: fact.attemptsCount,
    enqueuedAt: fact.enqueuedAt,
    outboxMessageId: fact.outboxMessageId,
    stage: stageOf(fact.workerKey),
    state: fact.state,
    stateSince: fact.stateSince,
    workerKey: fact.workerKey,
  };
  return fact.nextAttemptAt === undefined ? delivery : { ...delivery, nextAttemptAt: fact.nextAttemptAt };
};

/** The unfinished delivery that says most about the message; none when every delivery is completed. */
const mostUrgent = (deliveries: readonly MessageHistoryCoreDelivery[]): MessageHistoryCoreDelivery | null => {
  let worst: MessageHistoryCoreDelivery | null = null;
  for (const delivery of deliveries) {
    if (urgency[delivery.state] > (worst === null ? 0 : urgency[worst.state])) {
      worst = delivery;
    }
  }
  return worst;
};

/** Core's deliveries of this one message: Core answers for the whole page, so a fact of another message is ignored. */
const deliveriesOfMessage = (intentId: string, facts: readonly OutboxDeliveryFact[]) => {
  const deliveries: MessageHistoryCoreDelivery[] = [];
  for (const fact of facts) {
    const subject: string = fact.subjectResourceId;
    if (subject === intentId) {
      deliveries.push(deliveryOf(fact));
    }
  }
  return deliveries;
};

const withReason = (reasons: readonly string[], reason: string) =>
  reasons.includes(reason) ? reasons : [...reasons, reason];

/**
 * The item with Core's deliveries of its message: `facts` is what Core answered for the page, so a fact of another message is
 * ignored. Present-but-empty `coreDeliveries` means Core answered and holds no delivery of this message.
 */
export const withCoreDeliveries = (
  item: MessageHistoryItem,
  facts: readonly OutboxDeliveryFact[],
  now: DateTime.Utc,
): MessageHistoryItem => {
  const coreDeliveries = deliveriesOfMessage(item.intentId, facts);
  const worst = mostUrgent(coreDeliveries);
  const step = worst === null ? null : stepOf[worst.state];
  const { headline: before } = item;
  if (worst === null || step === null) {
    return { ...item, coreDeliveries };
  }
  const headline = {
    ...before,
    attention: attentionWithCore(
      before.attention,
      coreDeliveries.some((delivery) => isStuckCoreDelivery(delivery, now)),
    ),
  };
  const reason = coreDeliveryReasonOf(worst.state);
  if (headline.permittedNextStep === 'INSPECT_CORE_DELIVERY') {
    const known = headline.reasonCodes.filter((code) => code !== HANDOFF_NOT_EVALUATED);
    // an unfinished delivery past Core's own retries is not waited for: Core's owner inspects why it does not run
    const isStalled = stalled(worst, now);
    return {
      ...item,
      coreDeliveries,
      headline: {
        ...headline,
        permittedNextStep: isStalled ? 'INSPECT_CORE_DELIVERY' : step.nextStep,
        reasonCodes: isStalled ? withReason(withReason(known, reason), STALLED_REASON) : withReason(known, reason),
        responsibleCapability: step.capability,
      },
    };
  }
  // a message that needs attention for another reason keeps that reason's step; a dead delivery still needs its redrive
  return worst.state === 'DEAD' && headline.permittedNextStep !== undefined
    ? { ...item, coreDeliveries, headline: { ...headline, reasonCodes: withReason(headline.reasonCodes, reason) } }
    : { ...item, coreDeliveries, headline };
};

/**
 * The timeline facts of Core's unfinished deliveries of the message, after the owner's own facts: each at the time the delivery
 * last changed, with its stage, state and attempts. A completed delivery is not a fact worth showing; its effect is the owner's.
 */
export const coreDeliveryTimelineOf = (item: MessageHistoryItem): readonly MessageHistoryTimelineEntry[] => {
  const entries: MessageHistoryTimelineEntry[] = [];
  for (const delivery of item.coreDeliveries ?? []) {
    if (delivery.state !== 'COMPLETED') {
      entries.push({
        coreDelivery: { attemptsCount: delivery.attemptsCount, stage: delivery.stage, state: delivery.state },
        kind: 'CORE_DELIVERY_STATE',
        occurredAt: delivery.stateSince,
        outOfOrder: false,
        reasonCodes: [coreDeliveryReasonOf(delivery.state)],
        recordedAt: delivery.stateSince,
        status: item.headline.status,
      });
    }
  }
  return entries;
};
