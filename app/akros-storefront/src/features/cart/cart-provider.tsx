"use client";

import { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";

import { Result, Schema } from "effect";

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import type { Dispatch, ReactNode } from "react";

import {
  CartCutRequestSchema,
  cartLineKey,
  cartReducer,
  createEmptyCart,
  getCartItemCount,
  isCartLineTarget,
} from "@/features/cart/cart-state";
import { correctQuantity, quantityRule } from "@/features/cart/order-quantity";
import type { CartAction, CartState, CartLine, CartSelection } from "@/features/cart/cart-state";

import { parseStoredCart } from "@/features/cart/cart-storage";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { useDictionary } from "@/ontos/market-context";
import type { CatalogPriceTier } from "@/ontos/catalog-types";
import {
  createCartCollection,
  parseCartCollection,
  snapshotCartCollection,
  cartCollectionStorageKey,
} from "@/features/cart/cart-collection";
import type { CartCollection, DefaultCartNames } from "@/features/cart/cart-collection";
import { onCustomerDataReset } from "@/features/cart/reset-customer-data";

const selectCartAction = "select-cart";
const clearCartAction = "clear-cart";

const storageKey = "akros-demo-cart-v3";
/** Browser storage key of one market's carts (`akros-demo-carts-v1:AKROS-SK`); unscoped outside a market. */
const marketStorageKey = (key: string, scope: string | undefined) =>
  scope === undefined || scope === "" ? key : `${key}:${scope}`;

interface CartContextValue {
  activeCartId: string;
  addCart: (name: string) => void;
  adding: boolean;
  addItem: (
    item: CartSelection,
    quantity: number,
    priceTiers?: readonly CatalogPriceTier[],
  ) => Promise<boolean>;
  cart: CartState;
  carts: CartCollection["carts"];
  clearCart: (id: string) => void;
  dismissRemove: (id: number) => void;
  dispatch: Dispatch<CartAction>;
  feedback: CartFeedback | null;
  itemCount: number;
  purchaseError: string;
  ready: boolean;
  removeCart: (id: string) => void;
  removedItem: RemovedCartItem | null;
  selectCart: (id: string) => void;
  /** Market whose carts these are (scopes checkout storage too); "" outside a market. */
  storageScope: string;
  undoRemove: (id: number) => void;
}

interface CartFeedback {
  id: number;
  kind: "added" | "restored" | "limited";
  limited: boolean;
  line: CartLine;
  quantity: number;
}

interface RemovedCartItem {
  id: number;
  index: number;
  line: CartLine;
}

const CartContext = createContext<CartContextValue | null>(null);

// Cart quantities support six decimal places; ignore subtraction's floating-point noise.
const getAddedQuantity = (line: CartLine, previous?: CartLine) =>
  Math.round((line.quantity - (previous?.quantity ?? 0)) * 1_000_000) / 1_000_000;

interface CartProviderState extends CartCollection {
  cart: CartState;
  feedback: CartFeedback | null;
  ready: boolean;
  removedItem: RemovedCartItem | null;
  sequence: number;
}

type CartProviderAction =
  | CartAction
  | { cart: CartState; item: CartSelection; quantity: number; type: "verified-add" }
  | { collection: CartCollection; type: "hydrate" }
  | { collection: CartCollection; type: "reset-customer" }
  | { id: string; type: typeof selectCartAction }
  | { id: string; name: string; type: "add-cart" }
  | { id: string; type: "remove-cart" }
  | { id: string; type: typeof clearCartAction }
  | { id: number; type: "undo-remove" }
  | { id: number; type: "dismiss-remove" };

const getActiveCart = (collection: CartCollection): CartState => {
  const active = collection.carts.find((entry) => entry.id === collection.activeCartId);
  if (!active) {
    throw new Error("Cart collection must contain its active cart");
  }
  return active.cart;
};

const reduceCartSelection = (
  state: CartProviderState,
  action: Extract<
    CartProviderAction,
    { type: typeof selectCartAction | "add-cart" | "remove-cart" }
  >,
): CartProviderState => {
  if (!state.ready) {
    return state;
  }
  const collection = snapshotCartCollection(state, state.cart);
  if (action.type === selectCartAction) {
    if (
      !collection.carts.some((entry) => entry.id === action.id) ||
      action.id === state.activeCartId
    ) {
      return state;
    }
    collection.activeCartId = action.id;
  } else if (action.type === "add-cart") {
    const name = action.name.trim();
    if (
      !name ||
      collection.carts.some(
        (entry) =>
          entry.id === action.id ||
          entry.name.toLocaleLowerCase("cs-CZ") === name.toLocaleLowerCase("cs-CZ"),
      )
    ) {
      return state;
    }
    collection.carts = [...collection.carts, { cart: createEmptyCart(), id: action.id, name }];
    collection.activeCartId = action.id;
  } else {
    if (collection.carts.length < 2 || !collection.carts.some((entry) => entry.id === action.id)) {
      return state;
    }
    collection.carts = collection.carts.filter((entry) => entry.id !== action.id);
    if (collection.activeCartId === action.id) {
      collection.activeCartId = collection.carts[0].id;
    }
  }
  return {
    ...state,
    ...collection,
    cart: getActiveCart(collection),
    feedback: null,
    removedItem: null,
  };
};

const undoCartRemoval = (state: CartProviderState, removalId: number): CartProviderState => {
  const removed = state.removedItem;
  if (!removed || removed.id !== removalId) {
    return state;
  }
  const key = cartLineKey(removed.line);
  const matches = (line: CartLine) => cartLineKey(line) === key;
  const previous = state.cart.lines.find(matches);
  let { cart } = state;
  if (removed.line.cut === undefined) {
    cart = cartReducer(cart, {
      item: removed.line,
      quantity: removed.line.quantity,
      type: "add",
    });
  } else if (previous === undefined) {
    cart = { ...cart, lines: [...cart.lines, removed.line] };
  }
  const line = cart.lines.find(matches);
  if (!line) {
    return { ...state, removedItem: null };
  }
  if (!previous) {
    const lines = cart.lines.filter((item) => !matches(item));
    lines.splice(Math.min(removed.index, lines.length), 0, line);
    cart = { ...cart, lines };
  }
  const quantity = getAddedQuantity(line, previous);
  const id = state.sequence + 1;
  return {
    ...state,
    cart,
    feedback: {
      id,
      kind: quantity > 0 ? "restored" : "limited",
      limited: quantity < removed.line.quantity,
      line,
      quantity,
    },
    removedItem: null,
    sequence: id,
  };
};

const applyVerifiedAddition = (
  state: CartProviderState,
  action: Extract<CartProviderAction, { type: "verified-add" }>,
): CartProviderState => {
  const key = cartLineKey(action.item);
  const matches = (line: CartLine) => cartLineKey(line) === key;
  const line = action.cart.lines.find(matches);
  const previous = state.cart.lines.find(matches);
  if (!line) {
    return state;
  }
  return {
    ...state,
    cart: action.cart,
    feedback: {
      id: state.sequence + 1,
      kind: "added",
      limited: false,
      line,
      quantity: line.cut === undefined ? getAddedQuantity(line, previous) : line.quantity,
    },
    sequence: state.sequence + 1,
  };
};

/** Another person signs in or out: nothing of the previous carts stays, not even an undo of a removed line. */
const resetCustomerCarts = (
  state: CartProviderState,
  collection: CartCollection,
): CartProviderState => ({
  ...state,
  ...collection,
  cart: getActiveCart(collection),
  feedback: null,
  removedItem: null,
});

const reduceCartAction = (
  state: CartProviderState,
  action: Exclude<CartProviderAction, { type: "reset-customer" }>,
): CartProviderState => {
  if (action.type === "verified-add") {
    return applyVerifiedAddition(state, action);
  }
  if (action.type === "hydrate") {
    return {
      ...state,
      ...action.collection,
      cart: getActiveCart(action.collection),
      ready: true,
    };
  }
  if (
    action.type === selectCartAction ||
    action.type === "add-cart" ||
    action.type === "remove-cart"
  ) {
    return reduceCartSelection(state, action);
  }
  if (action.type === "dismiss-remove") {
    return state.removedItem?.id === action.id ? { ...state, removedItem: null } : state;
  }
  if (action.type === "undo-remove") {
    return undoCartRemoval(state, action.id);
  }
  if (action.type === clearCartAction && action.id !== state.activeCartId) {
    return {
      ...state,
      carts: state.carts.map((entry) =>
        entry.id === action.id ? { ...entry, cart: createEmptyCart() } : entry,
      ),
    };
  }
  if (action.type === "clear" || action.type === clearCartAction) {
    return { ...state, cart: createEmptyCart(), feedback: null, removedItem: null };
  }
  if (action.type === "reorder") {
    return { ...state, cart: cartReducer(state.cart, action), feedback: null, removedItem: null };
  }
  if (action.type === "remove") {
    const index = state.cart.lines.findIndex((line) => isCartLineTarget(line, action));
    if (index === -1) {
      return state;
    }
    const id = state.sequence + 1;
    return {
      ...state,
      cart: cartReducer(state.cart, action),
      feedback: null,
      removedItem: { id, index, line: state.cart.lines[index] },
      sequence: id,
    };
  }
  if (action.type === "add") {
    const matches = (line: CartLine) => isCartLineTarget(line, action.item);
    const previous = state.cart.lines.find(matches);
    const cart = cartReducer(state.cart, action);
    const line = cart.lines.find(matches) ?? { ...action.item, quantity: 0 };
    const quantity = getAddedQuantity(line, previous);
    const id = state.sequence + 1;
    return {
      ...state,
      cart,
      feedback: {
        id,
        kind: quantity > 0 ? "added" : "limited",
        limited: quantity < action.quantity,
        line,
        quantity,
      },
      sequence: id,
    };
  }

  return { ...state, cart: cartReducer(state.cart, action) };
};

const providerReducer = (state: CartProviderState, action: CartProviderAction): CartProviderState =>
  action.type === "reset-customer"
    ? resetCustomerCarts(state, action.collection)
    : reduceCartAction(state, action);

const cartLineSchema = Schema.Struct({
  cut: Schema.optionalKey(CartCutRequestSchema),
  cutQuote: Schema.optionalKey(OrderCutSnapshotSchema),
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  minimumQuantity: Schema.Number,
  name: Schema.String,
  packageQuantity: Schema.optionalKey(Schema.Number),
  priceExcludingVatMinor: Schema.optionalKey(Schema.Number),
  priceMinor: Schema.Number,
  productId: Schema.String,
  quantity: Schema.Number,
  quantityStep: Schema.optionalKey(Schema.Number),
  sku: Schema.String,
  slug: Schema.String,
  stockCount: Schema.Number,
  unit: Schema.String,
  unitWeightKg: Schema.optionalKey(Schema.Number),
  variantId: Schema.optionalKey(Schema.String),
  variantLabel: Schema.optionalKey(Schema.String),
  vatRate: Schema.optionalKey(Schema.Number),
  yourPrice: Schema.optionalKey(Schema.Literal(true)),
});
const cartQuoteSchema = Schema.Struct({
  canCheckout: Schema.Boolean,
  cart: Schema.Struct({ lines: Schema.Array(cartLineSchema), version: Schema.Literal(3) }),
  issues: Schema.Array(Schema.String),
  priceChanged: Schema.Boolean,
});
type CartAdditionResult =
  | { kind: "failed" }
  | { kind: "quoted"; quote: typeof cartQuoteSchema.Type };

const requestCartAddition = async (
  cart: CartState,
  item: CartSelection,
  quantity: number,
  priceTiers: readonly CatalogPriceTier[],
): Promise<CartAdditionResult> => {
  try {
    const key = cartLineKey(item);
    const previous = cart.lines.find((line) => cartLineKey(line) === key);
    const requested = item.cut === undefined ? (previous?.quantity ?? 0) + quantity : quantity;
    // An off-rule earlier line plus this addition is sent as the next multiple the shop accepts (2 + 10 → 20); more
    // than the stock is left for the owner to refuse, never silently reduced.
    const corrected = correctQuantity(quantityRule(item), requested);
    const cumulativeQuantity =
      item.cut === undefined && corrected.reason !== "stock" ? corrected.quantity : requested;
    const [tier] = priceTiers
      .filter((entry) => entry.minimumQuantity <= cumulativeQuantity)
      .toSorted((left, right) => right.minimumQuantity - left.minimumQuantity);
    const proposed = {
      lines: [
        ...cart.lines.filter((line) => line !== previous),
        {
          ...item,
          priceExcludingVatMinor: tier?.priceExcludingVatMinor ?? item.priceExcludingVatMinor,
          priceMinor: tier?.priceMinor ?? item.priceMinor,
          quantity: cumulativeQuantity,
        },
      ],
      version: 3,
    };
    const response = await fetch("/api/ontos/cart", {
      body: JSON.stringify({ cart: proposed }),
      cache: "no-store",
      headers: { "content-type": "application/json", ...marketRequestHeaders() },
      // No browser deadline: the route answers within its own operation deadline, so a slow OntOS check ends in its
      // verdict or its outage message instead of an aborted request.
      method: "POST",
    });
    if (!response.ok) {
      return { kind: "failed" };
    }
    const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(cartQuoteSchema))(
      await response.text(),
    );
    if (Result.isFailure(decoded)) {
      return { kind: "failed" };
    }
    return { kind: "quoted", quote: decoded.success };
  } catch {
    return { kind: "failed" };
  }
};

