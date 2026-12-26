import { Schema } from 'effect';

import { CartViewSchema } from './cart-view.ts';

/** The revision the change expected is not the current one; the current Cart, when the owner stated it, is offered. */
export class CartRevisionConflict extends Schema.TaggedError<CartRevisionConflict>()('CartRevisionConflict', {
  current: Schema.optionalKey(CartViewSchema),
  /** The owner named the confirmed price terms as no longer the Cart's own (`PRICE_TERMS_CHANGED`). */
  priceTerms: Schema.optionalKey(Schema.Literal(true)),
}) {}
