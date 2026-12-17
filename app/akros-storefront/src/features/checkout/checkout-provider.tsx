"use client";

import { Result, Schema } from "effect";
import type { Dispatch, ReactNode } from "react";
import type { Dictionary } from "@/i18n";
import type { CartState } from "@/features/cart/cart-state";
import type {
  CheckoutDraft,
  DeliveryMethod,
  PaymentMethod,
} from "@/features/checkout/checkout-state";
import {
  CheckoutRejectionError,
  readCheckoutQuote,
  readOrderResponse,
} from "@/ontos/checkout-response";

import {
  createContext,
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useCart } from "@/features/cart/cart-provider";
import {
  createCheckoutDraft,
  getDelivery,
  getPayment,
  getReachableStep,
  getDeliveryAddress,
  parseCheckoutDraft,
} from "@/features/checkout/checkout-state";
import { useDictionary } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { guestOrderKey } from "./guest-order-confirmation";

const isCheckoutRejectionError = Schema.is(Schema.instanceOf(CheckoutRejectionError));
/** A cart check that refused the order: its owner-authored message is shown as is. */
class CartCheckError extends Error {
  override name = "CartCheckError";
}
const isCartCheckError = Schema.is(Schema.instanceOf(CartCheckError));
type CheckoutErrors = Dictionary["checkout"]["errors"];

const submitErrorAction = "submit-error";
const storageResultAction = "storage-result";
const methodsSchema = Schema.fromJsonString(
  Schema.Struct({
    paymentMethods: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        title: Schema.String,
      }),
    ),
    shippingMethods: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        title: Schema.String,
      }),
    ),
  }),
);
const accountSchema = Schema.fromJsonString(
  Schema.Struct({
    account: Schema.NullOr(Schema.Struct({ email: Schema.optionalKey(Schema.String) })),
  }),
);
const pendingSchema = Schema.fromJsonString(
  Schema.NullOr(
    Schema.Struct({
      body: Schema.String,
      clientRequestId: Schema.String,
      sent: Schema.Boolean,
      signature: Schema.String,
    }),
  ),
);
type PendingOrder = NonNullable<typeof pendingSchema.Type>;
interface ShippingOptions {
  methods: DeliveryMethod[];
  paymentMethods: PaymentMethod[];
}

interface PlacedOrder {
  id: string;
  orderId: string;
  redirectUrl?: string;
}

const draftKey = "sf-checkout-v2";
const guestCheckoutKey = "sf-checkout-guest";
type DraftUpdate = (draft: CheckoutDraft) => CheckoutDraft;
type CheckoutStorage = Pick<Storage, "getItem" | "setItem">;

interface CheckoutContextValue {
  accountEmail: string | null;
  accountReady: boolean;
  chooseGuestCheckout: () => void;
  completeOrder: () => Promise<PlacedOrder | null>;
  draft: CheckoutDraft;
  /** The customer chose to order without an account (no customer account or Party is sent). */
  guestCheckout: boolean;
  hasUnconfirmedOrder: boolean;
  /**
   * The newest list OntOS returned ([] before the first one). A refresh replaces it only with a newer answer: a
   * slow or failed refresh never takes the shown options away. An order verifies the choice again when it is sent.
   */
  methods: DeliveryMethod[];
  /** The failure message while the latest request failed, otherwise "". */
  methodsError: string;
  /** false until the first list arrives: a deep link past delivery waits for it. */
  methodsLoaded: boolean;
  methodsStatus: MethodsStatus;
  paymentMethods: PaymentMethod[];
  ready: boolean;
  /** Requests the lists again (the failed state's retry action). */
  retryMethods: () => void;
  storageError: string;
  submitted: boolean;
  updateDraft: (update: DraftUpdate) => void;
}

const CheckoutContext = createContext<CheckoutContextValue | null>(null);

interface CheckoutState {
  accountEmail: string | null;
  accountReady: boolean;
  draft: CheckoutDraft;
  hydrated: boolean;
  storageError: string;
  submitError?: string;
  submitted: boolean;
}
type CheckoutAction =
  | { email: string | null; type: "account" }
  | { draft: CheckoutDraft; error: string; type: "hydrate" }
  | { type: "update"; update: DraftUpdate }
  | { error: string; type: typeof storageResultAction }
  | { error: string; type: typeof submitErrorAction }
  | { type: "submitted" };

