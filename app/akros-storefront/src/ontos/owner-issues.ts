import { Schema } from "effect";
import type { Dictionary } from "@/i18n";
import { formatPrice } from "@/lib/format";
import type { MoneyFormat } from "@/lib/format";

/**
 * One issue of a merchandise `PlaceStorefrontOrder` verdict (dry run or real order). The owner writes `message` in
 * Czech; the storefront never shows it. It words the issue from the language-neutral `code` and the structured
 * fields in the request's market language instead.
 */
export interface OwnerIssue {
  availableQuantity?: number;
  code?: string;
  currentUnitPriceMinor?: number;
  expectedUnitPriceMinor?: number;
  message?: string;
  productId?: string;
  variantId?: string;
}

/** The merchandise contract uses MINIMUM_QUANTITY without a line reference for the basket minimum. */
export const isOrderMinimum = Schema.is(
  Schema.Struct({
    code: Schema.Literal("MINIMUM_QUANTITY"),
    productId: Schema.optional(Schema.Undefined),
    variantId: Schema.optional(Schema.Undefined),
  }),
);

/** What the storefront knows about the cart line an issue names (cart line or fresh catalog item). */
export interface OwnerIssueLine {
  label: string;
  minimumQuantity?: number;
  packageQuantity?: number;
  unit?: string;
}

const amount = Schema.is(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));
const positive = Schema.is(Schema.Finite.check(Schema.isGreaterThan(0)));

const shortStock = (
  messages: Dictionary["server"]["cart"],
  label: string,
  unit: string,
  availableQuantity: number | undefined,
): string => {
  if (positive(availableQuantity)) {
    return messages.insufficientStock(label, availableQuantity, unit);
  }
  return availableQuantity === 0 ? messages.outOfStock(label) : messages.stockShort(label);
};

const changedPrice = (
  issue: OwnerIssue,
  messages: Dictionary["server"]["cart"],
  label: string,
  money: MoneyFormat,
): string => {
  const { currentUnitPriceMinor, expectedUnitPriceMinor } = issue;
  if (!amount(expectedUnitPriceMinor) || !amount(currentUnitPriceMinor)) {
    return messages.priceChangedPlain(label);
  }
  return messages.priceChanged(
    label,
    formatPrice(expectedUnitPriceMinor, money),
    formatPrice(currentUnitPriceMinor, money),
  );
};

const changedShippingPrice = (
  price: number | undefined,
  t: Dictionary,
  money: MoneyFormat,
): string =>
  amount(price)
    ? t.server.cart.shippingPriceChanged(formatPrice(price, money))
    : t.server.orders.cartChanged;

const quantityMessage = (
  quantity: number | undefined,
  format: (label: string, quantity: number, unit: string) => string,
  messages: Dictionary["server"]["cart"],
  label: string,
  unit: string,
): string =>
  positive(quantity) ? format(label, quantity, unit) : messages.quantityRejected(label);

/** Issues worded the same whatever line or amount they carry. */
const fixedIssueText = (code: string, messages: Dictionary["server"]["cart"]): string | undefined =>
  ({
    MARKET_UNAVAILABLE: messages.marketUnavailable,
    PAYMENT_SHIPPING_MISMATCH: messages.paymentShippingMismatch,
    SHIPPING_UNAVAILABLE: messages.shippingUnavailable,
  })[code];

/** The issue in the market language; `line` is undefined when the issue names no known cart line. */
export const ownerIssueText = (
  issue: OwnerIssue,
  line: OwnerIssueLine | undefined,
  t: Dictionary,
  money: MoneyFormat,
): string => {
  const messages = t.server.cart;
  const { label: lineLabel, minimumQuantity, packageQuantity, unit = "" } = line ?? { label: "" };
  const label = lineLabel === "" ? messages.fallbackItem : lineLabel;
  const code = issue.code ?? "";
  const fixed = fixedIssueText(code, messages);
  if (fixed !== undefined) {
    return fixed;
  }
  switch (code) {
    case "NOT_FOUND":
    case "NOT_AVAILABLE":
    case "NOT_OFFERED_IN_MARKET": {
      return messages.notAvailable(label);
    }
    case "VARIANT_REQUIRED": {
      return messages.variantRequired(label);
    }
    case "OUT_OF_STOCK": {
      return messages.outOfStock(label);
    }
    case "INSUFFICIENT_STOCK": {
      return shortStock(messages, label, unit, issue.availableQuantity);
    }
    case "AVAILABILITY_UNKNOWN": {
      return messages.availabilityUnknown(label);
    }
    case "MINIMUM_QUANTITY": {
      return quantityMessage(minimumQuantity, messages.minimumQuantity, messages, label, unit);
    }
    case "PACKAGE_QUANTITY": {
      return quantityMessage(packageQuantity, messages.packageQuantity, messages, label, unit);
    }
    case "PRICE_UNAVAILABLE": {
      return messages.priceUnavailable(label, "");
    }
    case "PRICE_CHANGED": {
      return changedPrice(issue, messages, label, money);
    }
    case "SHIPPING_PRICE_CHANGED": {
      return changedShippingPrice(issue.currentUnitPriceMinor, t, money);
    }
    case "PAYMENT_PRICE_CHANGED": {
      return amount(issue.currentUnitPriceMinor)
        ? t.server.cart.paymentPriceChanged(formatPrice(issue.currentUnitPriceMinor, money))
        : t.server.orders.cartChanged;
    }
    default: {
      return messages.ownerRejected(label);
    }
  }
};
