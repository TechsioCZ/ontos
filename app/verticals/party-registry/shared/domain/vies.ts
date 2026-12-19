import { Schema } from 'effect';
import { CanonicalUtcTimestampJsonSchema } from './canonical-utc-timestamp.ts';

export const ViesDicSchema = Schema.String.check(Schema.isPattern(/^CZ\d{8,10}$/u));
export const ViesObservationSchema = Schema.Struct({
  checkedAt: CanonicalUtcTimestampJsonSchema,
  status: Schema.Literals(['VALID', 'INVALID', 'UNAVAILABLE']),
});
export type ViesObservation = typeof ViesObservationSchema.Type;
export const ViesEvidenceSchema = Schema.Struct({
  ...ViesObservationSchema.fields,
  dic: ViesDicSchema,
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  address: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1500))),
});
export type ViesEvidence = typeof ViesEvidenceSchema.Type;
