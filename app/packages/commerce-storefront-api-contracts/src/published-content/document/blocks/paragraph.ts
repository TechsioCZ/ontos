import { Schema } from 'effect';

export const paragraphFields = <Spans extends Schema.Constraint>(spans: Spans) =>
  ({ spans, type: Schema.Literal('paragraph') }) as const;
