/** A recognized owner rejection confirms that this attempt did not place an order. */
export class CheckoutRejectionError extends Error {
  readonly field: "vatId" | undefined;
  constructor(message: string, field?: "vatId") {
    super(message);
    this.field = field;
  }
  override name = "CheckoutRejectionError";
}
