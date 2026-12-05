import { ReadHandlerUnavailable } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { OUTBOX_DELIVERY_STATE_MAX_SUBJECTS, OutboxDeliveryStateRequestSchema } from '@app/core-runtime/sdk/core';
import type { OutboxDeliveryFact, OutboxDeliveryStateResponseSchema } from '@app/core-runtime/sdk/core';
import { Array as EffectArray, Effect, Option, Schema } from 'effect';
import type { DateTime } from 'effect';

import type { MessageAttention } from '../../shared/communication-history.ts';
import type { MessageHistoryItem } from '../../shared/message-history-read.ts';
import {
  attentionWithCore,
  isStuckCoreDelivery,
  MESSAGE_INTENT_SUBJECT_TYPE,
  withCoreDeliveries,
} from '../history/core-delivery-facts.ts';
import type { ScannedPage } from '../services/message-history-scan.ts';

/**
 * How both history Reads ask Core what its Outbox is doing with the messages they return (#1660, #1672): one published Core
 * Read (`coreOperations.outboxDeliveryState`), called with no transaction open, for the intents of the page only. Core binds
 * this module itself, so the answer holds only Communications' own deliveries of its own intents in the caller's Tenant.
 *
 * Any answer other than a complete one is `None`: the history is returned without Core facts and keeps saying
 * `INSPECT_CORE_DELIVERY`, never a partial picture that could hide a dead delivery.
 *
 * Core is only ever asked about named intents, at most `OUTBOX_DELIVERY_STATE_MAX_SUBJECTS` per call, never for the whole
 * backlog of this module: what Core holds for other messages cannot make a page unavailable.
 */

/** One call names at most 50 intents; their deliveries fit a few pages of Core's answer, so a longer answer is not complete. */
const MAX_DELIVERY_PAGES = 5;

type DeliveryStateRequest = typeof OutboxDeliveryStateRequestSchema.Type;
type DeliveryStateCall = (
  request: DeliveryStateRequest,
) => Effect.Effect<CallOutcome<typeof OutboxDeliveryStateResponseSchema.Type>>;

const requestFor = Schema.decodeUnknownOption(OutboxDeliveryStateRequestSchema);

const collect = (
  call: DeliveryStateCall,
  request: DeliveryStateRequest,
  collected: readonly OutboxDeliveryFact[],
  pagesLeft: number,
): Effect.Effect<Option.Option<readonly OutboxDeliveryFact[]>> =>
  call(request).pipe(
    Effect.flatMap((outcome) =>
      Option.match(callAnswer(outcome), {
        onNone: () => Effect.succeed(Option.none()),
        onSome: ({ deliveries, nextCursor }) => {
          const facts = [...collected, ...deliveries];
          if (nextCursor === undefined) {
            return Effect.succeed(Option.some(facts));
          }
          return pagesLeft <= 1
            ? Effect.succeed(Option.none())
            : collect(call, { ...request, cursor: nextCursor }, facts, pagesLeft - 1);
        },
      }),
    ),
  );

/** Core's deliveries of one chunk of intents, or `None` when Core did not answer them all. */
const chunkFactsOf = (call: DeliveryStateCall, intentIds: readonly string[]) =>
  Option.match(requestFor({ subjectResourceIds: intentIds, subjectResourceType: MESSAGE_INTENT_SUBJECT_TYPE }), {
    onNone: () => Effect.succeed(Option.none<readonly OutboxDeliveryFact[]>()),
    onSome: (request) => collect(call, request, [], MAX_DELIVERY_PAGES),
  });

/** Core's deliveries of the given intents, asked in chunks Core accepts, or `None` when Core did not answer them all. */
export const coreDeliveryFactsOf = Effect.fn('Communications.coreDeliveryFactsOf')(function* coreDeliveryFactsOf(
  call: DeliveryStateCall,
  intentIds: readonly string[],
) {
  const answers = yield* Effect.forEach(
    EffectArray.chunksOf([...new Set(intentIds)], OUTBOX_DELIVERY_STATE_MAX_SUBJECTS),
    (chunk) => chunkFactsOf(call, chunk),
    { concurrency: 1 },
  );
  return Option.map(Option.all(answers), (chunks): readonly OutboxDeliveryFact[] => chunks.flat());
});

