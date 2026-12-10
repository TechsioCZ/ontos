import { Schema } from 'effect';

/**
 * The provider explicitly rejected the submission request; this is not a successful receipt. A 429 that Resend names a
 * daily or monthly quota is `provider_rejected` with its `quota`: it halts, because a quota does not free up within a
 * retry backoff. A per-second rate limit is `rate_limited`, with the provider's `retry-after` in seconds when it sent one.
 */
export class EmailDeliveryRejected extends Schema.TaggedError<EmailDeliveryRejected>()('EmailDeliveryRejected', {
  quota: Schema.optionalKey(Schema.Literals(['daily', 'monthly'])),
  reason: Schema.Literals(['provider_rejected', 'rate_limited']),
  retryAfterSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  status: Schema.Int,
}) {}
