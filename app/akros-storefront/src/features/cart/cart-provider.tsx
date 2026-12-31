"use client";

import { CartDraftLineSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import {
  customerCartHeaders,
  pendingInitialAdmission,
  useHeaderSession,
} from "@/features/account/header-session";
import { loadAccountCarts, prepareAccountCarts } from "./account-carts";

import { Equal, Result, Schema } from "effect";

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
  cartLineKey,
  cartReducer,
  createEmptyCart,
  getCartItemCount,
  isCartLineTarget,
} from "@/features/cart/cart-state";
import type { CartAction, CartState, CartLine, CartSelection } from "@/features/cart/cart-state";

import { hasVerifiedPrices } from "@/ontos/cart-quote";
import { parseStoredCart } from "@/features/cart/cart-storage";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { useBackorders, useDictionary } from "@/ontos/market-context";
import type { CatalogPriceTier } from "@/ontos/catalog-types";
import {
  createGuestCart,
  combineCarts,
  snapshotCartCollection,
} from "@/features/cart/cart-collection";
import type { CartCollection } from "@/features/cart/cart-collection";
import { onCustomerDataReset } from "@/features/cart/reset-customer-data";

const selectCartAction = "select-cart";
const clearCartAction = "clear-cart";

const storageKey = "akros-demo-cart-v3";
/** Browser storage key of one market's guest cart; unscoped outside a market. */
const marketStorageKey = (key: string, scope: string | undefined) =>
  scope === undefined || scope === "" ? key : `${key}:${scope}`;

type CartEdit =
  | CartAction
  | {
      activeCartId: string;
      cart: CartState;
      expectedCart: CartState;
      type: "verified-import";
    };

interface CartContextValue {
  accountBacked: boolean;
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
  dispatch: Dispatch<CartEdit>;
  feedback: CartFeedback | null;
  itemCount: number;
  purchaseError: string;
  ready: boolean;
  removeCart: (id: string) => void;
  removedItem: RemovedCartItem | null;
  renameCart: (id: string, name: string) => void;
  selectCart: (id: string) => void;
  /** Market whose carts these are (scopes checkout storage too); "" outside a market. */
  storageScope: string;
  transfer: (line: CartLine, id: string, move: boolean) => boolean;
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
  backorders: boolean;
  cart: CartState;
  feedback: CartFeedback | null;
  ready: boolean;
  removedItem: RemovedCartItem | null;
  sequence: number;
}

type CartProviderAction =
  | CartEdit
  | { state: CartProviderState; type: "change-owner" }
  | { cart: CartState; item: CartSelection; quantity: number; type: "verified-add" }
  | { collection: CartCollection; type: "hydrate" }
  | { collection: CartCollection; type: "reset-customer" }
  | { id: string; type: typeof selectCartAction }
  | { id: string; name: string; type: "add-cart" }
  | { id: string; name: string; type: "rename-cart" }
  | { id: string; line: CartLine; move: boolean; type: "transfer" }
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
    cart = cartReducer(
      cart,
      {
        item: removed.line,
        quantity: removed.line.quantity,
        type: "add",
      },
      state.backorders,
    );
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
  action: Exclude<
    CartProviderAction,
    { type: "change-owner" | "reset-customer" | "transfer" | "rename-cart" | "verified-import" }
  >,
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
    return {
      ...state,
      cart: cartReducer(state.cart, action, state.backorders),
      feedback: null,
      removedItem: null,
    };
  }
  if (action.type === "remove") {
    const index = state.cart.lines.findIndex((line) => isCartLineTarget(line, action));
    if (index === -1) {
      return state;
    }
    const id = state.sequence + 1;
    return {
      ...state,
      cart: cartReducer(state.cart, action, state.backorders),
      feedback: null,
      removedItem: { id, index, line: state.cart.lines[index] },
      sequence: id,
    };
  }
  if (action.type === "add") {
    const matches = (line: CartLine) => isCartLineTarget(line, action.item);
    const previous = state.cart.lines.find(matches);
    const cart = cartReducer(state.cart, action, state.backorders);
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

  return { ...state, cart: cartReducer(state.cart, action, state.backorders) };
};

