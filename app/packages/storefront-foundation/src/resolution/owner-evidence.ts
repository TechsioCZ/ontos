import { Schema } from 'effect';

const stated = (maximum: number) => Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(maximum));

/** What an owner said about its own answer, kept for the server's diagnostics and never shown to a visitor. */
export const ownerEvidenceFields = {
  correlationId: Schema.optionalKey(stated(200)),
  /** The owner's own code of the operation that answered, such as `CONTENT_NOT_FOUND`. */
  ownerCode: Schema.optionalKey(stated(100)),
  /** The HTTP status of the owner's answer; absent when no answer came. */
  status: Schema.optionalKey(Schema.Int),
} as const;
