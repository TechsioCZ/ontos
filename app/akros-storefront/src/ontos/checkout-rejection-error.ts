/** A recognized owner rejection confirms that this attempt did not place an order. */
export class CheckoutRejectionError extends Error {
  override name = "CheckoutRejectionError";
}
