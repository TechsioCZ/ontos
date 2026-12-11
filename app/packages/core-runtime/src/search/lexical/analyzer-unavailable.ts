import { Schema } from 'effect';

export class LexicalAnalyzerUnavailable extends Schema.TaggedError<LexicalAnalyzerUnavailable>()(
  'LexicalAnalyzerUnavailable',
  {
    cause: Schema.optionalKey(Schema.Unknown),
    code: Schema.Literals(['missing-dictionary', 'identity', 'analysis']),
  },
) {}
