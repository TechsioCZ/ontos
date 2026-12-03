"use client";
import {
  CheckoutRejectionError,
  readCheckoutQuote,
  readOrderResponse,
} from "@/ontos/checkout-response";

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useReducer,
  useRef,
  useState,
} from "react";
import { useCart } from "@/features/cart/cart-provider";
import {
  type CheckoutDraft,
  type DeliveryMethod,
  createCheckoutDraft,
  getDelivery,
  getReachableStep,
  getDeliveryAddress,
  parseCheckoutDraft,
} from "@/features/checkout/checkout-state";
import { useDictionary } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { guestOrderKey } from "./guest-order-confirmation";

const isCheckoutRejectionError = (value: unknown): value is CheckoutRejectionError =>
  value !== null && value !== undefined && CheckoutRejectionError.prototype.isPrototypeOf(value);
/** A cart check that refused the order: its message (price change, cart issues) is shown as is. */
class CartCheckError extends Error {}
const isCartCheckError = (value: unknown): value is CartCheckError =>
  value !== null && value !== undefined && CartCheckError.prototype.isPrototypeOf(value);

interface PlacedOrder {
  id: string;
  orderId: string;
}

const draftKey = "sf-checkout-v2";
const guestCheckoutKey = "sf-checkout-guest";
type DraftUpdate = (draft: CheckoutDraft) => CheckoutDraft;
type CheckoutStorage = Pick<Storage, "getItem" | "setItem">;

interface CheckoutContextValue {
  draft: CheckoutDraft;
  /** Methods verified within the last 9.75 s: the only list a new order may be placed with. */
  methods: DeliveryMethod[];
  /**
   * Last successfully loaded list (null before the first one) for step navigation: an expired or
   * failed refresh keeps the customer's step; only a fresh list without the chosen method moves them.
   */
  navigationMethods: DeliveryMethod[] | null;
  methodsError: string;
  accountEmail: string | null;
  accountReady: boolean;
  /** The customer chose to order without an account (no customer account or Party is sent). */
  guestCheckout: boolean;
  chooseGuestCheckout: () => void;
  ready: boolean;
  storageError: string;
  submitted: boolean;
  hasUnconfirmedOrder: boolean;
  updateDraft: (update: DraftUpdate) => void;
  completeOrder: () => Promise<PlacedOrder | null>;
}

const CheckoutContext = createContext<CheckoutContextValue | null>(null);

interface CheckoutState {
  draft: CheckoutDraft;
  hydrated: boolean;
  storageError: string;
  submitError?: string;
  submitted: boolean;
}
type CheckoutAction =
  | { type: "hydrate"; draft: CheckoutDraft; error: string }
  | { type: "update"; update: DraftUpdate }
  | { type: "storage-result"; error: string }
  | { type: "submit-error"; error: string }
  | { type: "submitted" };

function checkoutReducer(state: CheckoutState, action: CheckoutAction): CheckoutState {
  switch (action.type) {
    case "hydrate":
      return { ...state, draft: action.draft, hydrated: true, storageError: action.error };
    case "update":
      return { ...state, draft: action.update(state.draft) };
    case "submit-error":
      return { ...state, submitError: action.error };
    case "storage-result":
      return state.storageError === action.error ? state : { ...state, storageError: action.error };
    case "submitted":
      return { ...state, draft: createCheckoutDraft(), submitted: true, storageError: "" };
  }
}

