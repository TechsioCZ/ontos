import { Schema } from 'effect';

export class SymmyMediaUploadError extends Schema.TaggedError<SymmyMediaUploadError>()('SymmyMediaUploadError', {
  cause: Schema.optionalKey(Schema.Defect()),
  /** `REJECTED` is Core Media's answer about these bytes; every other failure may pass. */
  reason: Schema.Literals(['NOT_CONFIGURED', 'REJECTED', 'UNAVAILABLE']),
}) {}
