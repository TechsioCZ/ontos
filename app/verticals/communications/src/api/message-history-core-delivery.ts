import { ReadHandlerUnavailable } from '@app/core-runtime';
import { callAnswer } from '@app/core-runtime/sdk';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { OutboxDeliveryStateRequestSchema } from '@app/core-runtime/sdk/core';
import type { OutboxDeliveryFact, OutboxDeliveryStateResponseSchema } from '@app/core-runtime/sdk/core';
import { Effect, Option, Schema } from 'effect';

import { MESSAGE_INTENT_SUBJECT_TYPE } from '../history/core-delivery-facts.ts';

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

/** A transaction Core could not run is an unavailable history, as a failed owner query is. */
export const historyUnavailable = (cause: unknown) => {
  const failure = new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'The message history is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};
