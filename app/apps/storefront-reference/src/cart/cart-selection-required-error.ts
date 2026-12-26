import { Schema } from 'effect';

/** The caller holds several subjects (Retail profiles or Counterparties) and the owner chooses none for them. */
export class CartSelectionRequired extends Schema.TaggedError<CartSelectionRequired>()('CartSelectionRequired', {}) {}
