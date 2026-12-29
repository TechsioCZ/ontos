import { Schema } from 'effect';

/** The protected scopes of a Cart could not be read, so nothing of it may be touched. */
export class CartProtectedScopesUnavailable extends Schema.TaggedError<CartProtectedScopesUnavailable>()(
  'CartProtectedScopesUnavailable',
  { reason: Schema.String },
) {}
