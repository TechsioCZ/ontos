import { PricingPurchasingContextSchema } from '@app/pricing-contracts/pricing-decision';
import { PricingCommercialScopeSchema } from '@app/pricing-contracts/domain/pricing-commercial-scope';
import { Schema } from 'effect';

import { PromotionOccurrenceSchema } from '../resources/promotion.ts';
import { VoucherChoicesSchema } from '../resources/voucher.ts';

/**
 * The buyer's purchase as Promotion evaluates it, and the handle of an issued proof. Both are part of
 * Promotion's published verify Read, so a consumer states them without Promotion's implementation.
 */
export const PromotionTenantIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('PromotionTenantId'),
  Schema.decodeTo(Schema.String),
);
const nonEmptyText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300), Schema.isTrimmed());
export const PromotionPurchaseRefSchema = nonEmptyText.pipe(
  Schema.brand('PromotionPurchaseRef'),
  Schema.decodeTo(Schema.String),
);
export const PromotionPurchaseSchema = Schema.Struct({
  commercialScope: PricingCommercialScopeSchema,
  currencyCode: Schema.Literal('CZK'),
  occurrences: Schema.Array(PromotionOccurrenceSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(500),
    Schema.makeFilter((lines) =>
      new Set(lines.map((line) => line.occurrenceId)).size === lines.length
        ? undefined
        : 'Original occurrence identities must be distinct',
    ),
  ),
  purchaseRef: PromotionPurchaseRefSchema,
  purchasingContext: PricingPurchasingContextSchema,
  tenantId: PromotionTenantIdSchema,
}).check(
  Schema.makeFilter((purchase) =>
    purchase.occurrences.every((line) => line.selection.productRef.tenantId === purchase.tenantId) &&
    (purchase.purchasingContext.subject.kind !== 'PROFILE' ||
      purchase.purchasingContext.subject.profileRef.tenantId === purchase.tenantId) &&
    purchase.purchasingContext.currencyResolution.currencyCode === purchase.currencyCode
      ? undefined
      : 'Purchase references and resolved currency must agree with the exact purchase scope',
  ),
);
export type PromotionPurchase = typeof PromotionPurchaseSchema.Type;
export const PromotionEvaluationRequestSchema = Schema.Struct({
  purchase: PromotionPurchaseSchema,
  voucherChoices: VoucherChoicesSchema,
});
export type PromotionEvaluationRequest = typeof PromotionEvaluationRequestSchema.Type;
const proofUuid = Schema.String.check(Schema.isUUID(), Schema.isTrimmed());
export const PromotionProofIdSchema = proofUuid.pipe(Schema.brand('PromotionProofId'), Schema.decodeTo(proofUuid));
export const PromotionProofHandleSchema = Schema.Struct({
  proofId: PromotionProofIdSchema,
  tenantId: PromotionTenantIdSchema,
});
export type PromotionProofHandle = typeof PromotionProofHandleSchema.Type;
