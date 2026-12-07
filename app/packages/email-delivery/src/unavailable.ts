import { Schema } from 'effect';

/**
 * The provider or deployment was unavailable. A Resend answer that documents no refusal (a 5xx, a 408 or a 409, for
 * example) is reported here as `provider_unavailable` with its status. It does not prove that the provider did not accept
 * the message, so it is not a safe-retry signal.
 */
export class EmailDeliveryUnavailable extends Schema.TaggedError<EmailDeliveryUnavailable>()(
  'EmailDeliveryUnavailable',
  {
    reason: Schema.Literals(['configuration', 'provider_unavailable']),
    status: Schema.optionalKey(Schema.Int),
  },
) {}
