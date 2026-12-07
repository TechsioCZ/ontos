import { CheckoutRejectionError } from "./checkout-rejection-error";

export class CheckoutPriceError extends CheckoutRejectionError {
  override name = "CheckoutPriceError";
}
