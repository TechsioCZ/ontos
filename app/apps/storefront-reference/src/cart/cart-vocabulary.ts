import { Schema } from 'effect';

/** The capability of an owner whose answer was missing. */
export const OwnerCapabilitySchema = Schema.Literals(['ASSORTMENT', 'AVAILABILITY', 'CART', 'PRICING', 'TAX']);
export type OwnerCapability = typeof OwnerCapabilitySchema.Type;

/**
 * Why an owner refused a first or a later change. `NOT_ACCEPTED` is a refusal whose reason the API does not state: no
 * reason is made up for it. `VOUCHER_NOT_ACCEPTED` is the one answer to a typed Voucher Code the owner does not take for its
 * target, whatever the reason: it says nothing of whether the code exists.
 */
export const RejectionReasonSchema = Schema.Literals([
  'NOT_ACCEPTED',
  'NOT_AVAILABLE',
  'NOT_IN_ASSORTMENT',
  'NO_PRICE',
  'QUANTITY_NORMALIZATION_REQUIRED',
  'QUANTITY_NOT_PERMITTED',
  'UNVERIFIABLE',
  'VOUCHER_BASIS_MISSING',
  'VOUCHER_NOT_ACCEPTED',
]);
export type RejectionReason = typeof RejectionReasonSchema.Type;
