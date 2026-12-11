import { Schema } from 'effect';

export class CommerceSearchInvalid extends Schema.TaggedError<CommerceSearchInvalid>()('CommerceSearchInvalid', {
  code: Schema.Literal('commerce_search_invalid'),
  reason: Schema.Literals(['invalid_request', 'invalid_query']),
}) {}