const providerReducer = (
  state: CartProviderState,
  action: CartProviderAction,
): CartProviderState => {
  if (action.type === "change-owner") {
    return action.state;
  }
  if (action.type === "verified-import") {
    if (
      !state.ready ||
      state.activeCartId !== action.activeCartId ||
      state.cart !== action.expectedCart ||
      !action.cart.lines.length
    ) {
      return state;
    }
    return { ...state, cart: action.cart, feedback: null, removedItem: null };
  }
  if (action.type === "rename-cart") {
    return {
      ...state,
      carts: state.carts.map((entry) =>
        entry.id === action.id ? { ...entry, name: action.name.trim() } : entry,
      ),
    };
  }
  if (action.type === "transfer") {
    const target = state.carts.find((entry) => entry.id === action.id);
    if (!target || target.id === state.activeCartId || !state.cart.lines.includes(action.line)) {
      return state;
    }
    const combined = combineCarts(target.cart, [action.line], state.backorders);
    if (!combined) {
      return state;
    }
    return {
      ...state,
      cart: action.move
        ? cartReducer(state.cart, { lineKey: cartLineKey(action.line), type: "remove" })
        : state.cart,
      carts: state.carts.map((entry) => (entry === target ? { ...entry, cart: combined } : entry)),
      feedback: null,
      removedItem: null,
    };
  }
  return action.type === "reset-customer"
    ? resetCustomerCarts(state, action.collection)
    : reduceCartAction(state, action);
};

