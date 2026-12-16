import { Schema } from 'effect';

/**
 * No assertion for the Search address consumer could be had now: the Shell issuer refused this deployment, was down or
 * answered something that is not an assertion. It states a reason only, never the key or the request that was sent.
 */
export class SearchConsumerCredentialUnavailableError extends Schema.TaggedError<SearchConsumerCredentialUnavailableError>()(
  'SearchConsumerCredentialUnavailableError',
  { reason: Schema.String },
) {}
