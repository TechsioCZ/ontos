"use client";
import { useCartQuote } from "@/ontos/cart-revalidation";
import { useDictionary } from "@/ontos/market-context";
import type { CheckoutTotals } from "@/features/checkout/checkout-state";

/**
 * Net, VAT and the grand total are the owner's dry-run totals from the cart quote; the browser only adds up
 * displayed gross prices and never computes tax.
 */
export const useServerTotals = (local: CheckoutTotals) => {
  const cs = useDictionary();
  const quote = useCartQuote();
  if (quote?.enabled !== true) {
    return { note: "", status: "ready", totals: local };
  }
  const server =
    quote.status === "ready" && quote.quote?.canCheckout === true && !quote.quote.priceChanged
      ? quote.quote.totals
      : null;
  const pending = { ...local, net: null, vat: null };
  if (!server) {
    return {
      note:
        quote.status === "checking"
          ? cs.checkout.totalsNote.checking
          : cs.checkout.totalsNote.pending,
      status: quote.status === "checking" ? "checking" : "unavailable",
      totals: pending,
    };
  }
  // Goods-only totals while no supported shipping method is chosen yet.
  if (local.shipping !== null && server.shippingMinor === null) {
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
      total: server.totalMinor,
      vat: server.totalVatMinor,
    },
  };
};
