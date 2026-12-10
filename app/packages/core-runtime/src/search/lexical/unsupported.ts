import { Schema } from 'effect';

export class LexicalUnsupported extends Schema.TaggedError<LexicalUnsupported>()('LexicalUnsupported', {
  code: Schema.Literal('morphology-language'),
}) {}
