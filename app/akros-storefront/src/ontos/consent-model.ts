import { Option, Schema } from "effect";
import { flow } from "effect/Function";

const version = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100));
const revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const projection = Schema.Struct({
  decision: Schema.Literals(["ABSENT", "GRANTED", "WITHDRAWN"]),
  notice: Schema.Struct({
    language: Schema.String.check(Schema.isMinLength(1)),
    noticeVersionId: version,
    wording: Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0)),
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
  requestId: Schema.String.check(
    Schema.isPattern(/^[\da-fA-F]{8}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{12}$/u),
  ),
}).check(Schema.makeFilter((choice) => choice.decision !== "GRANTED" || choice.noticeAcknowledged));

// Identity and scope always come from the admitted customer, never the browser.
export const customerConsentInput = flow(
  Schema.decodeUnknownOption(consentChoice),
  Option.getOrNull,
);
