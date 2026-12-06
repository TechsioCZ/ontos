import { Schema } from 'effect';

/** The authentication owner could not be asked or did not answer the question: never an allow, never a refusal. */
export class DelegatedSessionUnreadable extends Schema.TaggedError<DelegatedSessionUnreadable>()(
  'DelegatedSessionUnreadable',
  { cause: Schema.optionalKey(Schema.Defect()), reason: Schema.String },
) {}
