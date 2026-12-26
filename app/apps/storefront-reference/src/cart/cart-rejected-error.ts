import { Schema } from 'effect';

import { RejectionReasonSchema } from './cart-vocabulary.ts';

/** An owner refused the change for a business reason; a first refusal creates no Cart. */
export class CartRejected extends Schema.TaggedError<CartRejected>()('CartRejected', {
  reason: RejectionReasonSchema,
}) {}
