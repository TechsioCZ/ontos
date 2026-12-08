/**
 * What a signed-in storefront customer sees, gives and withdraws of their own Consent (#332, #1412). The customer names
 * only their Retail profile, a Consent scope Privacy listed, the revision they saw and, to give, the Notice they were
 * shown. Privacy resolves the Subject, the full scope, the Purpose and the evidence itself; none of them is published.
 */
import { Schema } from 'effect';

import { PrivacyIsoTimestampSchema } from './privacy-subject.ts';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const UuidSchema = Schema.String.check(Schema.isUUID());

export const OwnConsentRetailProfileIdSchema = Schema.toEncoded(
  UuidSchema.pipe(Schema.brand('OwnConsentRetailProfileId')),
);
export const OwnConsentScopeRefSchema = Ref;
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
 * - `NOT_GIVEN`: no decision yet, or the customer refused it earlier; a scope the shop may offer.
 * - `UNRESOLVED`: the retained history has no single Current decision; the customer may withdraw it.
 */
export const OwnConsentStateSchema = Schema.Literals(['GIVEN', 'WITHDRAWN', 'NOT_GIVEN', 'UNRESOLVED']);
export type OwnConsentState = typeof OwnConsentStateSchema.Type;

/** One marketing Consent of the customer, per channel. `notice` is present only while the customer can give it. */
export const OwnConsentSchema = Schema.Struct({
  channel: OwnConsentChannelSchema,
  decisionId: Schema.optionalKey(Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyDecisionId')))),
  effectiveAt: Schema.optionalKey(PrivacyIsoTimestampSchema),
  notice: Schema.optionalKey(OwnConsentNoticeSchema),
  purposeMeaning: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  revision: OwnConsentRevisionSchema,
  scopeRef: OwnConsentScopeRefSchema,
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
  decision: Schema.Literals(['GRANTED', 'WITHDRAWN']),
  expectedRevision: OwnConsentRevisionSchema,
  kind: Schema.Literal('OWN_RETAIL_PROFILE'),
  noticeId: Schema.optionalKey(OwnConsentNoticeIdSchema),
  retailProfileId: OwnConsentRetailProfileIdSchema,
  scopeRef: OwnConsentScopeRefSchema,
});
export type OwnConsentChange = typeof OwnConsentChangeSchema.Type;

/** The part of the recorded decision the storefront channel reads back; the rest stays with Privacy. */
export const OwnConsentChangeResultSchema = Schema.Struct({
  decision: Schema.Struct({
    decision: Schema.Literals(['GRANTED', 'REFUSED', 'WITHDRAWN']),
    decisionId: Schema.toEncoded(Ref.pipe(Schema.brand('PrivacyDecisionId'))),
    effectiveAt: PrivacyIsoTimestampSchema,
    scope: Schema.Struct({ scopeRef: OwnConsentScopeRefSchema }),
  }),
});
export type OwnConsentChangeResult = typeof OwnConsentChangeResultSchema.Type;
