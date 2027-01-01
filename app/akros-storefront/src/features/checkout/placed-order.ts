/** The confirmation query parameter carrying the placement's gateway session, used once: signed for the demo gateway. */
export const PAYMENT_SESSION_PARAM = "payment";

/**
 * Where a placed order goes: its confirmation page. An online payment carries the placement's gateway session along,
 * so the confirmation (not the emptied cart) is the page the shopper returns to from the gateway.
 */
export const placedOrderHref = (orderId: string, paymentRedirectUrl?: string) => {
  const query = new URLSearchParams({ order: orderId });
  const target =
    paymentRedirectUrl === undefined
      ? undefined
      : new URL(paymentRedirectUrl, window.location.origin).searchParams;
  const token = target?.get("token") ?? target?.get(PAYMENT_SESSION_PARAM) ?? null;
  if (token !== null && token !== "") {
    query.set(PAYMENT_SESSION_PARAM, token);
  }
  return `/potvrzeni-objednavky?${query.toString()}`;
};