const checkoutReducer = (state: CheckoutState, action: CheckoutAction): CheckoutState => {
  switch (action.type) {
    case "account": {
      const draft = action.email === null ? state.draft : { ...state.draft, email: action.email };
      return { ...state, accountEmail: action.email, accountReady: true, draft };
    }
    case "hydrate": {
      const draft =
        state.accountEmail === null ? action.draft : { ...action.draft, email: state.accountEmail };
      return { ...state, draft, hydrated: true, storageError: action.error };
    }
    case "update": {
      return { ...state, draft: action.update(state.draft) };
    }
    case submitErrorAction: {
      return { ...state, submitError: action.error };
    }
    case storageResultAction: {
      return state.storageError === action.error ? state : { ...state, storageError: action.error };
    }
    case "submitted": {
      return { ...state, draft: createCheckoutDraft(), storageError: "", submitted: true };
    }
    default: {
      const exhaustive: never = action;
      return exhaustive;
    }
  }
};

const requestShippingOptions = async (signal: AbortSignal): Promise<ShippingOptions | null> => {
  try {
    const response = await fetch("/api/ontos/checkout", {
      cache: "no-store",
      headers: marketRequestHeaders(),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) {
      return null;
    }
    const decoded = Schema.decodeUnknownResult(methodsSchema)(await response.text());
    return Result.isSuccess(decoded)
      ? {
          methods: [...decoded.success.shippingMethods],
          paymentMethods: [...decoded.success.paymentMethods],
        }
      : null;
  } catch {
    return null;
  }
};

/** The list holds the draft's delivery and payment. */
const offersChoice = (
  draft: CheckoutDraft,
  options: ShippingOptions | null,
): options is ShippingOptions =>
  options !== null &&
  getDelivery(draft, options.methods) !== undefined &&
  getPayment(draft, options.paymentMethods) !== undefined;

const requestAccountEmail = async (signal: AbortSignal): Promise<string | null> => {
  try {
    const response = await fetch("/api/ontos/account", {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (!response.ok) {
      return null;
    }
    const decoded = Schema.decodeUnknownResult(accountSchema)(await response.text());
    return Result.isSuccess(decoded) ? (decoded.success.account?.email ?? null) : null;
  } catch {
    return null;
  }
};

const loadAccountEmail = async (signal: AbortSignal, receive: (email: string | null) => void) => {
  const email = await requestAccountEmail(signal);
  if (!signal.aborted) {
    receive(email);
  }
};

/** The latest options request: "loading" while one is in flight, "failed" when it returned no list. */
export type MethodsStatus = "loading" | "ready" | "failed";

interface CheckoutReads {
  methodsStatus: MethodsStatus;
  /** The newest list that arrived; a request in flight or a failed one keeps it. */
  options: ShippingOptions | null;
}

const initialReads: CheckoutReads = { methodsStatus: "loading", options: null };

// The subscription owns browser requests and listeners. Rendering, including SSR, starts no I/O. Options are read on
// entry, when the shopper returns to the tab, on retry and right before an order is sent.
const createCheckoutReads = (dispatch: Dispatch<CheckoutAction>) => {
  let snapshot = initialReads;
  const listeners = new Set<() => void>();
  let stop: (() => void) | null = null;
  let lifetime: AbortSignal | null = null;
  let inFlight: { promise: Promise<ShippingOptions | null>; signal: AbortSignal } | null = null;
  const publish = (next: Partial<CheckoutReads>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) {
      listener();
    }
  };
  const settle = async (signal: AbortSignal): Promise<ShippingOptions | null> => {
    const options = await requestShippingOptions(signal);
    if (!signal.aborted) {
      publish(options === null ? { methodsStatus: "failed" } : { methodsStatus: "ready", options });
    }
    return options;
  };
  // One request at a time per subscription; every caller shares the one in flight.
  const refresh = async (): Promise<ShippingOptions | null> => {
    const signal = lifetime;
    if (signal === null) {
      return null;
    }
    let current = inFlight;
    if (current?.signal !== signal) {
      publish({ methodsStatus: "loading" });
      current = { promise: settle(signal), signal };
      inFlight = current;
    }
    try {
      return await current.promise;
    } finally {
      if (inFlight === current) {
        inFlight = null;
      }
    }
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      const controller = new AbortController();
      lifetime = controller.signal;
      const visible = () => {
        if (document.visibilityState !== "hidden") {
          void refresh();
        }
      };
      void refresh();
      window.addEventListener("focus", visible);
      document.addEventListener("visibilitychange", visible);
      void loadAccountEmail(controller.signal, (email) => {
        dispatch({ email: email === "" ? null : email, type: "account" });
      });
      stop = () => {
        controller.abort();
        lifetime = null;
        window.removeEventListener("focus", visible);
        document.removeEventListener("visibilitychange", visible);
      };
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && stop !== null) {
        stop();
        stop = null;
      }
    };
  };
  return {
    getServerSnapshot: () => initialReads,
    getSnapshot: () => snapshot,
    refresh,
    subscribe,
  };
};

