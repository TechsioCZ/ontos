import { Context, Effect, Layer, Schema } from 'effect';

import type { LanguageTag } from '../domain/identifiers.ts';
import type { OfferFactRequest } from './offer-fact.ts';
import { capabilityMissing, ownerOutcome } from './outcomes.ts';

/*
 * The description one Storefront Application has approved for one offer (#1730): text its owner published for exactly
 * this application, language and Variant, for use in product feeds. It is wording, never a fact: the name, brand,
 * identifiers and parameters stay the Catalog's. `Absent` means the application approved none.
 */

const OfferTextOutcomeSchema = ownerOutcome(Schema.Struct({ text: Schema.String.check(Schema.isNonEmpty()) }));
export type OfferTextOutcome = typeof OfferTextOutcomeSchema.Type;

export class OfferTextPort extends Context.Service<
  OfferTextPort,
  {
    /** The text approved for the application of the request, in exactly the language asked. */
    readonly approvedText: (request: OfferFactRequest, language: LanguageTag) => Effect.Effect<OfferTextOutcome>;
  }
>()('@app/channel-publication/ports/offer-text/OfferTextPort') {}

export const OfferTextPortUnavailable = Layer.succeed(OfferTextPort, {
  approvedText: () => Effect.succeed(capabilityMissing('OfferTextPort.approvedText')),
});
