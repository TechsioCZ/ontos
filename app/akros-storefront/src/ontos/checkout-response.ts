import { Option, Schema } from "effect";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import { QuoteTotalsSchema, ShippingFromMinorSchema } from "./cart-quote";
import { CheckoutMarketError } from "./checkout-market-error";
import { CheckoutPriceError } from "./checkout-price-error";
import { CheckoutRejectionError } from "./checkout-rejection-error";
import { CheckoutRequestRefusedError } from "./checkout-request-refused-error";
import { CheckoutStockError } from "./checkout-stock-error";
import { CheckoutTermsError } from "./checkout-terms-error";
import { isPaymentPagePath } from "./market-locale";

export { CheckoutMarketError } from "./checkout-market-error";
export { CheckoutPriceError } from "./checkout-price-error";
export { CheckoutRejectionError } from "./checkout-rejection-error";
export { CheckoutRequestRefusedError } from "./checkout-request-refused-error";
export { CheckoutStockError } from "./checkout-stock-error";
export { CheckoutTermsError } from "./checkout-terms-error";

/** Checkout errors of the current market (`useDictionary().checkout.errors`); Czech by default. */
type CheckoutErrors = Dictionary["checkout"]["errors"];

/** The Czech wording of `errors.saveUnconfirmed`. */
export const checkoutSaveError = cs.checkout.errors.saveUnconfirmed;

const rejectionCodes = new Set([
  "NOT_FOUND",
  "NOT_AVAILABLE",
  "VARIANT_REQUIRED",
  "OUT_OF_STOCK",
  "INSUFFICIENT_STOCK",
  "AVAILABILITY_UNKNOWN",
  "MINIMUM_QUANTITY",
  "MINIMUM_ORDER_VALUE",
  "PACKAGE_QUANTITY",
  "PRICE_CHANGED",
  "PRICE_UNAVAILABLE",
  "SHIPPING_PRICE_CHANGED",
  "PAYMENT_PRICE_CHANGED",
  "TOTAL_CHANGED",
  "INVALID_VAT_ID",
  "MARKET_UNAVAILABLE",
  "NOT_OFFERED_IN_MARKET",
]);
const rejectionIssue = Schema.Struct({
  code: Schema.optionalKey(Schema.Unknown),
  message: Schema.optionalKey(Schema.Unknown),
});
const isRejectionIssue = Schema.is(rejectionIssue);
const decodeRejection = Schema.decodeUnknownOption(
  Schema.Struct({
    issues: Schema.mutable(Schema.Array(Schema.Unknown)).check(Schema.isMinLength(1)),
  }),
);
const decodeStockMessage = Schema.decodeUnknownOption(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
);
const minor = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const freightFields = {
  shippingFromMinor: Schema.optionalKey(ShippingFromMinorSchema),
  shippingPriceMinor: Schema.optionalKey(minor),
};
const isUnchargedPayment = Schema.is(
  Schema.Struct({
    method: Schema.Literals(["BANK_TRANSFER_ADVANCE", "CASH_ON_DELIVERY"]),
    priceMinor: Schema.optionalKey(Schema.Literal(0)),
  }),
);
/** A provisional order cannot include a freight charge, a payment fee or an online payment. */
export const isOrderFreight = Schema.is(
  Schema.Struct({
    ...freightFields,
    payment: Schema.optionalKey(Schema.Unknown),
    paymentMinor: Schema.optionalKey(Schema.Unknown),
    paymentRedirectUrl: Schema.optionalKey(Schema.Unknown),
  }).check(
    Schema.makeFilter(
      (order) =>
        order.shippingFromMinor === undefined ||
        (order.shippingPriceMinor === 0 &&
          (order.paymentMinor === undefined || order.paymentMinor === 0) &&
          (order.payment === undefined || isUnchargedPayment(order.payment)) &&
          order.paymentRedirectUrl === undefined),
    ),
  ),
);
// Read the envelope before validating fields so the outcome keeps its original refusal precedence.
const orderEnvelope = Schema.declare(
  Schema.is(
    Schema.Struct({
      outcome: Schema.optionalKey(Schema.Unknown),
      paymentRedirectUrl: Schema.optionalKey(
        Schema.String.check(
          Schema.makeFilter(
            (href) => isPaymentPagePath(href) || "Not a payment page of this storefront",
          ),
        ),
      ),
    }),
  ),
);
const orderResponse = Schema.Struct({
  ...freightFields,
  orderId: Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0)),
  orderNumber: Schema.String.check(Schema.makeFilter((value) => value.trim().length > 0)),
  totalMinor: minor,
  totalVatMinor: minor,
}).check(Schema.makeFilter((value) => value.totalVatMinor <= value.totalMinor));
const decodeOrderResponse = Schema.decodeUnknownOption(orderResponse);
const checkoutQuote = Schema.Struct({
  canCheckout: Schema.Boolean,
  issues: Schema.mutable(Schema.Array(Schema.String)),
  priceChanged: Schema.Boolean,
  totals: Schema.optional(Schema.NullOr(QuoteTotalsSchema)),
}).check(
  Schema.makeFilter(
    (value) => !value.canCheckout || (!value.priceChanged && value.issues.length === 0),
  ),
);
// Validation retains the original quote, including owner extras and optional properties.
const checkoutQuoteResponse = Schema.declare(Schema.is(checkoutQuote));

