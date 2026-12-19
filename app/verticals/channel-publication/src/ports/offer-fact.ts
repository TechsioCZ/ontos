import { Effect, Schema } from 'effect';

import { SellingScopeSchema } from '../domain/context.ts';
import { canonicalKey } from '../domain/identifiers.ts';
import { OfferSelectionSchema, itemIdentityKey } from '../domain/items.ts';
import { ownerOutcome } from './outcomes.ts';
import type { Unverifiable } from './outcomes.ts';

/*
 * The question every offer-fact port asks and the echo every usable answer carries (#1722, #1731). An owner is asked
 * about one exact Catalog Selection with its Quantity and Unit, in one selling scope: the application, the Channel and
 * the commercial scope. It answers with the request it answered, so a price for a different Channel, Market, selling
 * legal entity, quantity, unit or package meaning is found out here and never published as the target's offer.
 */

export const OfferFactRequestSchema = Schema.Struct({
  scope: SellingScopeSchema,
  selection: OfferSelectionSchema,
});
export type OfferFactRequest = typeof OfferFactRequestSchema.Type;

/** Every part of a request that changes what an answer means, in one canonical key. */
export const offerFactKey = ({ scope, selection }: OfferFactRequest): string =>
  canonicalKey(
    scope.application.storefrontApplicationId,
    scope.application.storefrontAppId,
    scope.channel,
    scope.commercial.sellingLegalEntityId,
    scope.commercial.marketId,
    scope.commercial.currency,
    itemIdentityKey({ _tag: 'OfferItem', selection }),
    // No part of the identity, but part of the question: the owner answers for the definition it was asked about.
    selection.configurationRevisionId ?? '',
  );

/** A usable fact together with the request the owner says it answered. */
export const offerFactOutcome = <A extends Schema.Top>(fact: A) =>
  ownerOutcome(Schema.Struct({ answeredFor: OfferFactRequestSchema, fact }));

const isAnsweredFor = Schema.is(
  Schema.TaggedStruct('Usable', { value: Schema.Struct({ answeredFor: OfferFactRequestSchema }) }),
);

/**
 * What a builder may use of an owner's answer. A usable answer for another request is never the asked-for fact: it
 * becomes `Unverifiable` with `OWNER_CONFLICT`, which stops the output like any unverifiable mandatory fact. `Absent`
 * and a refusal carry no fact and pass through unchanged.
 */
export const acceptOfferFact = <Outcome extends { readonly _tag: string }>(
  request: OfferFactRequest,
  outcome: Outcome,
): Outcome | Unverifiable =>
  isAnsweredFor(outcome) && offerFactKey(outcome.value.answeredFor) !== offerFactKey(request)
    ? {
        _tag: 'Unverifiable',
        detail: 'the owner answered for another selling scope, selection, quantity or unit than asked',
        reason: 'OWNER_CONFLICT',
      }
    : outcome;

/**
 * The one way a builder asks an owner an offer-fact question: the port, the method and the request. The answer is always
 * checked with `acceptOfferFact` before the builder sees it, so no call site can forget the echo check, and no builder
 * holds a port method it could call without it (a guard test refuses a direct call of these methods outside the ports).
 */
export const askOfferFact = <Method extends string, Outcome extends { readonly _tag: string }>(
  port: Readonly<Record<Method, (request: OfferFactRequest) => Effect.Effect<Outcome>>>,
  method: Method,
  request: OfferFactRequest,
): Effect.Effect<Outcome | Unverifiable> =>
  port[method](request).pipe(Effect.map((outcome) => acceptOfferFact(request, outcome)));
