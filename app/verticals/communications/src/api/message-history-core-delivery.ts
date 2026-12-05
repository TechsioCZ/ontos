import { ReadHandlerUnavailable } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { OUTBOX_DELIVERY_STATE_MAX_PAGE_SIZE, OutboxDeliveryStateRequestSchema } from '@app/core-runtime/sdk/core';
import type { OutboxDeliveryFact, OutboxDeliveryStateResponseSchema } from '@app/core-runtime/sdk/core';
import { DateTime, Effect, Option, Schema } from 'effect';

import {
  CORE_DELIVERY_STALLED_AFTER,
  MESSAGE_INTENT_SUBJECT_TYPE,
  isStuckCoreDelivery,
} from '../history/core-delivery-facts.ts';

/**
 * How both history Reads ask Core what its Outbox is doing with the messages they return (#1660, #1672): one published Core
 * Read (`coreOperations.outboxDeliveryState`), called with no transaction open, for the intents of the page only. Core binds
 * this module itself, so the answer holds only Communications' own deliveries of its own intents in the caller's Tenant.
 *
 * Any answer other than a complete one is `None`: the history is returned without Core facts and keeps saying
 * `INSPECT_CORE_DELIVERY`, never a partial picture that could hide a dead delivery.
 */

/** A page names at most 50 intents; their deliveries fit a few pages of Core's answer, so a longer answer is not complete. */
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

/** Core's deliveries of the given intents, or `None` when Core did not answer them all. */
export const coreDeliveryFactsOf = Effect.fn('Communications.coreDeliveryFactsOf')(function* coreDeliveryFactsOf(
  call: DeliveryStateCall,
  intentIds: readonly string[],
) {
  if (intentIds.length === 0) {
    return Option.some<readonly OutboxDeliveryFact[]>([]);
  }
  const request = requestFor({ subjectResourceIds: intentIds, subjectResourceType: MESSAGE_INTENT_SUBJECT_TYPE });
  return Option.isNone(request) ? Option.none() : yield* collect(call, request.value, [], MAX_DELIVERY_PAGES);
});

/**
 * The backlog of this module's stuck deliveries, read before a filtered list so the list filters on the same `attention` its
 * items show: every dead or released delivery, and every unfinished one older than `CORE_DELIVERY_STALLED_AFTER`. Core
 * answers oldest first, so the unfinished ones are read only until the first delivery young enough to still be retried.
 */
const MAX_BACKLOG_PAGES = 10;

/** One state set of the backlog, page by page, until `enough` says the rest cannot matter. `None` when the pages ran out. */
const backlogOf = (
  call: DeliveryStateCall,
  request: DeliveryStateRequest,
  enough: (last: OutboxDeliveryFact) => boolean,
): Effect.Effect<Option.Option<readonly OutboxDeliveryFact[]>> => {
  const step = (
    current: DeliveryStateRequest,
    collected: readonly OutboxDeliveryFact[],
    pagesLeft: number,
  ): Effect.Effect<Option.Option<readonly OutboxDeliveryFact[]>> =>
    call(current).pipe(
      Effect.flatMap((outcome) =>
        Option.match(callAnswer(outcome), {
          onNone: () => Effect.succeed(Option.none()),
          onSome: ({ deliveries, nextCursor }) => {
            const facts = [...collected, ...deliveries];
            const last = deliveries.at(-1);
            if (nextCursor === undefined || (last !== undefined && enough(last))) {
              return Effect.succeed(Option.some(facts));
            }
            return pagesLeft <= 1
              ? Effect.succeed(Option.none())
              : step({ ...current, cursor: nextCursor }, facts, pagesLeft - 1);
          },
        }),
      ),
    );
  return step(request, [], MAX_BACKLOG_PAGES);
};

/** The intents whose delivery is stuck in Core at `now`, or `None` when Core did not answer the whole backlog. */
export const coreStuckIntentsOf = Effect.fn('Communications.coreStuckIntentsOf')(function* coreStuckIntentsOf(
  call: DeliveryStateCall,
  now: DateTime.Utc,
) {
  const base = { limit: OUTBOX_DELIVERY_STATE_MAX_PAGE_SIZE, subjectResourceType: MESSAGE_INTENT_SUBJECT_TYPE };
  const final = requestFor({ ...base, states: ['DEAD', 'RELEASED'] });
  const unfinished = requestFor({ ...base, states: ['WAITING', 'DEFERRED', 'IN_PROGRESS'] });
  if (Option.isNone(final) || Option.isNone(unfinished)) {
    return Option.none<ReadonlySet<string>>();
  }
  const youngest = DateTime.subtractDuration(now, CORE_DELIVERY_STALLED_AFTER);
  const answers = yield* Effect.all(
    [
      backlogOf(call, final.value, () => false),
      backlogOf(call, unfinished.value, (last) => DateTime.isGreaterThan(last.enqueuedAt, youngest)),
    ],
    { concurrency: 1 },
  );
  return Option.all(answers).pipe(
    Option.map(
      ([dead, waiting]): ReadonlySet<string> =>
        new Set(
          [...dead, ...waiting].flatMap((fact) =>
            isStuckCoreDelivery(fact, now) ? [String(fact.subjectResourceId)] : [],
          ),
        ),
    ),
  );
});

/** A filtered backlog that cannot say which messages are stuck in Core would hide them: the list is unavailable instead. */
export const backlogUnavailable = () =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'The message backlog is temporarily unavailable',
  });

/** A transaction Core could not run is an unavailable history, as a failed owner query is. */
export const historyUnavailable = (cause: unknown) => {
  const failure = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'The message history is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};
