import { Schema } from 'effect';

import { boundedText } from '../../domain/text.ts';

/** One manually ordered entry; the order of the blocks is the order of the collection. */
export const collectionItemFields = <Spans extends Schema.Constraint, Target extends Schema.Constraint>(
  spans: Spans,
  target: Target,
) =>
  ({
    label: Schema.optionalKey(boundedText(300)),
    target,
    text: Schema.optionalKey(spans),
    type: Schema.Literal('collectionItem'),
  }) as const;
