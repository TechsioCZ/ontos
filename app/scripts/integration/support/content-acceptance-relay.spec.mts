import { Schema } from 'effect';

/**
 * The relay of the storefront client ended before an owner was reached: the Shell refused its token or the edge's
 * exchange of it. This is the refusal a storefront backend meets once its client is revoked.
 */
export class StorefrontRelayRefused extends Schema.TaggedError<StorefrontRelayRefused>()('StorefrontRelayRefused', {
  stage: Schema.Literals(['token', 'delegation']),
  status: Schema.Int,
}) {}
