import { MarketCurrencySchema } from "@app/merchandise-storefront-contracts/market-offers";
import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Option, Schema } from "effect";
import { getConfig } from "./config";
import { storefrontRead } from "./gateway";
import { DEFAULT_MARKET_LOCALE, isLocaleSegment, localizeHref } from "./market-locale";
import { isOnlinePaymentDue } from "./order-model";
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
/** The order was cancelled: the owner refuses its payment (ORDER_NOT_PAYABLE). */
export const NOT_PAYABLE = "not-payable";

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
  if (!isOnlinePaymentDue(order)) {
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

const decodeGuestReceipt = Schema.decodeUnknownOption(
  Schema.Struct({
    orders: Schema.Array(
      Schema.Struct({
        channel: Schema.optionalKey(Schema.String),
        clientRequestId: Schema.optionalKey(Schema.String),
        id: Schema.String,
        market: Schema.optionalKey(Schema.Struct({ marketId: Schema.String })),
        number: Schema.String,
        payment: Schema.optionalKey(
          Schema.Struct({ method: Schema.String, status: Schema.optionalKey(Schema.String) }),
        ),
        status: Schema.String,
        totalMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
    ),
  }),
);

/**
 * A guest's own order, proven by the secret submission id the storefront generated for it (the owner's guest receipt
 * read): null unless it is this storefront order of the request's market.
 */
export const readGuestPaymentOrder = async (
  {
    clientRequestId,
    marketId,
    orderId,
  }: { clientRequestId: string; marketId: string | undefined; orderId: string },
  options: OperationOptions = {},
): Promise<OnlinePaymentOrder | null> => {
  const raw = await storefrontRead(
    "/merchandise/records",
    {
      view: {
        includeCategories: false,
        limit: 0,
        orderClientRequestId: clientRequestId,
        ordersLimit: 1,
        storefront: true,
      },
    },
    options,
  );
  const receipt = Option.getOrUndefined(decodeGuestReceipt(raw));
  if (receipt === undefined || receipt.orders.length > 1) {
    throw new Error("OntOS order receipt response is malformed");
  }
  const [order] = receipt.orders;
  if (
    order === undefined ||
    order.id !== orderId ||
    order.clientRequestId !== clientRequestId ||
    order.channel !== "STOREFRONT" ||
    order.market?.marketId !== marketId
  ) {
    return null;
  }
  return {
    orderId: order.id,
    orderNumber: order.number,
    payment: order.payment,
    status: order.status,
    totalMinor: order.totalMinor,
  };
};

const revisionSchema = Schema.Struct({ revision: Schema.Int });
const decodeRevision = Schema.decodeUnknownOption(revisionSchema);

/** The aggregate revision is read fresh; payment recording is order-scoped and never conflicts with it. */
export const readMockPaymentRevision = async (options: OperationOptions = {}): Promise<number> => {
  const raw = await storefrontRead(
    "/merchandise/records",
    { view: { storefront: true, storefrontCheckout: true } },
    options,
  );
  const decoded = decodeRevision(raw);
  if (Option.isNone(decoded)) {
    throw new Error("Storefront revision response is malformed");
  }
  return decoded.value.revision;
};