/** A filtered backlog that cannot say which messages are stuck in Core would hide them: the list is unavailable instead. */
export const backlogUnavailable = () =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'The message backlog is temporarily unavailable',
  });

/** Only an IN_PROGRESS message can need reevaluation because of Core, so only these filters depend on Core's facts. */
export const attentionDependsOnCore = (attention: readonly MessageAttention[] | undefined): boolean =>
  attention !== undefined && attention.some((value) => value === 'IN_PROGRESS' || value === 'NEEDS_REEVALUATION');

/** What Core already answered during one list request: the intents it was asked about, and its deliveries of them. */
export interface KnownCoreFacts {
  readonly asked: ReadonlySet<string>;
  readonly facts: readonly OutboxDeliveryFact[];
}
export const NO_KNOWN_CORE_FACTS: KnownCoreFacts = { asked: new Set(), facts: [] };
export const withKnown = (known: KnownCoreFacts, more: KnownCoreFacts): KnownCoreFacts => ({
  asked: new Set([...known.asked, ...more.asked]),
  facts: [...known.facts, ...more.facts],
});

/**
 * One scanned page of the backlog with Core's word on it (#1660, #1672): Core is asked only about the page's messages still in
 * progress, and such a message whose delivery is stuck at `now` needs reevaluation, as its item will say. A page Core cannot
 * answer for fails: a backlog filtered on what Core does must not hide or misplace a message. What Core answered comes back too,
 * so the page's items show exactly the facts they were filtered on.
 */
export const settleWithCore = Effect.fn('Communications.settleBacklogPageWithCore')(function* settleWithCore(
  call: DeliveryStateCall,
  page: ScannedPage,
  now: DateTime.Utc,
) {
  const inProgress = page.rows.flatMap(({ projected }) =>
    projected.kind === 'message' && projected.item.headline.attention === 'IN_PROGRESS'
      ? [projected.item.intentId]
      : [],
  );
  if (inProgress.length === 0) {
    return { known: NO_KNOWN_CORE_FACTS, page };
  }
  const facts = yield* coreDeliveryFactsOf(call, inProgress);
  if (Option.isNone(facts)) {
    return yield* backlogUnavailable();
  }
  const known: KnownCoreFacts = { asked: new Set(inProgress), facts: facts.value };
  const stuck = new Set(
    facts.value.flatMap((fact) => (isStuckCoreDelivery(fact, now) ? [String(fact.subjectResourceId)] : [])),
  );
  const settled: ScannedPage = {
    more: page.more,
    rows: page.rows.map((row) => {
      if (row.projected.kind === 'request') {
        return row;
      }
      const { item } = row.projected;
      const attention = attentionWithCore(item.headline.attention, stuck.has(item.intentId));
      return attention === item.headline.attention
        ? row
        : {
            ...row,
            projected: { item: { ...item, headline: { ...item.headline, attention } }, kind: 'message' as const },
          };
    }),
  };
  return { known, page: settled };
});

/**
 * The page's items with Core's deliveries of their messages (#1660, #1672). Core is asked only about the intents it was not
 * already asked about during this request, so an item shows the very facts its page was filtered on, never a second answer that
 * could disagree with them. An item whose facts Core could not give is returned without them.
 */
export const decorateWithCore = Effect.fn('Communications.decorateHistoryWithCore')(function* decorateWithCore(
  call: DeliveryStateCall,
  items: readonly MessageHistoryItem[],
  known: KnownCoreFacts,
  now: DateTime.Utc,
) {
  const rest = items.flatMap(({ intentId }) => (known.asked.has(intentId) ? [] : [intentId]));
  const answered = Option.match(yield* coreDeliveryFactsOf(call, rest), {
    onNone: () => known,
    onSome: (facts) => withKnown(known, { asked: new Set(rest), facts }),
  });
  return items.map((item) =>
    answered.asked.has(item.intentId) ? withCoreDeliveries(item, answered.facts, now) : item,
  );
});

/** A transaction Core could not run is an unavailable history, as a failed owner query is. */
export const historyUnavailable = (cause?: unknown) => {
  const failure = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'The message history is temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};
