/** The confirmation query parameter carrying the placement's signed gateway session, used once. */
export const PAYMENT_SESSION_PARAM = "payment";

/**
 * Where a placed order goes: its confirmation page. An online payment carries the placement's gateway session along,
 * so the confirmation (not the emptied cart) is the page the shopper returns to from the gateway.
 */
export const placedOrderHref = (orderId: string, paymentRedirectUrl?: string) => {
  const query = new URLSearchParams({ order: orderId });
  const token =
    paymentRedirectUrl === undefined
      ? null
      : new URL(paymentRedirectUrl, window.location.origin).searchParams.get("token");
  if (token !== null && token !== "") {
    query.set(PAYMENT_SESSION_PARAM, token);
  }
  return `/potvrzeni-objednavky?${query.toString()}`;
};
