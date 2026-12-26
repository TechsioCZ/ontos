import { Schema } from 'effect';

/** The Cart or the review changed since the customer saw it (another tab, a new price): nothing of the change was done. */
export class CheckoutConflict extends Schema.TaggedError<CheckoutConflict>()('CheckoutConflict', {}) {}
