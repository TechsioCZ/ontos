import { MarketCurrencySchema } from "@app/merchandise-storefront-contracts/market-offers";
import "server-only";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Option, Schema } from "effect";
import { getConfig } from "./config";
import { storefrontRead } from "./gateway";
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
