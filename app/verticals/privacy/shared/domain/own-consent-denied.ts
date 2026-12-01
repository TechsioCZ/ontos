import { Schema } from 'effect';

/** The owner of the customer's profile, or the session, refuses; it says nothing about any record. */
export class OwnConsentDenied extends Schema.TaggedError<OwnConsentDenied>()('OwnConsentDenied', {
  code: Schema.Literal('privacy_own_consent_denied'),
  reason: Schema.String,
}) {}