const retainCheckoutReads = (reads: ReturnType<typeof createCheckoutReads>) => reads;

const useCheckoutReads = (dispatch: Dispatch<CheckoutAction>) => {
  const [reads] = useReducer(retainCheckoutReads, dispatch, createCheckoutReads);
  const snapshot = useSyncExternalStore(
    reads.subscribe,
    reads.getSnapshot,
    reads.getServerSnapshot,
  );
  return { ...snapshot, refreshShippingOptions: reads.refresh };
};

const readPendingOrder = (storage: CheckoutStorage, key: string): PendingOrder | null => {
  const decoded = Schema.decodeUnknownResult(pendingSchema)(storage.getItem(key) ?? "null");
  if (Result.isFailure(decoded)) {
    // Never replace an unreadable uncertain order with a new idempotency key.
    throw new Error("Invalid pending checkout request");
  }
  return decoded.success;
};

interface SubmitOrderInput {
  accountEmail: string | null;
  cart: CartState;
  checkoutDispatch: Dispatch<CheckoutAction>;
  draft: CheckoutDraft;
  errors: CheckoutErrors;
  key: string;
  refreshShippingOptions: () => Promise<ShippingOptions | null>;
  setHasUnconfirmedOrder: (sent: boolean) => void;
  storage: CheckoutStorage;
}

// Keep the persisted semantic signature's field order: uncertain requests must survive refreshes.
const orderSignature = ({
  accountEmail,
  cart,
  draft,
}: Pick<SubmitOrderInput, "accountEmail" | "cart" | "draft">) =>
  JSON.stringify(
    Object.fromEntries([
      [
        "lines",
        cart.lines.map((line) =>
          Object.fromEntries<string | number | CartState["lines"][number]["cut"] | undefined>([
            ["productId", line.productId],
            ["variantId", line.variantId === "" ? undefined : line.variantId],
            ["cut", line.cut],
            ["expectedCutGrossMinor", line.cutQuote?.cuttingGrossMinor],
            ["quantity", line.quantity],
            ["priceMinor", line.priceMinor],
          ]),
        ),
      ],
      ["email", accountEmail ?? draft.email.trim()],
      ["deliveryId", draft.deliveryId],
      ["paymentMethodId", draft.paymentMethodId],
      ["billing", draft.billing],
      ["delivery", getDeliveryAddress(draft)],
      // The display note is truncated on the server, but the billing identifiers are not.
      [
        "note",
        [
          draft.company,
          draft.companyId && `IČ: ${draft.companyId}`,
          draft.vatId && `DIČ: ${draft.vatId}`,
        ]
          .filter(Boolean)
          .join("; "),
      ],
    ]),
  );

const checkCartQuote = async (cart: CartState, deliveryId: string, errors: CheckoutErrors) => {
  const checkResponse = await fetch("/api/ontos/cart", {
    body: JSON.stringify({ cart, deliveryId }),
    headers: { "content-type": "application/json", ...marketRequestHeaders() },
    method: "POST",
  });
  const check = await readCheckoutQuote(checkResponse, errors);
  if (!check.canCheckout) {
    throw new CartCheckError(
      check.priceChanged
        ? errors.priceChanged
        : errors.cartUnverifiable(check.issues.join(" ")).replaceAll(/\s+/gu, " "),
    );
  }
};

