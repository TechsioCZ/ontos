import { Schema } from 'effect';

/**
 * The provider or deployment was unavailable. A Resend answer that documents no refusal (a 5xx, a 408 or a 409, for
 * example) is reported here as `provider_unavailable` with its status. It does not prove that the provider did not accept
 * the message, so it is not a safe-retry signal. A 409 keeps which idempotency conflict Resend named, as safe evidence:
 * the key was used with another payload, or another request with the key is still in progress.
 */
export class EmailDeliveryUnavailable extends Schema.TaggedError<EmailDeliveryUnavailable>()(
  'EmailDeliveryUnavailable',
  {
    conflict: Schema.optionalKey(Schema.Literals(['concurrent_idempotent_requests', 'invalid_idempotent_request'])),
    reason: Schema.Literals(['configuration', 'provider_unavailable']),
    status: Schema.optionalKey(Schema.Int),
  },
) {}
