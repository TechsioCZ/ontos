import { Schema } from 'effect';

/**
 * Why the Promotion owner knowingly refused a held Voucher choice. Never an outage: the owner answered. The owner's
 * 422 INVALID_CONTEXT is not among them: it says the request does not match the trusted purchase scope, which is a
 * caller or context error and not a verdict on the Voucher, so it is never read as one (#1957).
 */
export const PricingPromotionVoucherRejectionCodeSchema = Schema.Literals([
  'UNKNOWN_CODE',
  'INACTIVE_PROMOTION',
  'INELIGIBLE_CONTEXT',
  'MALFORMED_CHOICE',
  'INELIGIBLE_CHOICE',
]);

/**
 * Pricing's own refusal to carry a Voucher choice on this path (#1957). ADR-0035's 19 December amendment reviewed the
 * Pricing to Promotion display pair on the premise that it supplies no Voucher choice, so a candidate that holds one is
 * refused on the display pair before any owner call. The purchase-purpose Read under the Storefront workload is the path
 * that carries a choice (for a Guest, or for a signed-in holder Pricing itself admitted); the #1808 and #894 sign-off
 * concerns the display pair only. It is not an owner answer.
 */
export const PRICING_VOUCHER_CHOICES_NOT_ADMITTED = 'CHOICES_NOT_ADMITTED' as const;

/**
 * The monetary basis a Voucher needs is not stated by any owner (no GROSS publisher, no B2B agreements, or Pricing's own
 * pre-Promotion values do not cover the purchase). It is a known, non-retryable gap: never an outage and never the
 * absence of an offer, so it is its own class and not PRICING_INDETERMINATE (#1957, #1808).
 */
export const PRICING_PROMOTION_BASIS_MISSING = 'BASIS_MISSING' as const;

/** Every class a known Promotion refusal can carry: the owner's own, Pricing's refusal to ask, or the missing basis. */
export const PricingPromotionRejectionClassCodeSchema = Schema.Union([
  PricingPromotionVoucherRejectionCodeSchema,
  Schema.Literal(PRICING_VOUCHER_CHOICES_NOT_ADMITTED),
  Schema.Literal(PRICING_PROMOTION_BASIS_MISSING),
]);

/** What a Pricing read retains of a known rejection, additively beside the frozen customer outcome. */
export const PricingPromotionRejectionSchema = Schema.Struct({
  reasonCode: PricingPromotionRejectionClassCodeSchema,
  retryable: Schema.Literal(false),
});
export type PricingPromotionRejection = typeof PricingPromotionRejectionSchema.Type;

/**
 * The Promotion owner answered that a Voucher the candidate holds is not usable for it (#1957), or Pricing
 * refused to ask for one. The held choice stays the customer's; this is a known invalidity, not an
 * unverifiable one, and a retry changes nothing until the choice is corrected or removed.
 */
export class PricingPromotionVoucherRejected extends Schema.TaggedError<PricingPromotionVoucherRejected>()(
  'PricingPromotionVoucherRejected',
  { reason: Schema.String, reasonCode: PricingPromotionRejectionClassCodeSchema, retryable: Schema.Literal(false) },
) {}
