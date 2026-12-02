import { Schema } from 'effect';

import { boundedText } from '../../domain/text.ts';

export const bannerFields = <Spans extends Schema.Constraint, Link extends Schema.Constraint>(
  spans: Spans,
  link: Link,
) =>
  ({
    headline: boundedText(300),
    link: Schema.optionalKey(link),
    text: Schema.optionalKey(spans),
    type: Schema.Literal('banner'),
  }) as const;
