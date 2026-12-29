import { Option, Schema } from "effect";
import { flow } from "effect/Function";

const nonBlank = Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0));
const version = nonBlank.check(Schema.isMaxLength(100));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const projection = Schema.Struct({
  decision: Schema.Literals(["ABSENT", "GRANTED", "WITHDRAWN"]),
  notice: Schema.Struct({
    language: nonBlank,
    noticeVersionId: version,
    wording: nonBlank,
  }),
  revision,
}).check(Schema.makeFilter((value) => (value.decision === "ABSENT") === (value.revision === 0)));
export type CustomerNewsletterConsent = typeof projection.Type;
export const isCustomerNewsletterConsent = Schema.is(projection);

const consentChoice = Schema.Struct({
  decision: Schema.Literals(["GRANTED", "WITHDRAWN"]),
  expectedRevision: revision,
  noticeAcknowledged: Schema.Boolean,
  noticeVersionId: version,
  requestId: Schema.String.check(Schema.isUUID()),
}).check(Schema.makeFilter((choice) => choice.decision !== "GRANTED" || choice.noticeAcknowledged));

// Identity and scope always come from the admitted customer, never the browser.
export const customerConsentInput = flow(
  Schema.decodeUnknownOption(consentChoice),
  Option.getOrNull,
);

export const confirmsNewsletterChoice = (
  consent: CustomerNewsletterConsent,
  choice: Pick<typeof consentChoice.Type, "decision" | "expectedRevision" | "noticeVersionId">,
) =>
  consent.decision === choice.decision &&
  consent.revision === choice.expectedRevision + 1 &&
  consent.notice.noticeVersionId === choice.noticeVersionId;
