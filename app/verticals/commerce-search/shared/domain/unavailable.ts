import { Schema } from 'effect';

export class CommerceSearchUnavailable extends Schema.TaggedError<CommerceSearchUnavailable>()(
  'CommerceSearchUnavailable',
  {
    code: Schema.Literal('commerce_search_unavailable'),
    retryable: Schema.Literal(true),
  },
) {}
