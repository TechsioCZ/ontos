import { Schema } from 'effect';

/**
 * A change was sent and its answer is lost or unconfirmed: it may have taken effect. It is repeated with the same key,
 * never sent anew. `committed`: the owner said that key was already committed and kept no answer to repeat.
 */
export class CheckoutUncertain extends Schema.TaggedError<CheckoutUncertain>()('CheckoutUncertain', {
  committed: Schema.optionalKey(Schema.Literal(true)),
}) {}
