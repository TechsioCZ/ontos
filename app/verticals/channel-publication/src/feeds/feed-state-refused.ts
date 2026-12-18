import { Schema } from 'effect';

/** What a feed target is configured with cannot be used: the entries are invalid, or the state cannot be read. */
export class FeedStateRefused extends Schema.TaggedError<FeedStateRefused>()('FeedStateRefused', {
  cause: Schema.Literals(['CONFIGURATION_INVALID', 'STATE_UNAVAILABLE']),
  reason: Schema.String,
}) {}
