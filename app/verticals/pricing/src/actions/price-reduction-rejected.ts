import { Schema } from 'effect';

export class PriceReductionRejected extends Schema.TaggedError<PriceReductionRejected>()('PriceReductionRejected', {
  code: Schema.Literals([
    'price_reduction_before_price',
    'price_reduction_not_declared',
    'price_reduction_period_closed',
    'price_reduction_revision_not_scheduled',
    'price_reduction_scope_mismatch',
  ]),
  reason: Schema.String,
}) {}
