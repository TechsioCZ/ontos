import { Schema } from 'effect';

export const bulletListFields = <Spans extends Schema.Constraint>(spans: Spans) =>
  ({
    items: Schema.Array(spans).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    type: Schema.Literal('bulletList'),
  }) as const;
