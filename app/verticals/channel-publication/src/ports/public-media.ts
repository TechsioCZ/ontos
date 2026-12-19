import { Context, Effect, Layer, Schema } from 'effect';

import { PublicHttpsUrlSchema } from '../domain/identifiers.ts';
import { offerFactOutcome } from './offer-fact.ts';
import type { OfferFactRequest } from './offer-fact.ts';
import { capabilityMissing } from './outcomes.ts';

/*
 * The public image of one offer, as the owner grants it for publication in one selling scope (#1722, #1731). The
 * address is a public, credential-free, canonical https URL (`PublicHttpsUrlSchema`); anything else does not decode.
 */

/** The main image, and the further published images of the same Selection in the owner's order. */
const PublicImageSchema = Schema.Struct({
  additionalUrls: Schema.optionalKey(Schema.Array(PublicHttpsUrlSchema).check(Schema.isMaxLength(10))),
  url: PublicHttpsUrlSchema,
});
const PublicImageOutcomeSchema = offerFactOutcome(PublicImageSchema);
type PublicImageOutcome = typeof PublicImageOutcomeSchema.Type;

export class PublicMediaPort extends Context.Service<
  PublicMediaPort,
  {
    /** The public image address the owner grants for publication of this request. */
    readonly publicImage: (request: OfferFactRequest) => Effect.Effect<PublicImageOutcome>;
  }
>()('@app/channel-publication/ports/public-media/PublicMediaPort') {}

export const PublicMediaPortUnavailable = Layer.succeed(PublicMediaPort, {
  publicImage: () => Effect.succeed(capabilityMissing('PublicMediaPort.publicImage')),
});
