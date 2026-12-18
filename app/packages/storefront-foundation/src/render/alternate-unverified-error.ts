import { Schema } from 'effect';

/**
 * A language of the page has an address, and its owners could not say now whether it is a public page. The page makes no
 * claim about a language it could not prove, and a partial set of `hreflang` would not be reciprocal, so the page is not
 * released: the request is answered as the outage it is and the next one decides again (C2-F09).
 */
export class AlternateUnverifiedError extends Schema.TaggedError<AlternateUnverifiedError>()(
  'AlternateUnverifiedError',
  {
    language: Schema.String,
    outcome: Schema.Literals(['CAPABILITY_BLOCKED', 'RATE_LIMITED', 'UNAVAILABLE']),
    retryAfterSeconds: Schema.optionalKey(Schema.Int),
  },
) {}
