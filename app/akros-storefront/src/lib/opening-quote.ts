import { Option, Schema } from "effect";

/**
 * A cart page needs the account's carts and the owner's verdict on the active one. The browser asks for both in its one
 * cart request: the answer's first line is the carts, the second line the verdict, as soon as each is known.
 */
export const OPENING_QUOTE_HEADER = "x-akros-cart-quote";

/** The delivery and payment the shopper chose for a cart in this tab; none until they choose. */
export interface CheckoutChoice {
  readonly deliveryId: string;
  readonly paymentMethodId: string;
}
export const NO_CHOICE: CheckoutChoice = { deliveryId: "", paymentMethodId: "" };

const choicesSchema = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({ deliveryId: Schema.String, paymentMethodId: Schema.String }),
  ),
);
const decodeChoices = Schema.decodeUnknownOption(choicesSchema);

export const encodeChoices = (choices: Readonly<Record<string, CheckoutChoice>>) =>
  encodeURIComponent(JSON.stringify(choices));
/** The choices by cart id, or null when the request does not ask for a verdict. */
export const requestedChoices = (header: string | null) => {
  if (header === null) {
    return null;
  }
  try {
    return Option.getOrNull(decodeChoices(decodeURIComponent(header)));
  } catch {
    return null;
  }
};

/**
 * The checked cart belongs to a signed-in customer. A session refused meanwhile then fails the check: without this
 * claim it is a guest's or an unfinished registration's, which is quoted at the public prices.
 */
export const CUSTOMER_CART_HEADER = "x-akros-customer-cart";

/** The second line when the verdict could not be reached: the page says so and offers to try again. */
export const FAILED_QUOTE = { failed: true } as const;
