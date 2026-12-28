import { Option, Schema } from "effect";

export const RetailConsentChannelSchema = Schema.Literals(["EMAIL", "SMS", "PHONE", "PUSH"]);
export type RetailConsentChannel = typeof RetailConsentChannelSchema.Type;

export const RetailConsentStateSchema = Schema.Literals([
  "GIVEN",
  "WITHDRAWN",
  "NOT_GIVEN",
  "UNRESOLVED",
]);
export type RetailConsentState = typeof RetailConsentStateSchema.Type;

const selector = Schema.String.check(Schema.isUUID());
const text300 = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const RetailConsentNoticeSchema = Schema.Struct({
  language: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(35)),
  noticeId: selector,
  wording: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100_000)),
});
export type RetailConsentNotice = typeof RetailConsentNoticeSchema.Type;

export const RetailConsentSchema = Schema.Struct({
  channel: Schema.optionalKey(RetailConsentChannelSchema),
  consentId: text300,
  decisionId: Schema.optionalKey(text300),
  effectiveAt: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  notice: Schema.optionalKey(RetailConsentNoticeSchema),
  purposeMeaning: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  revision,
  state: RetailConsentStateSchema,
});
export type RetailConsent = typeof RetailConsentSchema.Type;

export const RetailConsentsSchema = Schema.Struct({
  consents: Schema.Array(RetailConsentSchema),
});
export type RetailConsents = typeof RetailConsentsSchema.Type;
export const decodeRetailConsents = Schema.decodeUnknownOption(RetailConsentsSchema);

export const RetailConsentChangeSchema = Schema.Struct({
  consentId: text300,
  expectedRevision: revision,
  noticeId: Schema.optionalKey(selector),
  requestId: selector,
  state: Schema.Literals(["GIVEN", "WITHDRAWN"]),
}).check(Schema.makeFilter((change) => change.state !== "GIVEN" || change.noticeId !== undefined));
export type RetailConsentChange = typeof RetailConsentChangeSchema.Type;

const decodeChange = Schema.decodeUnknownOption(RetailConsentChangeSchema);
export const retailConsentChangeInput = (value: Schema.JsonObject): RetailConsentChange | null =>
  Option.getOrNull(decodeChange(value));
