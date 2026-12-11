import { Schema } from 'effect';

export const ExtractionFailureReasonSchema = Schema.Literals([
  'byte_limit',
  'character_limit',
  'fragment_limit',
  'byte_read_failed',
  'integrity_failed',
  'source_mismatch',
  'invalid_utf8',
  'malformed_csv',
  'read_deadline',
]);
export type ExtractionFailureReason = typeof ExtractionFailureReasonSchema.Type;

export class RepresentationExtractionFailure extends Schema.TaggedError<RepresentationExtractionFailure>()(
  'RepresentationExtractionFailure',
  { cause: Schema.optionalKey(Schema.Unknown), reason: ExtractionFailureReasonSchema },
) {}
