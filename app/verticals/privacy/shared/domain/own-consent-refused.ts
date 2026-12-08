import { Schema } from 'effect';

/**
 * Why Privacy serves or changes no own Consent for a signed-in storefront customer (#332). `not_found` is the one
 * neutral answer for a scope that is unknown, another person's, or one the customer may not give: none of them can be
 * told apart.
 */
export class OwnConsentRefused extends Schema.TaggedError<OwnConsentRefused>()('OwnConsentRefused', {
  code: Schema.Literals([
    'privacy_own_consent_denied',
    'privacy_own_consent_not_found',
    'privacy_own_consent_notice_invalid',
    'privacy_own_consent_stale',
    'privacy_own_consent_unavailable',
  ]),
  reason: Schema.String,
}) {}

export type OwnConsentRefusalCode = OwnConsentRefused['code'];