const submitOrder = async ({
  accountEmail,
  cart,
  checkoutDispatch,
  draft,
  errors,
  key,
  refreshShippingOptions,
  setHasUnconfirmedOrder,
  storage,
}: SubmitOrderInput): Promise<PlacedOrder | null> => {
  try {
    // Match the order route's inputs, not refreshed catalog/display metadata or unused draft fields.
    const signature = orderSignature({ accountEmail, cart, draft });
    const previous = readPendingOrder(storage, key);
    if (previous?.sent === true && previous.signature !== signature) {
      checkoutDispatch({
        error: errors.previousUnconfirmed,
        type: submitErrorAction,
      });
      return null;
    }
    const clientRequestId =
      previous?.signature === signature ? previous.clientRequestId : `sf-${crypto.randomUUID()}`;
    const pending: PendingOrder =
      previous?.signature === signature
        ? previous
        : {
            body: JSON.stringify({ cart, clientRequestId, draft }),
            clientRequestId,
            sent: false,
            signature,
          };
    if (!pending.sent) {
      // A new order is checked against the list OntOS returns now, never against the list on screen.
      const current = await refreshShippingOptions();
      if (!offersChoice(draft, current)) {
        checkoutDispatch({ error: errors.methodsUnavailable, type: submitErrorAction });
        return null;
      }
      if (getReachableStep(3, cart, draft, current.methods, current.paymentMethods) !== 3) {
        return null;
      }
      storage.setItem(key, JSON.stringify(pending));
      await checkCartQuote(cart, draft.deliveryId, errors);
    }
    // Persist before sending; an uncertain retry must replay these exact bytes, even after refresh.
    storage.setItem(key, JSON.stringify({ ...pending, sent: true }));
    setHasUnconfirmedOrder(true);
    const response = await fetch("/api/ontos/orders", {
      body: pending.body,
      headers: { "content-type": "application/json", ...marketRequestHeaders() },
      method: "POST",
    });
    let result: Awaited<ReturnType<typeof readOrderResponse>>;
    try {
      result = await readOrderResponse(response, errors);
    } catch (error) {
      if (isCheckoutRejectionError(error)) {
        // An explicit rejection is not an uncertain commit; edits may start a new request.
        storage.setItem(key, JSON.stringify({ ...pending, sent: false }));
        setHasUnconfirmedOrder(false);
      }
      throw error;
    }

    storage.setItem(key, "null");
    if (accountEmail === null || accountEmail === "") {
      storage.setItem(
        guestOrderKey,
        JSON.stringify({
          clientRequestId: pending.clientRequestId,
          email: draft.email.trim(),
          orderId: result.orderId,
          orderNumber: result.orderNumber,
        }),
      );
    }
    setHasUnconfirmedOrder(false);
    const placedOrder: PlacedOrder = { id: result.orderNumber, orderId: result.orderId };
    if (result.paymentRedirectUrl !== undefined) {
      placedOrder.redirectUrl = result.paymentRedirectUrl;
    }
    return placedOrder;
  } catch (error) {
    checkoutDispatch({
      error:
        isCheckoutRejectionError(error) || isCartCheckError(error)
          ? error.message
          : errors.saveUnconfirmed,
      type: submitErrorAction,
    });
    return null;
  }
};

