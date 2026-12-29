"use client";
import { useCart } from "@/features/cart/cart-provider";
import { useCheckout } from "./checkout-provider";
import { getCheckoutTotals } from "@/features/checkout/checkout-state";
import { formatCheckoutPrice, formatShippingEstimate } from "./checkout-format";
import { showsAmounts, useServerTotals } from "./server-totals";
import { useMoney, useDictionary } from "@/ontos/market-context";

export const CheckoutSummary = () => {
  const cs = useDictionary();
  const money = useMoney();
  const { cart } = useCart();
  const { draft, methods, paymentMethods } = useCheckout();
  const server = useServerTotals(getCheckoutTotals(cart, draft, methods, paymentMethods));
  const { status, totals } = server;
  const { shippingFromMinor } = totals;
  const amount = (minor: number | null) =>
    showsAmounts(status) && minor !== null ? formatCheckoutPrice(minor, money) : "—";
  return (
    <aside
      aria-busy={status === "checking" || status === "updating"}
      aria-labelledby="checkout-summary-title"
      className="rounded-sm bg-(--color-base) px-(--dimension-32) py-(--dimension-24)"
      data-sf-checkout-summary={status}
    >
      <h2
        className="mb-(--dimension-32) text-(length:--sf-checkout-heading-size) leading-(--sf-checkout-heading-leading) font-medium"
        id="checkout-summary-title"
      >
        {cs.checkout.summary.title}
      </h2>
      <dl
        className={`grid gap-(--dimension-24) text-(length:--dimension-16) font-medium transition-opacity ${status === "updating" ? "opacity-60" : ""}`}
      >
        <div className="grid gap-1 border-b border-(--color-border-primary) pb-4">
          {shippingFromMinor === undefined && (
            <div className="grid grid-cols-2 gap-3">
              <dt>{cs.checkout.summary.goods}</dt>
              <dd className="text-right">{amount(totals.subtotal)}</dd>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <dt>{cs.checkout.summary.delivery}</dt>
            {shippingFromMinor === undefined ? (
              <dd className="text-right">
                {totals.shipping === null
                  ? cs.checkout.summary.toBeChosen
                  : amount(totals.shipping + totals.payment)}
              </dd>
            ) : (
              <dd className="text-right" data-sf-toptrans-estimate>
                {formatShippingEstimate(shippingFromMinor, money, cs)}
              </dd>
            )}
          </div>
        </div>
        <div className="grid gap-1 border-b border-(--color-border-primary) pb-4">
          <div className="grid grid-cols-2 gap-3">
            <dt>{cs.checkout.summary.vat}</dt>
            <dd className="text-right">{amount(totals.vat)}</dd>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <dt>{cs.checkout.summary.net}</dt>
            <dd className="text-right">{amount(totals.net)}</dd>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <dt className="text-(length:--dimension-20)">
            {shippingFromMinor === undefined
              ? cs.checkout.summary.totalWithVat
              : cs.checkout.summary.goodsWithVat}
          </dt>
          <dd
            aria-live="polite"
            className="min-w-[min(100%,8ch)] text-right text-(length:--sf-checkout-total-size) leading-(--sf-checkout-heading-leading) font-extrabold"
          >
            {amount(totals.total)}
          </dd>
        </div>
      </dl>
      {shippingFromMinor !== undefined && (
        <p className="mt-3 text-sm">{cs.checkout.delivery.estimateNote}</p>
      )}
      <p className="mt-3 min-h-[2lh] text-xs text-(--color-fg-secondary)">
        {server.note === "" ? cs.checkout.summary.vatByOntos : server.note}
      </p>
    </aside>
  );
};
