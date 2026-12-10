import { Schema } from 'effect';

import { boundedText } from '../../domain/text.ts';

export const headingFields = {
  level: Schema.Literals([2, 3, 4]),
  text: boundedText(1000),
  type: Schema.Literal('heading'),
} as const;
