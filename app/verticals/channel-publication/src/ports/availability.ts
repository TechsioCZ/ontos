import { Context, Effect, Layer, Schema } from 'effect';

import { capabilityMissing } from './outcomes.ts';
import { offerFactOutcome } from './offer-fact.ts';
import type { OfferFactRequest } from './offer-fact.ts';

/*
 * The availability of one offer as its owner states it (#1722, #1731). The states are the owner's own: an offer is
 * available, unavailable, or the owner cannot tell. Channel Publication invents no other state, so there is no backorder
 * or on-request promise, and an indeterminate answer is never turned into in or out of stock.
 */

const AvailabilitySchema = Schema.Struct({
  state: Schema.Literals(['AVAILABLE', 'UNAVAILABLE', 'INDETERMINATE']),
});
const AvailabilityOutcomeSchema = offerFactOutcome(AvailabilitySchema);
type AvailabilityOutcome = typeof AvailabilityOutcomeSchema.Type;

export class AvailabilityPort extends Context.Service<
  AvailabilityPort,
  {
    /**
     * Usable `INDETERMINATE` is the owner's statement that it cannot tell: it proves neither available nor unavailable,
     * so a builder treats it like an unverifiable mandatory fact. An outage is `Unverifiable`, not a state.
     */
    readonly availability: (request: OfferFactRequest) => Effect.Effect<AvailabilityOutcome>;
  }
>()('@app/channel-publication/ports/availability/AvailabilityPort') {}

export const AvailabilityPortUnavailable = Layer.succeed(AvailabilityPort, {
  availability: () => Effect.succeed(capabilityMissing('AvailabilityPort.availability')),
});
