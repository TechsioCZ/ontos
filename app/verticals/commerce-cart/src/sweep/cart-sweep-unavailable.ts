import { Schema } from 'effect';

export class CartSweepUnavailable extends Schema.TaggedError<CartSweepUnavailable>()('CartSweepUnavailable', {
  failure: Schema.String,
  /** True when Core refused the workload (not enrolled, no binding, module state), as opposed to no answer. */
  refused: Schema.Boolean,
}) {}
