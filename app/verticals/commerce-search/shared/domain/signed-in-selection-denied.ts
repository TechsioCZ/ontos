import { Schema } from 'effect';

/**
 * Customer Context refused, on Search's own admission of this request, the Retail profile a storefront read selects:
 * revoked, never granted or of another tenant, which it does not tell apart. The one refusal of a storefront read
 * that is the shopper's own: it crosses the Read boundary as the read's domain problem, so the edge never reads a
 * refusal of the storefront as the shopper's.
 */
export class SignedInSelectionDenied extends Schema.TaggedError<SignedInSelectionDenied>()(
  'SignedInSelectionDenied',
  {},
) {}
