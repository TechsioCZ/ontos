import { CheckoutRejectionError } from "./checkout-rejection-error";

/** The market takes no orders now. That says nothing about an earlier send of the same submission. */
export class CheckoutMarketError extends CheckoutRejectionError {
  override name = "CheckoutMarketError";
}
