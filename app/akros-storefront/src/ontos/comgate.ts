import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import type { MarketCurrency } from "@app/merchandise-storefront-contracts/market-offers";
import { Option, Schema } from "effect";
import type { ComgateConfig } from "./config";

/**
 * Comgate card payments of the AKROS storefront (REST v2), per https://apidoc.comgate.cz/en/api/rest/ and
 * https://apidoc.comgate.cz/en/push-notifikace. The adapter in app/verticals/payment/src/integrations/comgate is the
 * reference; this module is the storefront's own client because the storefront talks to OntOS only through the
 * Storefront API. It holds no state and writes no order: the routes decide what the owner records.
 */

/** Comgate REST v2 origin. The tests point the client at a fake server through the `baseUrl` argument. */
export const COMGATE_BASE_URL = "https://payments.comgate.cz";

/** The plain-text acknowledgement Comgate's push expects (HTTP 2xx is the success; this is its documented body). */
export const COMGATE_NOTIFY_ACKNOWLEDGED = "code=0&message=OK";

const ComgateCurrencySchema = Schema.Literals(["CZK", "EUR", "PLN"]);
type ComgateCurrency = typeof ComgateCurrencySchema.Type;
export const isComgateCurrency = Schema.is(ComgateCurrencySchema);

/** Official Comgate create limits per currency in minor units (https://apidoc.comgate.cz/en/api/rest/). */
const COMGATE_PRICE_RANGES = {
  CZK: { max: 100_000_000, min: 100 },
  EUR: { max: 4_000_000, min: 10 },
  PLN: { max: 17_000_000, min: 100 },
} as const satisfies Readonly<
  Record<ComgateCurrency, { readonly max: number; readonly min: number }>
>;
/** Comgate asks for the country matching the currency (CZ+CZK, SK+EUR, PL+PLN). */
const COMGATE_COUNTRY = {
  CZK: "CZ",
  EUR: "SK",
  PLN: "PL",
} as const satisfies Record<ComgateCurrency, string>;
/** Merchant label the payer sees on the Comgate page (1..16 characters). */
const COMGATE_LABEL = "AKROS";
const TRANS_ID = /^[A-Za-z0-9._~-]{1,64}$/u;

/** The payment outcome OntOS may record. Only PAID is a payment. */
export type ComgateOutcome = "PAID" | "CANCELLED" | "PENDING" | "FAILED";

/**
 * Only an explicit failure ends an attempt. An unknown status must not authorize a retry or a change to COD.
 */
export const mapComgateStatus = (status: string): ComgateOutcome | undefined => {
  switch (status) {
    case "PAID": {
      return "PAID";
    }
    case "CANCELLED": {
      return "CANCELLED";
    }
    case "PENDING":
    case "AUTHORIZED": {
      return "PENDING";
    }
    case "FAILED": {
      return "FAILED";
    }
    default: {
      return undefined;
    }
  }
};

const MerchantSchema = Schema.Union([Schema.String, Schema.Int]);
/** Comgate prints `test` as a JSON boolean on create and as the text "true"/"false" on status and push. */
const TestFlagSchema = Schema.Union([Schema.Boolean, Schema.Literals(["true", "false"])]);
const isTestFlag = (value: boolean | "true" | "false"): boolean =>
  value === true || value === "true";

const CreateAnswerSchema = Schema.Struct({
  code: Schema.Int,
  message: Schema.String,
  redirect: Schema.optionalKey(Schema.String),
  transId: Schema.optionalKey(Schema.String),
});
const decodeCreateAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(CreateAnswerSchema));

const StatusFoundSchema = Schema.Struct({
  code: Schema.Literal(0),
  curr: Schema.String,
  merchant: Schema.optionalKey(MerchantSchema),
  message: Schema.String,
  price: Schema.String,
  refId: Schema.String,
  status: Schema.String,
  test: TestFlagSchema,
  transId: Schema.String,
});
const ResultErrorSchema = Schema.Struct({ code: Schema.Int, message: Schema.String });
const decodeStatusFound = Schema.decodeUnknownOption(Schema.fromJsonString(StatusFoundSchema));
const decodeResultError = Schema.decodeUnknownOption(Schema.fromJsonString(ResultErrorSchema));
export type ComgateStatusFound = typeof StatusFoundSchema.Type;

/** The push fields OntOS reads. `secret` is the shop secret in plain text: it is compared and never kept. */
const PushSchema = Schema.Struct({
  curr: Schema.String,
  merchant: MerchantSchema,
  price: Schema.String,
  refId: Schema.String,
  secret: Schema.String.check(Schema.isMinLength(1)),
  status: Schema.String,
  test: TestFlagSchema,
  transId: Schema.String,
});
const decodePushJson = Schema.decodeUnknownOption(Schema.fromJsonString(PushSchema));
export type ComgatePush = typeof PushSchema.Type;

/** Thrown when Comgate cannot answer or answers something this module cannot read: the outcome is then unknown. */
export class ComgateUnavailableError extends Error {
  override readonly name = "ComgateUnavailableError";
}

