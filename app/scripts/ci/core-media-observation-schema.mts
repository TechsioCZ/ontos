/*
 * What a case expected and what the system answered (#1446 BR-19), attached to the case's report entry by
 * scripts/integration/support/core-media-observations.mts and read back by core-media-evidence.mts. These schemas are
 * the whole of what reaches the record: unknown fields are dropped and only bounded fingerprint and outcome shapes are
 * accepted. Callers record synthetic test values, never raw request data or credentials.
 */
import { Schema } from 'effect';

export const ContentFingerprintSchema = Schema.Struct({
  byteSize: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sha256: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
});
const LabelSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z\d ,()-]{1,120}$/u));
const OutcomeSchema = Schema.String.check(Schema.isPattern(/^\w{1,48}$/u));
export const ObservationSchema = Schema.Union([
  Schema.Struct({
    expected: ContentFingerprintSchema,
    kind: Schema.Literal('content'),
    label: LabelSchema,
    observed: ContentFingerprintSchema,
  }),
  Schema.Struct({
    expected: OutcomeSchema,
    kind: Schema.Literal('outcome'),
    label: LabelSchema,
    observed: OutcomeSchema,
  }),
]);
export type Observation = typeof ObservationSchema.Type;
