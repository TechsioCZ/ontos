import { Schema } from 'effect';

/** The order of the steps is their meaning. */
export const procedureFields = <Spans extends Schema.Constraint>(spans: Spans) =>
  ({
    steps: Schema.Array(Schema.Struct({ spans })).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    type: Schema.Literal('procedure'),
  }) as const;
