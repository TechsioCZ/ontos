import { Schema } from 'effect';

export class LocalizedFactsConflict extends Schema.TaggedError<LocalizedFactsConflict>()('LocalizedFactsConflict', {
  actualRevision: Schema.optionalKey(Schema.Int),
  code: Schema.Literal('localized_facts_conflict'),
  reason: Schema.String,
}) {}
