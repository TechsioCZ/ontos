import { MarketCurrencySchema } from "@app/merchandise-storefront-contracts/market-offers";
import "server-only";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Option, Schema } from "effect";
import { getConfig, onlinePaymentGateway } from "./config";
import { storefrontAction, storefrontRead } from "./gateway";
import type { Shopper } from "./gateway";
import { localizeHref } from "./market-href";
import { DEFAULT_MARKET_LOCALE, isLocaleSegment } from "./market-locale";
import { COMGATE_PAYMENT_START, isOnlinePaymentDue } from "./order-model";
import type { OnlinePaymentOrder } from "./order-model";
import type { OperationOptions } from "@ontos/storefront-runtime";

const tokenSchema = Schema.Struct({
  currency: MarketCurrencySchema,
  exp: Schema.Int,
  locale: Schema.String.check(Schema.isPattern(/^[a-z]{2,3}$/u)),
  orderId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{8,120}$/u)),
  orderNumber: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  totalMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type MockPaymentSession = typeof tokenSchema.Type;

const secret = () => {
  const value = getConfig().clientSecret;
  if (value === undefined || value === "") {
    throw new Error("Mock payment signing secret is not configured");
  }
  return value;
};

const sign = (encoded: string) =>
  createHmac("sha256", secret()).update(encoded).digest("base64url");

export const signMockPaymentToken = ({
  currency,
  locale,
  orderId,
  orderNumber,
  totalMinor,
}: Omit<MockPaymentSession, "exp">): string => {
  const session: MockPaymentSession = {
    currency,
    exp: Date.now() + 30 * 60 * 1000,
    locale,
    orderId,
    orderNumber,
    totalMinor,
  };
  const encoded = Buffer.from(JSON.stringify(session)).toString("base64url");
  return `${encoded}.${sign(encoded)}`;
};

/** The gateway page's query parameter that carries why OntOS recorded no payment outcome. */
export const MOCK_PAYMENT_REFUSAL_PARAM = "refused";
/** The refusals the gateway page explains to the shopper (a payment outage is a 503 instead). */
export const ShownPaymentRefusal = Schema.Literals(["not-found", "not-payable", "paid"]);
export const decodeShownPaymentRefusal = Schema.decodeUnknownOption(ShownPaymentRefusal);

/** The demo gateway page of one signed payment session, in its market's own path words. */
export const mockPaymentPath = (locale: string, token: string) =>
  localizeHref(`/platba/mock?token=${encodeURIComponent(token)}`, locale);

/**
 * The signed demo gateway URL of an order whose online payment is still due, for the order placement and for every
 * later "pay" request alike; undefined when nothing is to be paid online. `locale` is the browser's path locale.
 */
export const onlinePaymentRedirectUrl = (
  order: OnlinePaymentOrder,
  { currency, locale }: { currency: MockPaymentSession["currency"]; locale: string | null },
): string | undefined => {
  if (!isOnlinePaymentDue(order) || onlinePaymentGateway() !== "mock") {
    return undefined;
  }
  const pathLocale = isLocaleSegment(locale) ? locale : DEFAULT_MARKET_LOCALE;
  const token = signMockPaymentToken({
    currency,
    locale: pathLocale,
    orderId: order.orderId,
    orderNumber: order.orderNumber,
    totalMinor: order.totalMinor,
  });
  return mockPaymentPath(pathLocale, token);
};

/**
 * Where a just placed order is paid: the demo gateway's page, or its confirmation, which starts the Comgate payment by
 * itself (creating it needs the order proven again, and the confirmation is where the gateway returns to).
 */
export const placedPaymentRedirectUrl = (
  order: OnlinePaymentOrder,
  market: Parameters<typeof onlinePaymentRedirectUrl>[1],
): string | undefined => {
  if (onlinePaymentGateway() !== "comgate") {
    return onlinePaymentRedirectUrl(order, market);
  }
  return isOnlinePaymentDue(order)
    ? localizeHref(
        `/potvrzeni-objednavky?order=${encodeURIComponent(order.orderId)}&payment=${COMGATE_PAYMENT_START}`,
        isLocaleSegment(market.locale) ? market.locale : DEFAULT_MARKET_LOCALE,
      )
    : undefined;
};

export const verifyMockPaymentToken = (token: string): MockPaymentSession | null => {
  if (token.length === 0 || token.length > 4096) {
    return null;
  }
  const [encoded, signature, extra] = token.split(".");
  if (encoded === undefined || signature === undefined || extra !== undefined) {
    return null;
  }
  const expected = sign(encoded);
  const receivedBytes = Buffer.from(signature);
  const expectedBytes = Buffer.from(expected);
  if (
    receivedBytes.length !== expectedBytes.length ||
    !timingSafeEqual(receivedBytes, expectedBytes)
  ) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(encoded, "base64url").toString("utf-8"));
    const parsed = Schema.decodeUnknownOption(tokenSchema)(decoded);
    if (Option.isNone(parsed) || parsed.value.exp <= Date.now()) {
      return null;
    }
    return parsed.value;
  } catch {
    return null;
  }
};

