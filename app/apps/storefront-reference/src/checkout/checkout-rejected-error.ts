import { Schema } from 'effect';

/** The owner refused what the customer stated, for a reason the screen names; nothing of the change was done. */
export class CheckoutRejected extends Schema.TaggedError<CheckoutRejected>()('CheckoutRejected', {
  reason: Schema.Literals(['DENIED', 'INVALID', 'NOT_FOUND']),
}) {}
