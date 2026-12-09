import { Schema } from 'effect';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));

/**
 * The Privacy canonical intended-use reference of one use (#562, #1752): which versioned, Privacy-owned stable setting
 * (controller, purpose version, activity, scope, recipients, data categories, legal basis, validity) a consumer means.
 * Privacy owns its values and resolves it; today it is the identity of one pre-verification binding policy, so no new
 * entity or registry exists. It is context only: it is never an ALLOWED, a Permission or a proof of a Legal Basis, and
 * it names no subject, which is a locator of its own (`PreVerificationBindingRef`) that is never converted into it.
 */
export const PrivacyIntendedUseRefSchema = Schema.Struct({
  ref: Ref.pipe(Schema.brand('PrivacyIntendedUse')),
  version: Ref.pipe(Schema.brand('PrivacyIntendedUseVersion')),
});
export type PrivacyIntendedUseRef = typeof PrivacyIntendedUseRefSchema.Type;
