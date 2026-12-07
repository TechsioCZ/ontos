import { Option, Result, Schema } from "effect";

import type { CartState } from "./cart-state";
import { createEmptyCart } from "./cart-state";
import { parseStoredCart } from "./cart-storage";

export const cartCollectionStorageKey = "akros-demo-carts-v1";
/** Names of the two cart slots a new shopper starts with, in the market's language. */
export interface DefaultCartNames {
  readonly commission: string;
  readonly default: string;
}

/** Czech names: every surface outside a market, and any stored collection that is already named. */
const CZECH_DEFAULT_CART_NAMES: DefaultCartNames = {
  commission: "Komisní košík",
  default: "Výchozí košík",
};
export interface NamedCart {
  cart: CartState;
  id: string;
  name: string;
}
export interface CartCollection {
  activeCartId: string;
  carts: NamedCart[];
}

const storedCollectionSchema = Schema.fromJsonString(
  Schema.Struct({
    activeCartId: Schema.optionalKey(Schema.Unknown),
    carts: Schema.NonEmptyArray(
      Schema.Struct({
        cart: Schema.optionalKey(Schema.Unknown),
        id: Schema.NonEmptyString,
        name: Schema.String.check(Schema.isPattern(/\S/u)),
      }),
    ),
    version: Schema.Literal(1),
  }),
);

export const createCartCollection = (
  cart = createEmptyCart(),
  names: DefaultCartNames = CZECH_DEFAULT_CART_NAMES,
): CartCollection => ({
  activeCartId: "default",
  carts: [
    { cart, id: "default", name: names.default },
    { cart: createEmptyCart(), id: "commission", name: names.commission },
  ],
});

export const parseCartCollection = (
  value: string | null,
  fallback: CartState,
  names: DefaultCartNames = CZECH_DEFAULT_CART_NAMES,
): CartCollection => {
  const decoded = Schema.decodeUnknownResult(storedCollectionSchema)(value);
  if (Result.isFailure(decoded)) {
    return createCartCollection(fallback, names);
  }
  const parsed = decoded.success;
  const ids = new Set<string>();
  const carts: NamedCart[] = [];
  for (const entry of parsed.carts) {
    if (ids.has(entry.id)) {
      return createCartCollection(fallback, names);
    }
    ids.add(entry.id);
    carts.push({
      cart: parseStoredCart(JSON.stringify(entry.cart) ?? null),
      id: entry.id,
      name: entry.name.trim(),
    });
  }
  const storedActiveId = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.String)(parsed.activeCartId),
  );
  const activeCartId =
    storedActiveId !== undefined && ids.has(storedActiveId) ? storedActiveId : parsed.carts[0].id;
  return { activeCartId, carts };
};

export const snapshotCartCollection = (
  collection: CartCollection,
  cart: CartState,
): CartCollection => ({
  ...collection,
  carts: collection.carts.map((entry) =>
    entry.id === collection.activeCartId ? { ...entry, cart } : entry,
  ),
});
