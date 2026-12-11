import { Schema } from 'effect';

import { PromotionIdSchema } from '../resources/promotion.ts';
import { VoucherIdSchema } from '../resources/voucher.ts';

/**
 * The staff-visible state of a Promotion: draft, published, or the last lifecycle fact recorded for it (disabled,
 * ended, retired).
 */
export const PromotionStaffStateSchema = Schema.Literals(['draft', 'published', 'disabled', 'ended', 'retired']);
export type PromotionStaffState = typeof PromotionStaffStateSchema.Type;

/**
 * One Promotion as its governed staff detail read opens it: its display name, its staff-visible state, the company
 * it sells in and its technical version. OntOS Search indexes exactly these facts.
 */
export const PromotionStaffRecordSchema = Schema.Struct({
  name: Schema.String,
  promotionId: PromotionIdSchema,
  state: PromotionStaffStateSchema,
  version: Schema.Int,
});
export type PromotionStaffRecord = typeof PromotionStaffRecordSchema.Type;

/**
 * One Voucher as its governed staff detail read opens it: its code, whether it is disabled, and the Promotion it
 * redeems (with that Promotion's display name). OntOS Search indexes exactly these facts.
 */
export const VoucherStaffRecordSchema = Schema.Struct({
  code: Schema.String,
  disabled: Schema.Boolean,
  promotionId: PromotionIdSchema,
  promotionName: Schema.String,
  voucherId: VoucherIdSchema,
});
export type VoucherStaffRecord = typeof VoucherStaffRecordSchema.Type;