const useCheckoutContextValue = ({
  storage,
}: {
  storage?: CheckoutStorage;
}): CheckoutContextValue => {
  const { activeCartId, cart, clearCart, ready: cartReady, storageScope } = useCart();
  // Cart ids repeat in every market (each has a "default" cart): checkout state is scoped by market too.
  const cartStorageId = storageScope ? `${storageScope}:${activeCartId}` : activeCartId;
  const draftStorageKey = cartStorageId === "default" ? draftKey : `${draftKey}:${cartStorageId}`;
  const pendingKey = `akros-ontos-pending:${cartStorageId}`;
  const [
    { accountEmail, accountReady, draft, hydrated, storageError, submitError, submitted },
    checkoutDispatch,
  ] = useReducer(checkoutReducer, undefined, () => ({
    accountEmail: null,
    accountReady: false,
    draft: createCheckoutDraft(),
    hydrated: false,
    storageError: "",
    submitError: "",
    submitted: false,
  }));
  const { errors } = useDictionary().checkout;
  const { methodsStatus, options, refreshShippingOptions } = useCheckoutReads(checkoutDispatch);
  const storageRef = useRef<CheckoutStorage | null>(null);
  const completed = useRef<PlacedOrder | null>(null);
  const submitting = useRef(false);
  const [hasUnconfirmedOrder, setHasUnconfirmedOrder] = useState(false);
  const [guestCheckout, setGuestCheckout] = useState(false);

  useEffect(() => {
    try {
      storageRef.current = storage ?? window.sessionStorage;
      const pending = Schema.decodeUnknownResult(pendingSchema)(
        storageRef.current.getItem(pendingKey) ?? "null",
      );
      setHasUnconfirmedOrder(Result.isFailure(pending) || pending.success?.sent === true);
      setGuestCheckout(storageRef.current.getItem(guestCheckoutKey) === "true");
      checkoutDispatch({
        draft: parseCheckoutDraft(storageRef.current.getItem(draftStorageKey)),
        error: "",
        type: "hydrate",
      });
    } catch {
      checkoutDispatch({
        draft: createCheckoutDraft(),
        error: errors.storageUnavailable,
        type: "hydrate",
      });
    }
  }, [storage, draftStorageKey, pendingKey, errors.storageUnavailable]);

  useEffect(() => {
    if (!hydrated || !storageRef.current) {
      return;
    }
    try {
      storageRef.current.setItem(draftStorageKey, JSON.stringify({ draft, version: 1 }));
      checkoutDispatch({ error: "", type: storageResultAction });
    } catch {
      checkoutDispatch({
        error: errors.storageUnavailable,
        type: storageResultAction,
      });
    }
  }, [draft, hydrated, draftStorageKey, errors.storageUnavailable]);

  const completeOrder = async (): Promise<PlacedOrder | null> => {
    if (completed.current && cart.lines.length === 0) {
      return completed.current;
    }
    if (submitting.current) {
      return null;
    }
    checkoutDispatch({ error: "", type: submitErrorAction });
    if (!hydrated || !cartReady) {
      return null;
    }

    const resolvedStorage = storageRef.current;
    if (resolvedStorage === null) {
      checkoutDispatch({ error: errors.enableStorage, type: submitErrorAction });
      return null;
    }
    submitting.current = true;
    const order = await submitOrder({
      accountEmail,
      cart,
      checkoutDispatch,
      draft,
      errors,
      key: pendingKey,
      refreshShippingOptions,
      setHasUnconfirmedOrder,
      storage: resolvedStorage,
    });
    submitting.current = false;
    if (order === null) {
      return null;
    }
    completed.current = order;
    checkoutDispatch({ type: "submitted" });
    clearCart(activeCartId);
    return order;
  };

  return {
    accountEmail,
    accountReady,
    chooseGuestCheckout: () => {
      setGuestCheckout(true);
      try {
        storageRef.current?.setItem(guestCheckoutKey, "true");
      } catch {
        /* The choice still holds for this page; storage errors are reported with the draft. */
      }
    },
    completeOrder,
    draft,
    guestCheckout,
    hasUnconfirmedOrder,
    methods: options?.methods ?? [],
    methodsError: methodsStatus === "failed" ? errors.methodsUnavailable : "",
    methodsLoaded: options !== null,
    methodsStatus,
    paymentMethods: options?.paymentMethods ?? [],
    ready: hydrated && cartReady,
    retryMethods: () => {
      void refreshShippingOptions();
    },
    storageError: submitError === "" || submitError === undefined ? storageError : submitError,
    submitted,
    updateDraft: (update) => checkoutDispatch({ type: "update", update }),
  };
};

const CheckoutCartProvider = ({
  children,
  storage,
}: {
  children: ReactNode;
  storage?: CheckoutStorage;
}) => {
  const value = useCheckoutContextValue({ storage });
  return <CheckoutContext.Provider value={value}>{children}</CheckoutContext.Provider>;
};

export const CheckoutProvider = (props: { children: ReactNode; storage?: CheckoutStorage }) => {
  const { activeCartId } = useCart();
  return <CheckoutCartProvider key={activeCartId} {...props} />;
};

/** Chosen delivery id, or "" outside the checkout (the cart quote also runs in isolated tests). */
export const useCheckoutDeliveryId = (): string =>
  useContext(CheckoutContext)?.draft.deliveryId ?? "";

/** Chosen payment method id, or "" outside the checkout (the cart quote also runs in isolated tests). */
export const useCheckoutPaymentMethodId = (): string =>
  useContext(CheckoutContext)?.draft.paymentMethodId ?? "";

export const useCheckout = () => {
  const value = useContext(CheckoutContext);
  if (!value) {
    throw new Error("useCheckout must be used inside CheckoutProvider");
  }
  return value;
};