/** A Comgate call that does not answer within this time is unavailable, so the outcome is unknown. */
const COMGATE_TIMEOUT_MS = 10_000;

const authorizationOf = (config: ComgateConfig) => {
  const credentials = `${config.merchant}:${config.secret}`;
  return `Basic ${Buffer.from(credentials, "utf-8").toString("base64")}`;
};

/** The body of a Comgate answer; a server error is unavailable and never read as an answer. */
const answerTextOf = async (response: Response): Promise<string> => {
  if (response.status >= 500) {
    throw new ComgateUnavailableError("Comgate answered with a server error");
  }
  return await response.text();
};

const sha256 = (text: string) => createHash("sha256").update(text, "utf-8").digest();

/** Compares two secrets through their fixed-length digests, so the length of the presented value does not leak. */
const sameSecret = (presented: string, expected: string): boolean =>
  timingSafeEqual(sha256(presented), sha256(expected));

const mediaTypeOf = (contentType: string | null): string =>
  (contentType ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";

/** A form body with a repeated key is ambiguous and refused, as the adapter does. */
const decodePushForm = (text: string): Option.Option<unknown> => {
  const params = new URLSearchParams(text);
  const keys = [...params.keys()];
  if (new Set(keys).size !== keys.length) {
    return Option.none();
  }
  return Option.some(Object.fromEntries(params));
};

const decodePushBody = (contentType: string | null, text: string): Option.Option<ComgatePush> => {
  const media = mediaTypeOf(contentType);
  if (media === "application/json") {
    return decodePushJson(text);
  }
  if (media === "application/x-www-form-urlencoded") {
    return Option.flatMap(decodePushForm(text), Schema.decodeUnknownOption(PushSchema));
  }
  return Option.none();
};

export type ComgatePushVerdict =
  | { readonly ok: true; readonly push: ComgatePush }
  | {
      readonly ok: false;
      readonly reason:
        | "MALFORMED"
        | "SECRET_MISMATCH"
        | "MERCHANT_MISMATCH"
        | "ENVIRONMENT_MISMATCH";
    };

/**
 * Verifies a push the way Comgate defines it: the body must decode, the shop secret must match, the merchant must be
 * this storefront's, and the test flag must be this storefront's mode. A verified push only says which transaction to
 * ask about; the status is always read again with `readComgateStatus` and that answer decides.
 */
export const verifyComgatePush = (
  body: { readonly contentType: string | null; readonly text: string },
  config: ComgateConfig,
): ComgatePushVerdict => {
  const decoded = decodePushBody(body.contentType, body.text);
  if (Option.isNone(decoded)) {
    return { ok: false, reason: "MALFORMED" };
  }
  const push = decoded.value;
  if (!sameSecret(push.secret, config.secret)) {
    return { ok: false, reason: "SECRET_MISMATCH" };
  }
  if (String(push.merchant) !== config.merchant) {
    return { ok: false, reason: "MERCHANT_MISMATCH" };
  }
  if (isTestFlag(push.test) !== config.test) {
    return { ok: false, reason: "ENVIRONMENT_MISMATCH" };
  }
  return { ok: true, push };
};

export type ComgateCreateAnswer =
  | { readonly _tag: "CREATED"; readonly redirect: string; readonly transId: string }
  | { readonly _tag: "REFUSED"; readonly code: number; readonly message: string };

export interface ComgateReturnUrls {
  readonly cancelled: string;
  readonly paid: string;
  readonly pending: string;
}

/**
 * Creates one payment (POST /v2.0/payment.json) and returns the redirect URL the shopper must visit. Comgate has no
 * idempotency key: call it once per payment attempt, and only after the owner has recorded the order to be paid.
 * A `code` other than 0 is a refusal (nothing was created); a missing answer is unavailable (the outcome is unknown).
 */
export const createComgatePayment = async (
  config: ComgateConfig,
  input: {
    readonly amountMinor: number;
    readonly currency: MarketCurrency;
    readonly email: string;
    readonly fullName: string;
    readonly orderNumber: string;
    readonly returnUrls: ComgateReturnUrls;
  },
  baseUrl: string = COMGATE_BASE_URL,
): Promise<ComgateCreateAnswer> => {
  if (!isComgateCurrency(input.currency)) {
    return { _tag: "REFUSED", code: -1, message: "unsupported Comgate currency" };
  }
  const range = COMGATE_PRICE_RANGES[input.currency];
  if (
    !Number.isInteger(input.amountMinor) ||
    input.amountMinor < range.min ||
    input.amountMinor > range.max
  ) {
    return { _tag: "REFUSED", code: -1, message: "amount out of the Comgate range" };
  }
  const payload = {
    country: COMGATE_COUNTRY[input.currency],
    curr: input.currency,
    email: input.email,
    fullName: input.fullName,
    label: COMGATE_LABEL,
    method: "CARD_ALL",
    price: input.amountMinor,
    refId: input.orderNumber,
    test: config.test,
    url_cancelled: input.returnUrls.cancelled,
    url_paid: input.returnUrls.paid,
    url_pending: input.returnUrls.pending,
  };
  const response = await fetch(`${baseUrl}/v2.0/payment.json`, {
    body: JSON.stringify(payload),
    headers: {
      accept: "application/json",
      authorization: authorizationOf(config),
      "content-type": "application/json",
    },
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(COMGATE_TIMEOUT_MS),
  });
  const answer = decodeCreateAnswer(await answerTextOf(response));
  if (Option.isNone(answer)) {
    throw new ComgateUnavailableError("Comgate create answer is unreadable");
  }
  const { code, message, redirect, transId } = answer.value;
  if (code !== 0) {
    return { _tag: "REFUSED", code, message };
  }
  if (transId === undefined || !TRANS_ID.test(transId) || redirect === undefined) {
    throw new ComgateUnavailableError(
      "Comgate create answer lacks the transaction or the redirect",
    );
  }
  const redirectUrl = URL.parse(redirect);
  if (redirectUrl?.protocol !== "https:") {
    throw new ComgateUnavailableError("Comgate redirect is not an https URL");
  }
  return { _tag: "CREATED", redirect, transId };
};

export type ComgateLookup =
  | { readonly _tag: "FOUND"; readonly payment: ComgateStatusFound }
  | { readonly _tag: "PROVIDER_ERROR"; readonly code: number };

/** Reads the status of one transaction (GET /v2.0/payment/transId/{id}.json), server to server. */
export const readComgateStatus = async (
  config: ComgateConfig,
  transId: string,
  baseUrl: string = COMGATE_BASE_URL,
): Promise<ComgateLookup> => {
  if (!TRANS_ID.test(transId)) {
    throw new ComgateUnavailableError("Comgate transaction id is not valid");
  }
  const response = await fetch(`${baseUrl}/v2.0/payment/transId/${transId}.json`, {
    headers: { accept: "application/json", authorization: authorizationOf(config) },
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(COMGATE_TIMEOUT_MS),
  });
  const text = await answerTextOf(response);
  const found = decodeStatusFound(text);
  if (response.ok && Option.isSome(found)) {
    return { _tag: "FOUND", payment: found.value };
  }
  const failure = decodeResultError(text);
  if (Option.isSome(failure) && failure.value.code !== 0) {
    return { _tag: "PROVIDER_ERROR", code: failure.value.code };
  }
  throw new ComgateUnavailableError("Comgate status answer is unreadable");
};

/** Cancels one still pending transaction (DELETE /v2.0/payment/transId/{id}.json), so nobody can pay it any more. */
export const cancelComgatePayment = async (
  config: ComgateConfig,
  transId: string,
  baseUrl: string = COMGATE_BASE_URL,
): Promise<void> => {
  const response = await fetch(`${baseUrl}/v2.0/payment/transId/${transId}.json`, {
    headers: { accept: "application/json", authorization: authorizationOf(config) },
    method: "DELETE",
    redirect: "manual",
    signal: AbortSignal.timeout(COMGATE_TIMEOUT_MS),
  });
  const answer = decodeResultError(await answerTextOf(response));
  if (Option.isNone(answer) || answer.value.code !== 0) {
    throw new ComgateUnavailableError("Comgate did not cancel the payment");
  }
};

export interface ComgateExpectation {
  readonly currency: MarketCurrency;
  readonly orderNumber: string;
  readonly totalMinor: number;
  readonly transId: string;
}

export type ComgateVerdict =
  | { readonly _tag: "OUTCOME"; readonly outcome: ComgateOutcome }
  | {
      readonly _tag: "MISMATCH";
      readonly reason: "TRANSACTION" | "ORDER" | "MERCHANT" | "ENVIRONMENT" | "AMOUNT" | "STATUS";
    };

/**
 * Decides what a status read proves for one order. Identity fields (transaction, order reference, merchant, mode) must
 * match for every outcome. A PAID status is recorded only when the amount and currency are the order's too; anything
 * else is a mismatch, which the caller answers with an error and records nothing.
 */
export const verifyComgateStatus = (
  payment: ComgateStatusFound,
  expected: ComgateExpectation,
  config: ComgateConfig,
): ComgateVerdict => {
  if (payment.transId !== expected.transId) {
    return { _tag: "MISMATCH", reason: "TRANSACTION" };
  }
  if (payment.refId !== expected.orderNumber) {
    return { _tag: "MISMATCH", reason: "ORDER" };
  }
  if (payment.merchant !== undefined && String(payment.merchant) !== config.merchant) {
    return { _tag: "MISMATCH", reason: "MERCHANT" };
  }
  if (isTestFlag(payment.test) !== config.test) {
    return { _tag: "MISMATCH", reason: "ENVIRONMENT" };
  }
  if (!isComgateCurrency(expected.currency)) {
    return { _tag: "MISMATCH", reason: "AMOUNT" };
  }
  const outcome = mapComgateStatus(payment.status);
  if (outcome === undefined) {
    return { _tag: "MISMATCH", reason: "STATUS" };
  }
  if (
    outcome === "PAID" &&
    (payment.curr !== expected.currency || payment.price !== String(expected.totalMinor))
  ) {
    return { _tag: "MISMATCH", reason: "AMOUNT" };
  }
  return { _tag: "OUTCOME", outcome };
};
