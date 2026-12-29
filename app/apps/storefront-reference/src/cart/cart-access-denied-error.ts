import { Schema } from 'effect';

/**
 * The caller may not see or change this Cart: the content it would have shown is hidden. `expired`: the owner said the
 * customer's session is over (not that there was none), so the page asks for a sign-in again rather than for a first one.
 */
export class CartAccessDenied extends Schema.TaggedError<CartAccessDenied>()('CartAccessDenied', {
  expired: Schema.optionalKey(Schema.Literal(true)),
}) {}
