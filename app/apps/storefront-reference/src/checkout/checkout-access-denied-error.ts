import { Schema } from 'effect';

/**
 * The caller may not see or change this purchase: what it would have shown is hidden, and nothing falls back to a Guest.
 * `expired`: the owner said the customer's session is over, so the page asks for a sign-in again.
 */
export class CheckoutAccessDenied extends Schema.TaggedError<CheckoutAccessDenied>()('CheckoutAccessDenied', {
  expired: Schema.optionalKey(Schema.Literal(true)),
}) {}
