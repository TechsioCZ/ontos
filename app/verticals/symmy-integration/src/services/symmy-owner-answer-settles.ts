import { Schema } from 'effect';

/** What the owners already answered settles the effect before its own write: every retry would read the same answer. */
export class SymmyOwnerAnswerSettles extends Schema.TaggedError<SymmyOwnerAnswerSettles>()('SymmyOwnerAnswerSettles', {
  status: Schema.Literals(['accepted_no_change', 'conflict', 'denied']),
}) {}

/**
 * An owner that judged the request invalid (400) or refused it (422) without marking it retryable answers every retry
 * of the same pinned request the same way: the effect is denied, never left unavailable.
 */
export const ownerRefused = Schema.is(
  Schema.Struct({ retryable: Schema.optionalKey(Schema.Literal(false)), status: Schema.Literals([400, 422]) }),
);
