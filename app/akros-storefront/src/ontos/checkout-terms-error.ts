import { CheckoutRejectionError } from "./checkout-rejection-error";

/** OntOS refused the order because the shipping price or payment fee differs from the one the shopper was shown. */
export class CheckoutTermsError extends CheckoutRejectionError {
  override name = "CheckoutTermsError";
}
