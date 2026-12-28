import { Schema } from 'effect';

/** The signed-in person acts for several subjects and must choose one; nothing is chosen for them. */
export class CheckoutSelectionRequired extends Schema.TaggedError<CheckoutSelectionRequired>()(
  'CheckoutSelectionRequired',
  {},
) {}
