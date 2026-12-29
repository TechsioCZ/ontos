import { Schema } from 'effect';

import { PrivacySourceRecordIdentitySchema } from './privacy-subject.ts';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/**
 * These identifiers locate source authority; they never carry authority themselves. They stand apart from the
 * source-processing eligibility contract so that a module importing the source's shape does not import the Core SDK the
 * contract's operation reference needs.
 */
export const SourceProcessingIdentitySchema = Schema.Struct({
  ...PrivacySourceRecordIdentitySchema.fields,
  occurrenceId: Ref.pipe(Schema.brand('PrivacySourceOccurrenceId'), Schema.decodeTo(Schema.String)),
});
/** Null identifies a native owner operation, never an invented external issuer. */
export const SourceProcessingSourceSchema = SourceProcessingIdentitySchema.pipe(
  Schema.OptionFromNullOr,
  Schema.toEncoded,
);
