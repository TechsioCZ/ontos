import { Context, Effect, Layer, Schema } from 'effect';

import { OfferCurrencySchema } from '../domain/identifiers.ts';
import { offerFactOutcome } from './offer-fact.ts';
import type { OfferFactRequest } from './offer-fact.ts';
import { capabilityMissing } from './outcomes.ts';

/*
 * The public price of one offer as its owner states it for the exact selection, quantity and selling scope (#1722,
 * #1731). An `Unverifiable` answer is never turned into a value: no guessed price and no VAT calculated here.
 */

const decimal = Schema.String.check(Schema.isPattern(/^\d{1,12}(?:\.\d{1,4})?$/u));

/**
 * A reduction the price owner establishes: the merchant declared it, and `referenceAmount` is the lowest amount with
 * Tax charged to everybody for the same offer in the 30 days before `startedAt`, higher than the current one.
 */
export const PublicPriceReductionSchema = Schema.Struct({
  referenceAmount: decimal,
  startedAt: Schema.DateTimeUtcFromString,
  /** When the price was stated, which dates the reduction for a recipient that shows only a recent one. */
  statedAt: Schema.DateTimeUtcFromString,
});

const PublicPriceSchema = Schema.Struct({
  currency: OfferCurrencySchema,
  grossAmount: decimal,
  reduction: Schema.optionalKey(PublicPriceReductionSchema),
  vatRatePercent: Schema.optionalKey(decimal),
});
const PublicPriceOutcomeSchema = offerFactOutcome(PublicPriceSchema);
type PublicPriceOutcome = typeof PublicPriceOutcomeSchema.Type;

export class PublicPricePort extends Context.Service<
  PublicPricePort,
  {
    /**
     * The VAT-inclusive public price of exactly the selection's quantity and unit in the selling scope. The quantity is
     * the selection's own, so a request cannot ask for two. Channel Publication never derives the price.
     */
    readonly publicPrice: (request: OfferFactRequest) => Effect.Effect<PublicPriceOutcome>;
  }
>()('@app/channel-publication/ports/public-price/PublicPricePort') {}

export const PublicPricePortUnavailable = Layer.succeed(PublicPricePort, {
  publicPrice: () => Effect.succeed(capabilityMissing('PublicPricePort.publicPrice')),
});
