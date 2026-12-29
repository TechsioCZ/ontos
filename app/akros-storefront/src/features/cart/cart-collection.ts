import { MAX_STOREFRONT_CART_LINES } from "@app/merchandise-storefront-contracts/order-quantity";
import type { CartLine, CartState } from "./cart-state";
import { addCartItems, cartLineKey, createEmptyCart } from "./cart-state";

export interface DefaultCartNames {
  readonly commission: string;
  readonly default: string;
}
export interface NamedCart {
  cart: CartState;
  id: string;
  name: string;
}
export interface CartCollection {
  activeCartId: string;
  carts: NamedCart[];
}
export const createGuestCart = (cart: CartState, name: string): CartCollection => ({
  activeCartId: "default",
  carts: [{ cart, id: "default", name }],
});
export const createCartCollection = (cart: CartState, names: DefaultCartNames): CartCollection => ({
  activeCartId: "default",
  carts: [
    { cart, id: "default", name: names.default },
    { cart: createEmptyCart(), id: "commission", name: names.commission },
  ],
});
export const snapshotCartCollection = (
  collection: CartCollection,
  cart: CartState,
): CartCollection => ({
  activeCartId: collection.activeCartId,
  carts: collection.carts.map((entry) =>
    entry.id === collection.activeCartId ? { ...entry, cart } : entry,
  ),
});

/** All or nothing: a move must never discard the part that did not fit. Cuts are indivisible. */
export const combineCarts = (
  target: CartState,
  items: CartLine[],
  backorders = false,
): CartState | null => {
  const { cart, notices } = addCartItems(
    target,
    items.filter((line) => line.cut === undefined),
    backorders,
  );
  if (notices.length) {
    return null;
  }
  for (const line of items) {
    if (line.cut === undefined) {
      continue;
    }
    if (cart.lines.some((other) => cartLineKey(other) === cartLineKey(line))) {
      return null;
    }
    cart.lines.push(line);
  }
  return cart.lines.length <= MAX_STOREFRONT_CART_LINES ? cart : null;
};
