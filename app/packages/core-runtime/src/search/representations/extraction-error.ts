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
  'malformed_html',
  'html_depth_limit',
  'html_visibility_unknown',
  'no_visible_html_text',
  'read_deadline',
]);
export type ExtractionFailureReason = typeof ExtractionFailureReasonSchema.Type;

export class RepresentationExtractionFailure extends Schema.TaggedError<RepresentationExtractionFailure>()(
  'RepresentationExtractionFailure',
  { cause: Schema.optionalKey(Schema.Unknown), reason: ExtractionFailureReasonSchema },
) {}

export const extractionFailure = (reason: Exclude<ExtractionFailureReason, 'malformed_csv'>, cause?: unknown) =>
  Object.assign(new RepresentationExtractionFailure({ cause, reason }), { reason });
