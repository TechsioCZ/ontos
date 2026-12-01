import { Schema } from 'effect';

export class LexicalTooComplex extends Schema.TaggedError<LexicalTooComplex>()('LexicalTooComplex', {
  code: Schema.Literals(['tokens', 'expansions', 'work']),
}) {}
