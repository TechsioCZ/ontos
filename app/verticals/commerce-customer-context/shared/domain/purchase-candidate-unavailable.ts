import { Schema } from 'effect';

/** The owner facts the context rests on cannot be read now: never a refusal, never a verification. */
export class PurchaseCandidateUnavailable extends Schema.TaggedError<PurchaseCandidateUnavailable>()(
  'PurchaseCandidateUnavailable',
  { reason: Schema.String },
) {}
