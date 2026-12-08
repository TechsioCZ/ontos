import { Data } from 'effect';

/**
 * The typed, retryable failure for an attempt the provider configuration could not submit (#1634): `UNAVAILABLE` with
 * `configuration` is recorded first, so it is a proven non-submission, and only then does the delivery fail. Core redelivers it
 * under the same `retryPolicy` and finally keeps it `dead`, where an operator can redrive it once the configuration is repaired.
 * A completed delivery could not be redriven, and the message would be lost.
 */
export class HandoffConfigurationUnavailable extends Data.TaggedError('HandoffConfigurationUnavailable')<{
  readonly intentId: string;
}> {}
