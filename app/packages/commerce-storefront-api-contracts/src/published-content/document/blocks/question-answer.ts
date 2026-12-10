import { Schema } from 'effect';

import { boundedText } from '../../domain/text.ts';

/** Several phrasings of one question lead to this one answer. */
export const questionAnswerFields = <Spans extends Schema.Constraint>(spans: Spans) =>
  ({
    answer: spans,
    otherPhrasings: Schema.optionalKey(
      Schema.Array(boundedText(1000)).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
    ),
    question: boundedText(1000),
    type: Schema.Literal('questionAnswer'),
  }) as const;
