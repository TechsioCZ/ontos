import { Schema } from 'effect';

import { OwnerCapabilitySchema } from './cart-vocabulary.ts';

/** An owner did not answer: this is neither an empty Cart nor a business refusal. */
export class CartOwnerUnavailable extends Schema.TaggedError<CartOwnerUnavailable>()('CartOwnerUnavailable', {
  capability: OwnerCapabilitySchema,
}) {}
