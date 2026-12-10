import { Schema } from 'effect';

export class LexicalInvalid extends Schema.TaggedError<LexicalInvalid>()('LexicalInvalid', {
  cause: Schema.optionalKey(Schema.Unknown),
  code: Schema.Literals(['request', 'fields', 'slots', 'rule']),
}) {}
