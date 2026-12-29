import { Schema } from 'effect';

/** An operation the port cannot do because no owner publishes it: who has to, and under which issue. */
export class CartOperationMissing extends Schema.TaggedError<CartOperationMissing>()('CartOperationMissing', {
  operation: Schema.String,
  owner: Schema.String,
  ownerIssues: Schema.Array(Schema.Int),
}) {}
