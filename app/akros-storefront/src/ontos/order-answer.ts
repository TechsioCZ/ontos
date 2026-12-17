import { Schema } from "effect";
import "server-only";
import { MARKET_LOCALE_HEADER } from "./market-locale";
import { signMockPaymentToken } from "./mock-payment";

/** An order OntOS placed for a submission, or answered again for the same submission id. */
const confirmedOrderSchema = Schema.Struct({
  orderId: Schema.String.check(Schema.isMinLength(1)),
  orderNumber: Schema.String.check(Schema.isMinLength(1)),
  outcome: Schema.Literals(["PLACED", "REPLAYED"]),
  payment: Schema.optionalKey(
    Schema.Struct({
      method: Schema.String,
      status: Schema.optionalKey(Schema.String),
    }),
  ),
  status: Schema.optionalKey(Schema.String),
  totalMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  totalVatMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export const isConfirmedOrder = Schema.is(confirmedOrderSchema);
export type ConfirmedOrder = typeof confirmedOrderSchema.Type;

/**
 * Where an online-payment order that still waits for payment continues: the signed mock hosted payment page, whether
 * the order was just placed or answered again (a lost answer, a settled submission). Undefined for any other order,
 * a cancelled one, or a payment already paid or cancelled.
 */
export const onlinePaymentRedirectUrl = (
  request: Request,
  order: ConfirmedOrder,
  market: { readonly currency: "CZK" | "EUR" | "PLN" },
): string | undefined => {
  if (
    order.payment?.method !== "ONLINE_GATEWAY" ||
    order.status === "CANCELLED" ||
    order.payment.status === "PAID" ||
    order.payment.status === "CANCELLED"
  ) {
    return undefined;
  }
  const rawLocale = request.headers.get(MARKET_LOCALE_HEADER) ?? "cs";
  const locale = /^[a-z]{2,3}$/u.test(rawLocale) ? rawLocale : "cs";
  const token = signMockPaymentToken({
    currency: market.currency,
    locale,
    orderId: order.orderId,
    orderNumber: order.orderNumber,
    totalMinor: order.totalMinor,
  });
  return `/${locale}/platba/mock?token=${encodeURIComponent(token)}`;
};
