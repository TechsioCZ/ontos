import { Schema } from 'effect';

export class ViesUnavailable extends Schema.TaggedError<ViesUnavailable>()('ViesUnavailable', {
  cause: Schema.optionalKey(Schema.Unknown),
  reason: Schema.Literals(['transport', 'throttled', 'provider', 'response', 'timeout']),
}) {}
