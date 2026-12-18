import { Context, Effect, Layer, Schema } from 'effect';

import { offerFactOutcome } from './offer-fact.ts';
import type { OfferFactRequest } from './offer-fact.ts';
import { capabilityMissing } from './outcomes.ts';

/*
 * The public dispatch time of one offer as its owner states it for the exact selection and selling scope (#1722,
 * #1731). An `Unverifiable` answer is never turned into a value: no guessed dispatch time.
 */

const DispatchSchema = Schema.Struct({
  dispatchDays: Schema.Int.check(Schema.isBetween({ maximum: 365, minimum: 0 })),
});
const DispatchOutcomeSchema = offerFactOutcome(DispatchSchema);
type DispatchOutcome = typeof DispatchOutcomeSchema.Type;

export class DispatchPort extends Context.Service<
  DispatchPort,
  {
    /** The public dispatch time the owner states for this request. Absent evidence is not a default of zero. */
    readonly dispatch: (request: OfferFactRequest) => Effect.Effect<DispatchOutcome>;
  }
>()('@app/channel-publication/ports/dispatch/DispatchPort') {}

export const DispatchPortUnavailable = Layer.succeed(DispatchPort, {
  dispatch: () => Effect.succeed(capabilityMissing('DispatchPort.dispatch')),
});
