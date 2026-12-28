import { Schema } from 'effect';

/** The answer to a change was lost: it may or may not have been applied, and only the original operation can tell. */
export class CartWriteUncertain extends Schema.TaggedError<CartWriteUncertain>()('CartWriteUncertain', {}) {}
