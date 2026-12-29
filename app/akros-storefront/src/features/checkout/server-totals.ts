"use client";
import { getCartSubtotal } from "@/features/cart/cart-state";
import { useCartQuote } from "@/ontos/cart-revalidation";
import { hasVerifiedPrices } from "@/ontos/cart-quote";
import type { Quote } from "@/ontos/cart-quote";
import { useDictionary } from "@/ontos/market-context";
import type { CheckoutTotals } from "@/features/checkout/checkout-state";

/**
 * - `ready`: the owner confirmed these amounts for the current cart, delivery and payment.
 * - `updating`: a new quote is being fetched; the amounts are the last ones the owner confirmed (shown, not confirmed).
 * - `checking`: a quote is being fetched and none was confirmed before.
 * - `unavailable`: the owner did not confirm the current cart.
 */
export type ServerTotalsStatus = "ready" | "updating" | "checking" | "unavailable";

/** The totals of a quote the owner priced, including a basket below the order minimum, else none. */
const acceptedTotals = (quote: Quote | null) =>
  quote !== null && hasVerifiedPrices(quote) ? (quote.totals ?? null) : null;

/** Amounts may be shown: confirmed, or the last confirmed ones while the next quote is on its way. */
export const showsAmounts = (status: ServerTotalsStatus) =>
  status === "ready" || status === "updating";

/**
 * Net, VAT and the grand total are the owner's dry-run totals from the cart quote; the browser only adds up
 * displayed gross prices and never computes tax. While a changed cart, delivery or payment is re-quoted, the last
 * confirmed amounts stay shown as `updating` (never dashes); only `ready` confirms the current scope.
 */
export interface ServerTotals {
  /** Why the amounts are not (yet) confirmed; empty when they are. */
  note: string;
  status: ServerTotalsStatus;
  totals: CheckoutTotals;
}

export const useServerTotals = (local: CheckoutTotals): ServerTotals => {
  const cs = useDictionary();
  const quote = useCartQuote();
  if (quote?.enabled !== true) {
    return { note: "", status: "ready", totals: local };
  }
  const server = quote.status === "ready" ? acceptedTotals(quote.quote) : null;
  const pending = { ...local, net: null, vat: null };
  if (!server) {
    const last = quote.status === "checking" ? quote.lastQuote : null;
    const lastTotals = acceptedTotals(last);
    // Never carry provisional freight over to another delivery, or present the previous delivery as free freight.
    if (
      last !== null &&
      lastTotals !== null &&
      lastTotals.shippingFromMinor === local.shippingFromMinor
    ) {
      return {
        note: cs.checkout.totalsNote.updating,
        status: "updating",
        totals: {
          net: lastTotals.netMinor,
          payment: lastTotals.paymentMinor ?? local.payment,
          shipping: lastTotals.shippingMinor,
          shippingFromMinor: lastTotals.shippingFromMinor,
          subtotal: getCartSubtotal(last.cart),
          total: lastTotals.totalMinor,
          vat: lastTotals.totalVatMinor,
        },
      };
    }
    return {
      note:
        quote.status === "checking"
          ? cs.checkout.totalsNote.checking
          : cs.checkout.totalsNote.pending,
      status: quote.status === "checking" ? "checking" : "unavailable",
      totals: pending,
    };
  }
  // A goods-only quote without the selected freight terms cannot confirm the delivery.
  if (
    local.shipping !== null &&
    (server.shippingMinor === null || server.shippingFromMinor !== local.shippingFromMinor)
  ) {
    return {
      note: cs.checkout.totalsNote.deliveryUnconfirmed,
      status: "unavailable",
      totals: pending,
    };
  }
  return {
    note: "",
    status: "ready",
    totals: {
      ...local,
      net: server.netMinor,
      payment: server.paymentMinor ?? local.payment,
      shipping: server.shippingMinor ?? local.shipping,
      shippingFromMinor: server.shippingFromMinor,
      total: server.totalMinor,
      vat: server.totalVatMinor,
    },
  };
};
