/** OntOS confirmed that no order of the submission exists: the submission is released, nothing was ordered. */
export class OrderNotPlacedError extends Error {
  override name = "OrderNotPlacedError";
}