/** Only bounded owner-authored stock messages are shown; other upstream text stays hidden. */
const stockMessage = (
  issues: readonly (typeof rejectionIssue.Type)[],
  errors: CheckoutErrors,
): string | undefined => {
  const messages = issues.flatMap((issue) =>
    ["OUT_OF_STOCK", "INSUFFICIENT_STOCK"].includes(String(issue.code))
      ? Option.toArray(decodeStockMessage(issue.message))
      : [],
  );
  return messages.length > 0 ? errors.stockAdjust(messages.join(" ")) : undefined;
};

const json = async <A>(
  response: Response,
  errors: CheckoutErrors,
  schema: Schema.Decoder<A>,
): Promise<A> => {
  // Never display an arbitrary upstream body, JSON parser or browser/network exception.
  if (response.status === 409) {
    const rejection = decodeRejection(await response.json().catch(() => null));
    if (
      Option.isSome(rejection) &&
      rejection.value.issues.every(
        (issue): issue is typeof rejectionIssue.Type =>
          isRejectionIssue(issue) && rejectionCodes.has(String(issue.code)),
      )
    ) {
      const { issues } = rejection.value;
      if (issues.some((issue) => issue.code === "MINIMUM_ORDER_VALUE")) {
        throw new CheckoutRejectionError(errors.minimumGoods);
      }
      if (issues.some((issue) => issue.code === "INVALID_VAT_ID")) {
        throw new CheckoutRejectionError(errors.invalidVatId, "vatId");
      }
      if (issues.some((issue) => String(issue.code) === "PRICE_CHANGED")) {
        throw new CheckoutPriceError(errors.ownerPriceChanged);
      }
      if (
        issues.some((issue) =>
          ["SHIPPING_PRICE_CHANGED", "PAYMENT_PRICE_CHANGED", "TOTAL_CHANGED"].includes(
            String(issue.code),
          ),
        )
      ) {
        throw new CheckoutTermsError(errors.termsChanged);
      }
      if (issues.some((issue) => String(issue.code) === "MARKET_UNAVAILABLE")) {
        throw new CheckoutMarketError(errors.marketClosed);
      }
      if (issues.some((issue) => String(issue.code) === "NOT_OFFERED_IN_MARKET")) {
        throw new CheckoutRejectionError(errors.notOfferedInMarket);
      }
      if (
        issues.some((issue) => ["OUT_OF_STOCK", "INSUFFICIENT_STOCK"].includes(String(issue.code)))
      ) {
        throw new CheckoutStockError(stockMessage(issues, errors) ?? errors.stockUnavailable);
      }
      throw new CheckoutRejectionError(errors.ownerRejected);
    }
  }
  if (response.status === 400) {
    throw new CheckoutRequestRefusedError(errors.saveUnconfirmed);
  }
  if (!response.ok) {
    throw new Error(errors.saveUnconfirmed);
  }
  const decoded = Schema.decodeUnknownOption(schema)(
    await response.json().catch(() => {
      throw new Error(errors.saveUnconfirmed);
    }),
  );
  if (Option.isNone(decoded)) {
    throw new Error(errors.saveUnconfirmed);
  }
  return decoded.value;
};

export const readOrderResponse = async (
  response: Response,
  errors: CheckoutErrors = cs.checkout.errors,
) => {
  const body = await json(response, errors, orderEnvelope);
  // Keep the owner's String() comparison (including malformed-code failures) at this boundary.
  if (!["PLACED", "REPLAYED"].includes(String(body.outcome))) {
    throw new Error(errors.saveUnconfirmed);
  }
  const decoded = decodeOrderResponse(body);
  if (Option.isNone(decoded) || !isOrderFreight(body)) {
    throw new Error(errors.saveUnconfirmed);
  }
  return {
    ...decoded.value,
    paymentRedirectUrl: body.paymentRedirectUrl,
  };
};

export const readCheckoutQuote = async (
  response: Response,
  errors: CheckoutErrors = cs.checkout.errors,
) => await json(response, errors, checkoutQuoteResponse);
