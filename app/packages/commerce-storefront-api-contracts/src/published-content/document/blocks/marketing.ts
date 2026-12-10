import { Schema } from 'effect';

import { boundedText } from '../../domain/text.ts';

export const marketingFields = <Spans extends Schema.Constraint>(spans: Spans) =>
  ({
    headline: boundedText(300),
    sellingArgument: Schema.optionalKey(spans),
    topicalText: Schema.optionalKey(spans),
    type: Schema.Literal('marketing'),
  }) as const;
