import { Schema } from 'effect';

const NonEmptyText = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500));
const Occurrence = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/** Qualified source subject locator before Party identity exists. It supplies no identity proof,
 * processing permission, legal basis or independently verified statement about the subject. */
export const PrivacySourceRecordIdentitySchema = Schema.Struct({
  issuer: NonEmptyText,
  namespace: NonEmptyText,
  recordId: NonEmptyText.pipe(Schema.brand('PrivacySourceSubjectRecordId'), Schema.decodeTo(Schema.String)),
  recordType: NonEmptyText,
  routeRef: NonEmptyText,
});
export type PrivacySourceRecordIdentity = typeof PrivacySourceRecordIdentitySchema.Type;

/** These identifiers locate source authority; they never carry authority themselves. */
export const SourceProcessingIdentitySchema = Schema.Struct({
  ...PrivacySourceRecordIdentitySchema.fields,
  occurrenceId: Occurrence.pipe(Schema.brand('PrivacySourceOccurrenceId'), Schema.decodeTo(Schema.String)),
});
/** Null denotes a native owner operation; a supplied locator is kept in its wire representation. */
export const SourceProcessingIdentityWireSchema = Schema.toEncoded(
  Schema.OptionFromNullOr(SourceProcessingIdentitySchema),
);
