import { Context, Effect, Layer } from 'effect';

import { OfferQuantitySchema } from '../domain/items.ts';
import { offerFactOutcome } from './offer-fact.ts';
import type { OfferFactRequest } from './offer-fact.ts';
import { capabilityMissing } from './outcomes.ts';

/*
 * The smallest Quantity an owner lets a public customer buy of one offer (#1722, #1731), asked for the exact selection
 * and selling scope. An `Unverifiable` answer is never turned into a minimum of one.
 */

const MinimumQuantityOutcomeSchema = offerFactOutcome(OfferQuantitySchema);
type MinimumQuantityOutcome = typeof MinimumQuantityOutcomeSchema.Type;

export class MinimumQuantityPort extends Context.Service<
  MinimumQuantityPort,
  {
    /** The smallest Quantity, with its Unit, that a public customer may buy of this selection in this selling scope. */
    readonly minimumQuantity: (request: OfferFactRequest) => Effect.Effect<MinimumQuantityOutcome>;
  }
>()('@app/channel-publication/ports/minimum-quantity/MinimumQuantityPort') {}

export const MinimumQuantityPortUnavailable = Layer.succeed(MinimumQuantityPort, {
  minimumQuantity: () => Effect.succeed(capabilityMissing('MinimumQuantityPort.minimumQuantity')),
});
