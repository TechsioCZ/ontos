import { Schema } from 'effect';

/** The Promotion owner no longer holds the presented material as Current. */
export class PricingPromotionOwnerEvidenceChanged extends Schema.TaggedError<PricingPromotionOwnerEvidenceChanged>()(
  'PricingPromotionOwnerEvidenceChanged',
  { reason: Schema.String, retryable: Schema.Literal(true) },
) {}
