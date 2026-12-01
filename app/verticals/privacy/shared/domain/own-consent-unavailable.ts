import { Schema } from 'effect';

/** Something needed to decide could not be read. Raised only before any commit, so nothing was changed. */
export class OwnConsentUnavailable extends Schema.TaggedError<OwnConsentUnavailable>()('OwnConsentUnavailable', {
  code: Schema.Literal('privacy_own_consent_unavailable'),
  reason: Schema.String,
}) {}