/** Stable provider reference and invocation key for a mock outcome; retries replay the same command. */
export const mockPaymentReference = (token: string, outcome: string) => {
  const digest = createHash("sha256").update(`${outcome}:${token}`).digest("hex");
  const providerRef = `mock-${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  return { invocationKey: `sf-mock-${digest.slice(32, 64)}-${digest.slice(64, 88)}`, providerRef };
};

const decodeStart = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      market: Schema.optionalKey(
        Schema.Struct({
          currency: Schema.optionalKey(MarketCurrencySchema),
          marketId: Schema.optionalKey(Schema.String),
        }),
      ),
      orderId: Schema.String.check(Schema.isMinLength(1)),
      orderNumber: Schema.String.check(Schema.isMinLength(1)),
      outcome: Schema.Literal("PAYMENT_STARTED"),
      payer: Schema.optionalKey(Schema.Struct({ email: Schema.String, name: Schema.String })),
      payment: Schema.optionalKey(
        Schema.Struct({
          method: Schema.String,
          provider: Schema.optionalKey(Schema.String),
          providerRef: Schema.optionalKey(Schema.String),
          status: Schema.optionalKey(Schema.String),
        }),
      ),
      status: Schema.optionalKey(Schema.String),
      totalMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
    Schema.Struct({
      issues: Schema.Array(Schema.Struct({ code: Schema.String })),
      outcome: Schema.Literal("REJECTED"),
    }),
  ]),
);

/** Why OntOS refuses a payment command for an order: the same reasons open and record a payment. */
export type PaymentRefusal = "not-found" | "paid" | "not-payable" | "unavailable";
const RefusalCodeSchema = Schema.Literals([
  "NOT_FOUND",
  "ORDER_ALREADY_PAID",
  "ORDER_NOT_PAYABLE",
  "PAYMENT_UNAVAILABLE",
]);
const isRefusalCode = Schema.is(RefusalCodeSchema);
const refusals = {
  NOT_FOUND: "not-found",
  ORDER_ALREADY_PAID: "paid",
  ORDER_NOT_PAYABLE: "not-payable",
  PAYMENT_UNAVAILABLE: "unavailable",
} as const satisfies Record<typeof RefusalCodeSchema.Type, PaymentRefusal>;

/** The reason among the issue codes of a REJECTED owner answer; undefined when none of them is a payment refusal. */
export const paymentRefusalOf = (codes: readonly string[]): PaymentRefusal | undefined => {
  const code = codes.find(isRefusalCode);
  return code === undefined ? undefined : refusals[code];
};

/** Who asks to pay: a guest by the order's secret submission id, a customer by the account the portal session proves. */
export type PaymentStartProof =
  | { readonly clientRequestId: string }
  | { readonly customerAccountId: string; readonly shopper: Shopper };

/**
 * Opens the online payment of one placed order again, through the owner's storefront order Action
 * (`StartStorefrontPayment`): OntOS answers the order only to its own shopper and decides whether it can still be paid.
 * Nothing is written. Every press is its own invocation.
 */
export const startOnlinePayment = async (
  orderId: string,
  marketId: string | undefined,
  proof: PaymentStartProof,
  options: OperationOptions = {},
): Promise<
  | {
      order: OnlinePaymentOrder & {
        readonly currency: NonNullable<OnlinePaymentOrder["currency"]>;
      };
    }
  | { refused: PaymentRefusal }
> => {
  const command =
    "clientRequestId" in proof
      ? { _tag: "StartStorefrontPayment" as const, clientRequestId: proof.clientRequestId, orderId }
      : {
          _tag: "StartStorefrontPayment" as const,
          customerAccountId: proof.customerAccountId,
          orderId,
        };
  const answer = await storefrontAction(
    "/currency-aware/orders",
    { command, expectedRevision: 0 },
    `sf-pay-start-${randomUUID()}`,
    "shopper" in proof ? { ...options, shopper: proof.shopper } : options,
  );
  const decoded = Option.getOrUndefined(decodeStart(answer));
  if (decoded === undefined) {
    throw new Error("OntOS payment start answer is malformed");
  }
  if (decoded.outcome === "REJECTED") {
    const refused = paymentRefusalOf(decoded.issues.map((issue) => issue.code));
    if (refused === undefined) {
      throw new Error("OntOS refused the payment start for an unknown reason");
    }
    return { refused };
  }
  if (decoded.market?.marketId !== marketId) {
    // An order of another market is not this storefront market's to pay.
    return { refused: "not-found" };
  }
  return {
    order: {
      currency: decoded.market?.currency ?? "CZK",
      orderId: decoded.orderId,
      orderNumber: decoded.orderNumber,
      payer: decoded.payer,
      payment: decoded.payment,
      status: decoded.status,
      totalMinor: decoded.totalMinor,
    },
  };
};

const revisionSchema = Schema.Struct({ revision: Schema.Int });
const decodeRevision = Schema.decodeUnknownOption(revisionSchema);

/** The aggregate revision is read fresh; payment recording is order-scoped and never conflicts with it. */
export const readMockPaymentRevision = async (options: OperationOptions = {}): Promise<number> => {
  const raw = await storefrontRead(
    "/currency-aware/merchandise/records",
    { view: { storefront: true, storefrontCheckout: true } },
    options,
  );
  const decoded = decodeRevision(raw);
  if (Option.isNone(decoded)) {
    throw new Error("Storefront revision response is malformed");
  }
  return decoded.value.revision;
};