function CheckoutCartProvider({
  children,
  storage,
}: {
  children: ReactNode;
  storage?: CheckoutStorage;
}) {
  const { cart, clearCart, ready: cartReady, activeCartId, storageScope } = useCart();
  // Cart ids repeat in every market (each has a "default" cart): checkout state is scoped by market too.
  const cartStorageId = storageScope ? `${storageScope}:${activeCartId}` : activeCartId;
  const draftStorageKey = cartStorageId === "default" ? draftKey : `${draftKey}:${cartStorageId}`;
  const pendingKey = `akros-ontos-pending:${cartStorageId}`;
  const [{ draft, hydrated, storageError, submitError, submitted }, checkoutDispatch] = useReducer(
    checkoutReducer,
    undefined,
    () => ({
      draft: createCheckoutDraft(),
      hydrated: false,
      storageError: "",
      submitError: "",
      submitted: false,
    }),
  );
  const [options, setOptions] = useState<{
    methods: DeliveryMethod[];
    loadedAt: number;
  } | null>(null);
  const [methodsError, setMethodsError] = useState("");
  const errors = useDictionary().checkout.errors;
  const [now, setNow] = useState(Date.now);
  const [accountReady, setAccountReady] = useState(false);
  const [accountEmail, setAccountEmail] = useState<string | null>(null);
  const methods = options !== null && now - options.loadedAt < 9_750 ? options.methods : [];
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const load = async () => {
      if (busy || document.visibilityState === "hidden") {
        return;
      }
      busy = true;
      const started = Date.now();
      try {
        const response = await fetch("/api/ontos/checkout", {
          cache: "no-store",
          headers: marketRequestHeaders(),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
        });
        const body = await response.json();
        if (!response.ok || !Array.isArray(body.shippingMethods)) {
          throw new Error(errors.methodsUnavailable);
        }
        if (!controller.signal.aborted) {
          setOptions({ methods: body.shippingMethods, loadedAt: started });
          setMethodsError("");
        }
      } catch {
        if (!controller.signal.aborted) {
          setMethodsError(errors.methodsUnavailable);
        }
      } finally {
        busy = false;
      }
    };
    void load();
    const refresh = window.setInterval(load, 7_000);
    const clock = window.setInterval(() => setNow(Date.now()), 250);
    const visible = () => {
      setNow(Date.now());
      void load();
    };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      controller.abort();
      window.clearInterval(refresh);
      window.clearInterval(clock);
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [errors.methodsUnavailable]);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/ontos/account", {
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
    })
      .then(async (response) => {
        if (!response.ok) {
          return;
        }
        const { account } = await response.json();
        if (controller.signal.aborted || !account?.email) {
          return;
        }
        setAccountEmail(account.email);
        checkoutDispatch({
          type: "update",
          update: (current) => ({ ...current, email: account.email }),
        });
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) {
          setAccountReady(true);
        }
      });
    return () => controller.abort();
  }, []);
  const storageRef = useRef<CheckoutStorage | null>(null);
  const completed = useRef<PlacedOrder | null>(null);
  const submitting = useRef(false);
  const [hasUnconfirmedOrder, setHasUnconfirmedOrder] = useState(false);
  const [guestCheckout, setGuestCheckout] = useState(false);

  useEffect(() => {
    try {
      storageRef.current = storage ?? window.sessionStorage;
      setHasUnconfirmedOrder(
        JSON.parse(storageRef.current.getItem(pendingKey) ?? "null")?.sent === true,
      );
      setGuestCheckout(storageRef.current.getItem(guestCheckoutKey) === "true");
      checkoutDispatch({
        type: "hydrate",
        draft: parseCheckoutDraft(storageRef.current.getItem(draftStorageKey)),
        error: "",
      });
    } catch {
      checkoutDispatch({
        type: "hydrate",
        draft: createCheckoutDraft(),
        error: errors.storageUnavailable,
      });
    }
  }, [storage, draftStorageKey, pendingKey, errors.storageUnavailable]);

  useEffect(() => {
    if (!hydrated || !storageRef.current) {
      return;
    }
    try {
      storageRef.current.setItem(draftStorageKey, JSON.stringify({ version: 1, draft }));
      checkoutDispatch({ type: "storage-result", error: "" });
    } catch {
      checkoutDispatch({
        type: "storage-result",
        error: errors.storageUnavailable,
      });
    }
  }, [draft, hydrated, draftStorageKey, errors.storageUnavailable]);

  async function completeOrder(): Promise<PlacedOrder | null> {
    if (completed.current && cart.lines.length === 0) {
      return completed.current;
    }
    if (submitting.current) {
      return null;
    }
    checkoutDispatch({ type: "submit-error", error: "" });
    if (!hydrated || !cartReady) {
      return null;
    }

    let order: PlacedOrder;
    submitting.current = true;
    try {
      if (!storageRef.current) {
        throw new Error(errors.enableStorage);
      }
      const key = pendingKey;
      // Match the order route's inputs, not refreshed catalog/display metadata or unused draft fields.
      const signature = JSON.stringify({
        lines: cart.lines.map((line) => ({
          productId: line.productId,
          variantId: line.variantId || undefined,
          quantity: line.quantity,
          priceMinor: line.priceMinor,
        })),
        email: accountEmail ?? draft.email.trim(),
        deliveryId: draft.deliveryId,
        billing: draft.billing,
        delivery: getDeliveryAddress(draft),
        note: [
          draft.company,
          draft.companyId && `IČ: ${draft.companyId}`,
          draft.vatId && `DIČ: ${draft.vatId}`,
        ]
          .filter(Boolean)
          .join("; ")
          .slice(0, 1000),
      });
      const previous = JSON.parse(storageRef.current.getItem(key) ?? "null");
      if (previous?.sent && previous.signature !== signature) {
        checkoutDispatch({
          type: "submit-error",
          error: errors.previousUnconfirmed,
        });
        return null;
      }
      const clientRequestId =
        previous?.signature === signature ? previous.clientRequestId : `sf-${crypto.randomUUID()}`;
      const pending =
        previous?.signature === signature
          ? previous
          : {
              signature,
              clientRequestId,
              body: JSON.stringify({ cart, draft, clientRequestId }),
              sent: false,
            };
      if (!pending.sent) {
        if (!getDelivery(draft, methods)) {
          checkoutDispatch({ type: "submit-error", error: errors.methodsUnavailable });
          return null;
        }
        if (getReachableStep(3, cart, draft, methods) !== 3) {
          return null;
        }
        storageRef.current.setItem(key, JSON.stringify(pending));
        const checkResponse = await fetch("/api/ontos/cart", {
          method: "POST",
          headers: { "content-type": "application/json", ...marketRequestHeaders() },
          body: JSON.stringify({ cart, deliveryId: draft.deliveryId }),
        });
        const check = await readCheckoutQuote(checkResponse, errors);
        if (!check.canCheckout) {
          throw new CartCheckError(
            check.priceChanged
              ? errors.priceChanged
              : errors.cartUnverifiable(check.issues.join(" ")).replace(/\s+/g, " "),
          );
        }
      }
      // Persist before sending; an uncertain retry must replay these exact bytes, even after refresh.
      pending.sent = true;
      storageRef.current.setItem(key, JSON.stringify(pending));
      setHasUnconfirmedOrder(true);
      const response = await fetch("/api/ontos/orders", {
        method: "POST",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        body: pending.body,
      });
      const result = await readOrderResponse(response, errors).catch((error: unknown) => {
        if (isCheckoutRejectionError(error)) {
          // An explicit rejection is not an uncertain commit; edits may start a new request.
          pending.sent = false;
          storageRef.current!.setItem(key, JSON.stringify(pending));
          setHasUnconfirmedOrder(false);
        }
        throw error;
      });
      order = { id: result.orderNumber, orderId: result.orderId };
      storageRef.current.setItem(key, "null");
      if (!accountEmail) {
        storageRef.current.setItem(
          guestOrderKey,
          JSON.stringify({
            orderId: result.orderId,
            orderNumber: result.orderNumber,
            clientRequestId: pending.clientRequestId,
            email: draft.email.trim(),
          }),
        );
      }
      setHasUnconfirmedOrder(false);
    } catch (error) {
      checkoutDispatch({
        type: "submit-error",
        error:
          isCheckoutRejectionError(error) || isCartCheckError(error)
            ? error.message
            : errors.saveUnconfirmed,
      });
      return null;
    } finally {
      submitting.current = false;
    }
    completed.current = order;
    checkoutDispatch({ type: "submitted" });
    clearCart(activeCartId);
    return order;
  }

  return (
    <CheckoutContext.Provider
      value={{
        draft,
        methods,
        navigationMethods: options?.methods ?? null,
        methodsError,
        accountEmail,
        accountReady,
        guestCheckout,
        chooseGuestCheckout: () => {
          setGuestCheckout(true);
          try {
            storageRef.current?.setItem(guestCheckoutKey, "true");
          } catch {
            /* The choice still holds for this page; storage errors are reported with the draft. */
          }
        },
        ready: hydrated && cartReady,
        submitted,
        hasUnconfirmedOrder,
        storageError: submitError || storageError,
        updateDraft: (update) => checkoutDispatch({ type: "update", update }),
        completeOrder,
      }}
    >
      {children}
    </CheckoutContext.Provider>
  );
}

export function CheckoutProvider(props: { children: ReactNode; storage?: CheckoutStorage }) {
  const { activeCartId } = useCart();
  return <CheckoutCartProvider key={activeCartId} {...props} />;
}

/** Chosen delivery id, or "" outside the checkout (the cart quote also runs in isolated tests). */
export function useCheckoutDeliveryId(): string {
  return useContext(CheckoutContext)?.draft.deliveryId ?? "";
}

export function useCheckout() {
  const value = useContext(CheckoutContext);
  if (!value) {
    throw new Error("useCheckout must be used inside CheckoutProvider");
  }
  return value;
}
