/**
 * What a signed-in storefront customer sees, gives and withdraws of their own Consent (#332, #1412). The customer names
 * only their Retail profile, a Consent Privacy listed, the revision they saw and, to give, the Notice they were shown.
 * Privacy resolves the Subject, the full scope, the Purpose and the evidence itself; none of them is published, and a
 * Consent is named by an opaque id Privacy derives from its scope, never by the scope reference staff recorded.
 */
import { Schema } from 'effect';

import { PrivacyIsoTimestampSchema } from './privacy-subject.ts';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const UuidSchema = Schema.String.check(Schema.isUUID());

export const OwnConsentRetailProfileIdSchema = Schema.toEncoded(
  UuidSchema.pipe(Schema.brand('OwnConsentRetailProfileId')),
);
/** Privacy's opaque name of one own Consent: stable for the scope, and nothing of the scope can be read from it. */
export const OwnConsentIdSchema = Schema.toEncoded(Ref.pipe(Schema.brand('OwnConsentId')));
export const OwnConsentNoticeIdSchema = Schema.toEncoded(UuidSchema.pipe(Schema.brand('PrivacyNoticeVersionId')));
export const OwnConsentLanguageSchema = Schema.String.check(Schema.isPattern(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u));

/** Marketing channels are Consent scope dimensions, not Commerce channels. */
export const OwnConsentChannelSchema = Schema.Literals(['EMAIL', 'SMS', 'PHONE', 'PUSH']);
export type OwnConsentChannel = typeof OwnConsentChannelSchema.Type;

/**
 * The number of decisions Privacy retains for the scope: `0` before the first one. Decisions are only ever appended, so
 * the count changes exactly when the Current decision can.
 */
export const OwnConsentRevisionSchema = Schema.Int.check(
  Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 }),
);

/** The Consent Notice the customer is shown before giving: Privacy's current one for that Purpose, channel and language. */
export const OwnConsentNoticeSchema = Schema.Struct({
  language: OwnConsentLanguageSchema,
  noticeId: OwnConsentNoticeIdSchema,
  wording: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000)),
});
export type OwnConsentNotice = typeof OwnConsentNoticeSchema.Type;

/**
 * - `GIVEN`, `WITHDRAWN`: the Current decision of the scope.
 * - `NOT_GIVEN`: no decision yet, or the customer refused it earlier; a scope the shop may offer. A refusal shows
 *   nothing of itself: no decision id and no time.
 * - `UNRESOLVED`: the retained history has no single Current decision; the customer may withdraw it. An unresolved
 *   scope they cannot withdraw is not listed.
 */
export const OwnConsentStateSchema = Schema.Literals(['GIVEN', 'WITHDRAWN', 'NOT_GIVEN', 'UNRESOLVED']);
export type OwnConsentState = typeof OwnConsentStateSchema.Type;

/**
 * One own Consent of the customer. A marketing Consent names its one `channel`; `notice` is present only while the
 * customer can give it. Any other own Consent (another Purpose, or several dimensions) has no `channel` and no `notice`:
 * it is listed only while `GIVEN` or `UNRESOLVED`, and the customer can only withdraw it.
 */
export const OwnConsentSchema = Schema.Struct({
  channel: Schema.optionalKey(OwnConsentChannelSchema),
  consentId: OwnConsentIdSchema,
  decisionId: Schema.optionalKey(Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyDecisionId')))),
  effectiveAt: Schema.optionalKey(PrivacyIsoTimestampSchema),
  notice: Schema.optionalKey(OwnConsentNoticeSchema),
  purposeMeaning: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  revision: OwnConsentRevisionSchema,
  state: OwnConsentStateSchema,
});
export type OwnConsent = typeof OwnConsentSchema.Type;

/**
 * `language` chooses the Notice offered with a scope the customer can give; without it a Notice is offered only where
 * the shop has exactly one.
 */
export const OwnConsentsRequestSchema = Schema.Struct({
  language: Schema.optionalKey(OwnConsentLanguageSchema),
  retailProfileId: OwnConsentRetailProfileIdSchema,
});
export type OwnConsentsRequest = typeof OwnConsentsRequestSchema.Type;

export const OwnConsentsResponseSchema = Schema.Struct({ consents: Schema.Array(OwnConsentSchema) });
export type OwnConsentsResponse = typeof OwnConsentsResponseSchema.Type;

/**
 * The customer's own change through Privacy's Consent Self-Service Action. `expectedRevision` is the revision the
 * customer saw (`If-Match`); `noticeId` is the Notice shown before a give. Giving is `GRANTED`, withdrawing `WITHDRAWN`;
 * a refusal is not a customer change here.
 */
export const OwnConsentChangeSchema = Schema.Struct({
  consentId: OwnConsentIdSchema,
  decision: Schema.Literals(['GRANTED', 'WITHDRAWN']),
  expectedRevision: OwnConsentRevisionSchema,
  kind: Schema.Literal('OWN_RETAIL_PROFILE'),
  noticeId: Schema.optionalKey(OwnConsentNoticeIdSchema),
  retailProfileId: OwnConsentRetailProfileIdSchema,
});
export type OwnConsentChange = typeof OwnConsentChangeSchema.Type;

/** The part of the recorded decision the storefront channel reads back; the rest stays with Privacy. */
export const OwnConsentChangeResultSchema = Schema.Struct({
  decision: Schema.Struct({
    decision: Schema.Literals(['GRANTED', 'REFUSED', 'WITHDRAWN']),
    decisionId: Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyDecisionId'))),
    effectiveAt: PrivacyIsoTimestampSchema,
  }),
});
export type OwnConsentChangeResult = typeof OwnConsentChangeResultSchema.Type;
