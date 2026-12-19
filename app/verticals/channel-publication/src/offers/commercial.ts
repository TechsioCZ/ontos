import { Effect, Predicate, Schema } from 'effect';

import type { OfferQuantitySchema } from '../domain/items.ts';
import { AvailabilityPort } from '../ports/availability.ts';
import { DispatchPort } from '../ports/dispatch.ts';
import { MinimumQuantityPort } from '../ports/minimum-quantity.ts';
import { askOfferFact } from '../ports/offer-fact.ts';
import type { OfferFactRequest } from '../ports/offer-fact.ts';
import type { OwnerEvidence } from '../ports/outcomes.ts';
import { PublicPricePort } from '../ports/public-price.ts';
import type { PublicPriceReductionSchema } from '../ports/public-price.ts';
import { OutputStopped } from './output-stopped.ts';
import { resolveOfferFact, settled, withhold } from './projection.ts';

/*
 * The commercial meaning of one exact offer (#1731). Every value is an owner's statement for the same Selection, the same
 * Quantity and Unit and the same selling scope: the answer has to echo the request it answered, so the answer for another
 * Variant, pack, quantity, Channel, Market or selling legal entity is found out and stops the output instead of pricing
 * another offer. Nothing is calculated here. There is no tax, no currency conversion, no discount, no division of a price
 * by a quantity and no fallback minimum of one; an `INDETERMINATE` or missing availability is neither in nor out of stock.
 *
 * A reduced price is published only as the price port states one: a reduction the merchant declared, with the reference
 * price Tax computed. Nothing here compares an earlier feed or price. Availability and dispatch time are two facts: an
 * available offer is never turned into a dispatch time.
 */

type OfferQuantity = typeof OfferQuantitySchema.Type;
type PublicPriceReduction = typeof PublicPriceReductionSchema.Type;

/** The owner's smallest Quantity a public customer may buy of the Selection; it becomes the basis of the offer. */
export const readMinimumQuantity = Effect.fn('Commercial.readMinimumQuantity')(function* readMinimum(
  request: OfferFactRequest,
) {
  const port = yield* MinimumQuantityPort;
  const outcome = yield* askOfferFact(port, 'minimumQuantity', request);
  return yield* resolveOfferFact('MINIMUM_QUANTITY', outcome, request.selection);
});

export interface CommercialFacts {
  readonly availability: 'AVAILABLE' | 'UNAVAILABLE';
  /** Whole days until dispatch, only as the dispatch owner states them. */
  readonly dispatchDays: number | undefined;
  /** The VAT-inclusive public price of exactly `quantity`, as the owner states it. Never rounded, divided or derived. */
  readonly grossAmount: string;
  readonly quantity: OfferQuantity;
  /** The declared reduction the price owner establishes for this price, if any. */
  readonly reduction?: PublicPriceReduction;
}

export interface Priced {
  readonly evidence: readonly OwnerEvidence[];
  readonly facts: CommercialFacts;
}

/** How a recipient's file uses the dispatch time: it has to carry it, may carry it, or has no place for it. */
export const DispatchNeedSchema = Schema.Literals(['NONE', 'REQUIRED', 'TOLERANT']);
export type DispatchNeed = typeof DispatchNeedSchema.Type;

/** A price of zero is no public price. The one definition, shared with the eligibility judgement. */
export const isZero = (amount: string): boolean => /^0*(?:\.0*)?$/u.test(amount);

/** Price, availability and dispatch of the offer at its (minimum) Quantity, all asked for the same request. */
export const readCommercialFacts = Effect.fn('Commercial.readCommercialFacts')(function* readCommercial(
  request: OfferFactRequest,
  dispatchNeed: DispatchNeed,
) {
  const [price, availability, dispatch] = yield* Effect.all([PublicPricePort, AvailabilityPort, DispatchPort], {
    concurrency: 3,
  });
  const [priced, available, dispatched] = yield* Effect.all(
    [
      askOfferFact(price, 'publicPrice', request),
      askOfferFact(availability, 'availability', request),
      dispatchNeed === 'NONE' ? Effect.undefined : askOfferFact(dispatch, 'dispatch', request),
    ],
    { concurrency: 3 },
  );
  const { selection } = request;
  // An optional dispatch time of a format that has a place for it: an owner that cannot tell leaves the field out.
  const dispatchAnswer =
    dispatchNeed === 'TOLERANT' && Predicate.isTagged(dispatched, 'Unverifiable') ? undefined : dispatched;
  // Every fact is read before the first confirmed absence decides: an outage of any of them still stops the output.
  const [amount, state, days] = yield* Effect.all(
    [
      settled(resolveOfferFact('PRICE', priced, selection)),
      settled(resolveOfferFact('AVAILABILITY', available, selection)),
      dispatchAnswer === undefined
        ? Effect.undefined
        : settled(resolveOfferFact('DISPATCH', dispatchAnswer, selection)),
    ],
    { concurrency: 3 },
  );
  if (Predicate.isTagged(amount, 'OfferWithheld')) {
    return yield* amount;
  }
  if (Predicate.isTagged(state, 'OfferWithheld')) {
    return yield* state;
  }
  if (amount.value.currency !== request.scope.commercial.currency) {
    return yield* new OutputStopped({
      cause: "PRICE: the owner stated a price in another currency than the target's",
      reason: 'MANDATORY_FACT_UNVERIFIABLE',
    });
  }
  if (state.value.state === 'INDETERMINATE') {
    return yield* new OutputStopped({
      cause: 'AVAILABILITY: the owner cannot tell; it is neither available nor unavailable',
      reason: 'MANDATORY_FACT_UNVERIFIABLE',
    });
  }
  if (isZero(amount.value.grossAmount)) {
    return yield* withhold(selection, [amount.evidence], {
      _tag: 'FormatRefused',
      detail: 'the owner states a price of zero; a zero price is no public price',
      reason: 'PRICE_NOT_POSITIVE',
    });
  }
  const evidence = [amount.evidence, state.evidence];
  if (days !== undefined && Predicate.isTagged(days, 'OfferWithheld') && dispatchNeed === 'REQUIRED') {
    return yield* withhold(selection, [...evidence, ...days.evidence], days.exclusion);
  }
  const stated = days === undefined || Predicate.isTagged(days, 'OfferWithheld') ? undefined : days;
  return {
    evidence: stated === undefined ? evidence : [...evidence, stated.evidence],
    facts: {
      availability: state.value.state,
      dispatchDays: stated?.value.dispatchDays,
      grossAmount: amount.value.grossAmount,
      quantity: selection.quantity,
      ...(amount.value.reduction === undefined ? undefined : { reduction: amount.value.reduction }),
    },
  } satisfies Priced;
});
