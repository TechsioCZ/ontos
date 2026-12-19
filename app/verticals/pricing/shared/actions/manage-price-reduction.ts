import { PricingInstantSchema } from '@app/pricing-contracts/current-supported-currencies';
import { PriceRevisionIdSchema } from '@app/pricing-contracts/domain/price-definition';
import { PriceRefSchema } from '@app/pricing-contracts/resources/price';
import { Schema } from 'effect';

/*
 * The merchant's statement that one Price Revision is a reduced price (#1731). Nothing else makes a price reduced: a
 * lower revision, such as a correction, is never a discount by itself.
 */

const revision = {
  priceRef: PriceRefSchema,
  priceRevisionId: PriceRevisionIdSchema,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed()),
};

export const ManagePriceReductionPayloadSchema = Schema.Union([
  Schema.Struct({
    ...revision,
    /** Absent for a reduction with no announced end. */
    endsAt: Schema.optionalKey(PricingInstantSchema),
    intent: Schema.Literal('DECLARE'),
    /** When the reduction started or starts; the reference price is the lowest one of the 30 days before it. */
    startsAt: PricingInstantSchema,
  }),
  Schema.Struct({ ...revision, intent: Schema.Literal('WITHDRAW') }),
]);
export type ManagePriceReductionPayload = typeof ManagePriceReductionPayloadSchema.Type;

export const ManagePriceReductionResultSchema = Schema.Struct({
  declarationNumber: Schema.Int.check(Schema.isGreaterThan(0)),
  endsAt: Schema.optionalKey(PricingInstantSchema),
  outcome: Schema.Literals(['DECLARED', 'WITHDRAWN']),
  priceRef: PriceRefSchema,
  priceRevisionId: PriceRevisionIdSchema,
  startsAt: PricingInstantSchema,
});
export type ManagePriceReductionResult = typeof ManagePriceReductionResultSchema.Type;
