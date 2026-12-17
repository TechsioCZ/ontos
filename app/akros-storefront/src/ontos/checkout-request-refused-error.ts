/**
 * The storefront refused the order request itself (400) before asking OntOS, so the request says nothing about
 * whether an earlier send of the same submission was placed: only OntOS can tell, by its submission id.
 */
export class CheckoutRequestRefusedError extends Error {
  override name = "CheckoutRequestRefusedError";
}
