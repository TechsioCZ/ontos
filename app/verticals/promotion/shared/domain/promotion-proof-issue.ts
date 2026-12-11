import { PricingPromotionSourceBasisSchema } from '@app/pricing-contracts/domain/promotion-application-set';
import { Schema } from 'effect';

import { PromotionEvaluationRequestSchema, PromotionProofIdSchema } from '../apis/preview-promotions.ts';
import { PromotionDeliveryMethodRefSchema } from '../resources/promotion.ts';

const reason = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500), Schema.isTrimmed());
const issueFields = {
  /** Accepted only on a module call from Pricing, the owner of these values. */
  pricingBasis: Schema.optionalKey(PricingPromotionSourceBasisSchema),
  reason,
  request: PromotionEvaluationRequestSchema,
};

export const IssuePromotionProofPayloadSchema = Schema.Union([
  Schema.Struct({ ...issueFields, stage: Schema.Literal('MERCHANDISE') }),
  Schema.Struct({
    ...issueFields,
    merchandiseProofId: PromotionProofIdSchema,
    selectedOffer: PromotionDeliveryMethodRefSchema,
    stage: Schema.Literal('SHIPPING'),
  }),
]);
export { PromotionProofHandleSchema as IssuePromotionProofResultSchema } from '../apis/preview-promotions.ts';