const cartQuoteSchema = Schema.Struct({
  belowMinimum: Schema.optionalKey(Schema.Literal(true)),
  canCheckout: Schema.Boolean,
  cart: Schema.Struct({ lines: Schema.Array(CartDraftLineSchema), version: Schema.Literal(3) }),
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
    const cumulativeQuantity =
      item.cut === undefined
        ? Math.round(((previous?.quantity ?? 0) + quantity) * 1_000_000) / 1_000_000
        : quantity;
    const [tier] = priceTiers
      .filter((entry) => entry.minimumQuantity <= cumulativeQuantity)
      .toSorted((left, right) => right.minimumQuantity - left.minimumQuantity);
    const proposed = {
      lines: [
        ...cart.lines.filter((line) => line !== previous),
        {
          ...item,
          priceExcludingVatMinor: tier?.priceExcludingVatMinor ?? item.priceExcludingVatMinor,
          priceGroupStamp: previous?.priceGroupStamp ?? item.priceGroupStamp,
          priceMinor: tier?.priceMinor ?? item.priceMinor,
          quantity: cumulativeQuantity,
        },
      ],
      version: 3,
    };
    const response = await fetch("/api/ontos/cart", {
      body: JSON.stringify({ cart: proposed }),
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        ...marketRequestHeaders(),
        ...customerCartHeaders(),
      },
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
  accountBacked: boolean | null,
): CartContextValue => {
  const cartKey = marketStorageKey(storageKey, storageScope);
  const backorders = useBackorders();

  const cs = useDictionary();
  const { commission, default: defaultName } = cs.cart.defaultCarts;

  const initial: CartProviderState = {
    ...createGuestCart(createEmptyCart(), defaultName),
    backorders,
    cart: createEmptyCart(),
    feedback: null,
    ready: false,
    removedItem: null,
    sequence: 0,
  };
  const [state, providerDispatch] = useReducer(providerReducer, initial);
  const [owner, setOwner] = useState(accountBacked);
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
    if (!hasVerifiedPrices(quote)) {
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
  const addCart = (name: string) => {
    if (accountBacked === true) {
      providerDispatch({ id: crypto.randomUUID(), name, type: "add-cart" });
    }
  };
  const removeCart = (id: string) => {
    if (accountBacked === true) {
      providerDispatch({ id, type: "remove-cart" });
    }
  };
  const clearCart = (id: string) => providerDispatch({ id, type: clearCartAction });
  const dispatch: Dispatch<CartEdit> = providerDispatch;
  const undoRemove = (id: number) => providerDispatch({ id, type: "undo-remove" });
  const dismissRemove = (id: number) => providerDispatch({ id, type: "dismiss-remove" });
  const [syncFailed, setSyncFailed] = useState(false);
  // Reset only the cart, before descendants can observe a previous owner's state. Replacing
  // the provider itself also replaced the hydrated header, checkout subscriptions and main.
  if (owner !== accountBacked) {
    setOwner(accountBacked);
    setSyncFailed(false);
    setPurchaseError("");
    providerDispatch({ state: initial, type: "change-owner" });
  }
  const writer = useRef<((collection: CartCollection) => Promise<boolean>) | null>(null);
  const previous = useRef<CartCollection | null>(null);
  const fromOtherTab = useRef<CartState | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const local = storage === undefined ? window.localStorage : storage;
    const guest = parseStoredCart(local?.getItem(cartKey) ?? null, backorders);
    writer.current = null;
    previous.current = null;

    if (accountBacked === false) {
      providerDispatch({ collection: createGuestCart(guest, defaultName), type: "hydrate" });
    } else if (accountBacked) {
      const fail = () => {
        if (!controller.signal.aborted) {
          setSyncFailed(true);
        }
      };
      const load = async () => {
        try {
          const result = await loadAccountCarts(
            controller.signal,
            guest,
            { commission, default: defaultName },
            fail,
            local,
            cartKey,
            backorders,
          );
          if (controller.signal.aborted) {
            return;
          }
          if (!result) {
            fail();
            return;
          }
          local?.removeItem(cartKey);
          writer.current = result.write;
          previous.current = result.collection;
          providerDispatch({ collection: result.collection, type: "hydrate" });
        } catch {
          fail();
        }
      };
      void load();
    }
    return () => controller.abort();
  }, [accountBacked, backorders, storage, cartKey, commission, defaultName]);

  useEffect(() => {
    if (accountBacked !== false) {
      const inactive = new AbortController();
      return () => inactive.abort();
    }
    const local = storage === undefined ? window.localStorage : storage;
    const syncGuestCart = (event: StorageEvent) => {
      if (event.storageArea !== local || event.key !== cartKey) {
        return;
      }
      const guest = parseStoredCart(event.newValue, backorders);
      // The same goods keep their cart: a new one would be checked again and refuse an addition on its way.
      if (stateRef.current.ready && Equal.equals(guest, stateRef.current.cart)) {
        return;
      }
      fromOtherTab.current = guest;
      providerDispatch({ collection: createGuestCart(guest, defaultName), type: "hydrate" });
    };
    window.addEventListener("storage", syncGuestCart);
    return () => window.removeEventListener("storage", syncGuestCart);
  }, [accountBacked, backorders, cartKey, defaultName, storage]);

  useEffect(
    () =>
      onCustomerDataReset(() => {
        writer.current = null;
        providerDispatch({
          collection: createGuestCart(createEmptyCart(), defaultName),
          type: "reset-customer",
        });
      }),
    [defaultName],
  );

  useEffect(() => {
    if (!ready || accountBacked === null) {
      return;
    }
    if (!accountBacked) {
      // The other tab has stored it. Writing it back could undo that tab's next change, or drop the mark that keeps
      // its sign-in from merging the guest cart twice.
      if (fromOtherTab.current === cart) {
        return;
      }
      const local = storage === undefined ? window.localStorage : storage;
      local?.setItem(cartKey, JSON.stringify(cart));
      return;
    }
    const snapshot = snapshotCartCollection({ activeCartId, carts: state.carts }, cart);
    const last = previous.current;
    if (
      last &&
      last.activeCartId === activeCartId &&
      last.carts.length === snapshot.carts.length &&
      last.carts.every((entry, index) => {
        const next = snapshot.carts[index];
        return entry.id === next.id && entry.name === next.name && entry.cart === next.cart;
      })
    ) {
      return;
    }
    previous.current = snapshot;
    void writer.current?.(snapshot);
  }, [activeCartId, cart, state.carts, accountBacked, ready, storage, cartKey]);

  const value: CartContextValue = {
    accountBacked: accountBacked === true,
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
    purchaseError: syncFailed ? cs.checkout.selector.syncFailed : purchaseError,
    ready: ready && !syncFailed,
    removeCart,
    removedItem,
    renameCart: (id, name) => {
      if (accountBacked === true) {
        providerDispatch({ id, name, type: "rename-cart" });
      }
    },
    selectCart,
    storageScope,
    transfer: (line, id, move) => {
      const target = state.carts.find((entry) => entry.id === id);
      if (!target || accountBacked !== true || !combineCarts(target.cart, [line], backorders)) {
        return false;
      }
      providerDispatch({ id, line, move, type: "transfer" });
      return true;
    },
    undoRemove,
  };

  return value;
};

export const CartProvider = ({
  accountBacked = false,
  children,
  storage,
  storageScope = "",
}: {
  accountBacked?: boolean | null;
  children: ReactNode;
  storage?: Storage | null;
  /** Market code: carts are stored per market, because prices and currency differ between markets. */
  storageScope?: string;
}) => {
  const value = useCartContextValue(storage, storageScope, accountBacked);
  return <CartContext.Provider value={value}>{children}</CartContext.Provider>;
};

export const useCart = () => {
  const context = useContext(CartContext);
  if (!context) {
    throw new Error("useCart must be used inside CartProvider");
  }
  return context;
};

export const SessionCartProvider = ({
  children,
  hasPortalCookie,
  storageScope,
}: {
  children: ReactNode;
  hasPortalCookie: boolean;
  storageScope: string;
}) => {
  const session = useHeaderSession();
  useEffect(() => {
    // The cookie is only a hint to start the read. The two owners still have to agree on the customer.
    const admission = pendingInitialAdmission();
    if (hasPortalCookie && admission && !admission.fromCart) {
      prepareAccountCarts(admission);
    }
  }, [hasPortalCookie]);
  const accountBacked = session === null ? null : session === "authenticated";
  return (
    <CartProvider accountBacked={accountBacked} key={storageScope} storageScope={storageScope}>
      {children}
    </CartProvider>
  );
};