const useCartContextValue = (
  storage: Storage | null | undefined,
  storageScope: string,
): CartContextValue => {
  const cartKey = marketStorageKey(storageKey, storageScope);
  const collectionKey = marketStorageKey(cartCollectionStorageKey, storageScope);
  const cs = useDictionary();
  const { commission, default: defaultName } = cs.cart.defaultCarts;
  const defaultCartNames: DefaultCartNames = { commission, default: defaultName };
  const [state, providerDispatch] = useReducer(providerReducer, {
    ...createCartCollection(createEmptyCart(), defaultCartNames),
    cart: createEmptyCart(),
    feedback: null,
    ready: false,
    removedItem: null,
    sequence: 0,
  });
  const { activeCartId, cart, feedback, ready, removedItem } = state;
  const [adding, setAdding] = useState(false);
  const [purchaseError, setPurchaseError] = useState("");
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);
  const addBusy = useRef(false);
  const addItem = async (
    item: CartSelection,
    quantity: number,
    priceTiers: readonly CatalogPriceTier[] = [],
  ): Promise<boolean> => {
    if (addBusy.current) {
      return false;
    }
    const { current } = stateRef;
    if (!current.ready || !Number.isFinite(quantity) || quantity <= 0) {
      setPurchaseError(cs.cart.add.notReady);
      return false;
    }
    if (item.cut !== undefined && item.cutQuote === undefined) {
      setPurchaseError(cs.product.cutting.offerUnavailable);
      return false;
    }
    addBusy.current = true;
    setAdding(true);
    setPurchaseError("");
    const result = await requestCartAddition(current.cart, item, quantity, priceTiers);
    addBusy.current = false;
    setAdding(false);
    if (result.kind === "failed") {
      setPurchaseError(cs.cart.add.verifyFailed);
      return false;
    }
    const { quote } = result;
    if (quote.priceChanged) {
      setPurchaseError(cs.cart.add.priceChanged);
      return false;
    }
    if (!quote.canCheckout) {
      setPurchaseError(quote.issues.length > 0 ? quote.issues.join(" ") : cs.cart.add.notConfirmed);
      return false;
    }
    if (
      stateRef.current.cart !== current.cart ||
      stateRef.current.activeCartId !== current.activeCartId
    ) {
      setPurchaseError(cs.cart.add.cartChanged);
      return false;
    }
    providerDispatch({
      cart: { ...quote.cart, lines: [...quote.cart.lines] },
      item,
      quantity,
      type: "verified-add",
    });
    return true;
  };

  const selectCart = (id: string) => providerDispatch({ id, type: selectCartAction });
  const addCart = (name: string) =>
    providerDispatch({ id: crypto.randomUUID(), name, type: "add-cart" });
  const removeCart = (id: string) => providerDispatch({ id, type: "remove-cart" });
  const clearCart = (id: string) => providerDispatch({ id, type: clearCartAction });
  const dispatch: Dispatch<CartAction> = providerDispatch;
  const undoRemove = (id: number) => providerDispatch({ id, type: "undo-remove" });
  const dismissRemove = (id: number) => providerDispatch({ id, type: "dismiss-remove" });
  useEffect(() => {
    const resolvedStorage = storage === undefined ? window.localStorage : storage;
    const names: DefaultCartNames = { commission, default: defaultName };
    if (resolvedStorage) {
      const restored = parseStoredCart(resolvedStorage.getItem(cartKey));
      providerDispatch({
        collection: parseCartCollection(resolvedStorage.getItem(collectionKey), restored, names),
        type: "hydrate",
      });
    } else {
      providerDispatch({
        collection: createCartCollection(createEmptyCart(), names),
        type: "hydrate",
      });
    }
  }, [storage, cartKey, collectionKey, commission, defaultName]);

  useEffect(
    () =>
      onCustomerDataReset(() =>
        providerDispatch({
          collection: createCartCollection(createEmptyCart(), { commission, default: defaultName }),
          type: "reset-customer",
        }),
      ),
    [commission, defaultName],
  );

  useEffect(() => {
    const resolvedStorage = storage === undefined ? window.localStorage : storage;
    const { carts } = snapshotCartCollection(state, cart);
    if (ready && resolvedStorage) {
      resolvedStorage.setItem(cartKey, JSON.stringify(cart));
      resolvedStorage.setItem(collectionKey, JSON.stringify({ activeCartId, carts, version: 1 }));
    }
  }, [state, cart, activeCartId, ready, storage, cartKey, collectionKey]);

  const value: CartContextValue = {
    activeCartId,
    addCart,
    adding,
    addItem,
    cart,
    carts: snapshotCartCollection(state, cart).carts,
    clearCart,
    dismissRemove,
    dispatch,
    feedback,
    itemCount: getCartItemCount(cart),
    purchaseError,
    ready,
    removeCart,
    removedItem,
    selectCart,
    storageScope,
    undoRemove,
  };

  return value;
};

export const CartProvider = ({
  children,
  storage,
  storageScope = "",
}: {
  children: ReactNode;
  storage?: Storage | null;
  /** Market code: carts are stored per market, because prices and currency differ between markets. */
  storageScope?: string;
}) => {
  const value = useCartContextValue(storage, storageScope);
  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
};

export const useCart = () => {
  const context = useContext(CartContext);
  if (!context) {
    throw new Error("useCart must be used inside CartProvider");
  }
  return context;
};
