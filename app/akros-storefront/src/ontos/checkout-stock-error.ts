import { CheckoutRejectionError } from "./checkout-rejection-error";

export class CheckoutStockError extends CheckoutRejectionError {
  override name = "CheckoutStockError";
}
