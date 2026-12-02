import { Schema } from 'effect';
import { PreVerificationBindingRefSchema } from '../domain/pre-verification-binding-ref.ts';
import { IntendedProcessingScopeSchema } from '../domain/privacy-eligibility-evidence.ts';
import { PrivacyIsoTimestampSchema } from '../domain/privacy-subject.ts';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/** The finite set of source owners Privacy admits to bind a pre-verification subject. */
export const PreVerificationSourceModuleSchema = Schema.Literal('commerce.customer-context');

/** The source owner's OWN reference to the not yet verified account (for Portal Auth: its provider subject id). */
export const PreVerificationSourceSubjectSchema = Schema.Struct({
  moduleId: PreVerificationSourceModuleSchema,
  resourceId: Ref.pipe(Schema.brand('PrivacyPreVerificationSourceResourceId'), Schema.decodeTo(Schema.String)),
  resourceType: Ref,
});
export type PreVerificationSourceSubject = typeof PreVerificationSourceSubjectSchema.Type;

export const PreVerificationBindingStatusSchema = Schema.Literals(['ACTIVE', 'WITHDRAWN']);

/**
 * The source owner binds the Privacy subject of ONE account it has not verified yet, for ONE of its purposes. It names
 * only its OWN account reference and the occurrence that needs it (for Portal Auth: the issuance and its expiry); no
 * address, token, link or code has a field here. Privacy, not the source, supplies the scope.
 */
export const BindPreVerificationSubjectPayloadSchema = Schema.Struct({
  occurrence: Schema.Struct({
    occurrenceId: Ref.pipe(Schema.brand('PrivacyPreVerificationOccurrenceId'), Schema.decodeTo(Schema.String)),
    validUntil: PrivacyIsoTimestampSchema,
  }),
  source: PreVerificationSourceSubjectSchema,
  sourcePurposeRef: Ref,
});
export type BindPreVerificationSubjectPayload = typeof BindPreVerificationSubjectPayloadSchema.Type;

/**
 * The binding Privacy holds and the exact scope its current policy allows for it. `status` is Privacy's own fact: a
 * subject Privacy withdrew stays withdrawn when the source binds it again, and its every eligibility is NOT_ALLOWED.
 */
export const BindPreVerificationSubjectResultSchema = Schema.Struct({
  bindingRef: PreVerificationBindingRefSchema,
  policy: Schema.Struct({ policyRef: Ref, revision: Ref }),
  scope: IntendedProcessingScopeSchema,
  status: PreVerificationBindingStatusSchema,
  validUntil: PrivacyIsoTimestampSchema,
});
export type BindPreVerificationSubjectResult = typeof BindPreVerificationSubjectResultSchema.Type;
