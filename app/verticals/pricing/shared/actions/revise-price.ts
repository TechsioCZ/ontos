import { PricingCurrencyCodeSchema, PricingInstantSchema } from '@app/pricing-contracts/current-supported-currencies';
import { PriceNonNegativeDecimalSchema, PriceRevisionIdSchema } from '@app/pricing-contracts/domain/price-definition';
import { PriceSourceAssertionInputSchema } from '@app/pricing-contracts/domain/price-source-provenance';
import {
  ExpectedPriceCurrentSchema,
  PriceEffectivePeriodSchema,
  PriceScheduleAcknowledgementSchema,
  PriceScheduleRevisionSchema,
  ScheduledPriceRevisionSchema,
} from '@app/pricing-contracts/domain/price-schedule';
import { PriceRefSchema } from '@app/pricing-contracts/resources/price';
import { Schema } from 'effect';

const reasonSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000), Schema.isTrimmed());
const monetaryAmountSchema = Schema.Struct({
  amount: PriceNonNegativeDecimalSchema,
  currencyCode: PricingCurrencyCodeSchema,
});
const target = { priceRef: PriceRefSchema, reason: reasonSchema };

export const RevisePricePayloadSchema = Schema.Union([
  Schema.Struct({
    ...target,
    acknowledgement: Schema.optionalKey(PriceScheduleAcknowledgementSchema),
    /**
     * The instant the new value takes effect, when the source asserts its own: it must not be after the operation
     * and not before the Current Revision it replaces. Without it the value takes effect at the operation time.
     * An acknowledgement carries its own period, so the two never travel together.
     */
    effectiveFrom: Schema.optionalKey(PricingInstantSchema),
    expectedCurrent: ExpectedPriceCurrentSchema,
    intent: Schema.Literal('VALUE_ONLY_CURRENT'),
    monetaryAmount: monetaryAmountSchema,
    sourceAssertion: PriceSourceAssertionInputSchema,
  }),
  Schema.Struct({
    ...target,
    effectivePeriod: PriceEffectivePeriodSchema,
    expectedScheduleRevision: PriceScheduleRevisionSchema,
    intent: Schema.Literal('SCHEDULE_REVISION'),
    monetaryAmount: monetaryAmountSchema,
    sourceAssertion: PriceSourceAssertionInputSchema,
  }),
  Schema.Struct({
    ...target,
    expectedScheduleRevision: PriceScheduleRevisionSchema,
    intent: Schema.Literal('CORRECT_REVISION'),
    monetaryAmount: monetaryAmountSchema,
    sourceAssertion: PriceSourceAssertionInputSchema,
    targetRevisionId: PriceRevisionIdSchema,
  }),
  Schema.Struct({
    ...target,
    acknowledgement: Schema.optionalKey(PriceScheduleAcknowledgementSchema),
    expectedCurrent: ExpectedPriceCurrentSchema,
    intent: Schema.Literal('RETIRE_CURRENT'),
  }),
  /**
   * A value for an instant at which the Price holds nothing: it was retired, or only starts later. It holds from
   * `effectiveFrom` until the next scheduled Revision, which stays as it is.
   */
  Schema.Struct({
    ...target,
    effectiveFrom: PricingInstantSchema,
    expectedScheduleRevision: PriceScheduleRevisionSchema,
    intent: Schema.Literal('OPEN_PERIOD'),
    monetaryAmount: monetaryAmountSchema,
    sourceAssertion: PriceSourceAssertionInputSchema,
  }),
]);
export type RevisePricePayload = typeof RevisePricePayloadSchema.Type;

export const RevisePriceResultSchema = Schema.Struct({
  outcome: Schema.Literals(['PRICE_REVISION_CREATED', 'PRICE_REVISION_UNCHANGED']),
  revision: ScheduledPriceRevisionSchema,
});
export type RevisePriceResult = typeof RevisePriceResultSchema.Type;

export { reasonSchema as RevisePriceReasonSchema };
