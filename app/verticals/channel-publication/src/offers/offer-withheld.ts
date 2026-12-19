import { Schema } from 'effect';

import { OwnerEvidenceSchema } from '../ports/outcomes.ts';
import { OfferExclusionSchema } from './exclusion.ts';
import { OfferIdentitySchema } from './external-id.ts';
import { OutputStopped } from './output-stopped.ts';

/**
 * One offer is confirmed not to be exported in this target. Its identity is kept, so the change report can say why, and
 * its public address where it is known, so a listed offer at the same address is not published under an ambiguous link.
 * `addressStop` says the address was asked for and the owner cannot tell it: the stop this would be for a listed offer.
 */
export class OfferWithheld extends Schema.TaggedError<OfferWithheld>()('OfferWithheld', {
  address: Schema.optionalKey(Schema.String),
  addressStop: Schema.optionalKey(OutputStopped),
  evidence: Schema.Array(OwnerEvidenceSchema),
  exclusion: OfferExclusionSchema,
  identity: OfferIdentitySchema,
}) {}
