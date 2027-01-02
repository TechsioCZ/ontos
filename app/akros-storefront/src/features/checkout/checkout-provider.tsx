"use client";

import {
  AkrosParcelSettingsSchema,
  AkrosPickupLocationsSchema,
} from "@app/merchandise-storefront-contracts/akros-shipping";
import { Option, Result, Schema } from "effect";
import type { Dispatch, ReactNode } from "react";
import type { Dictionary } from "@/i18n";
import type { CartState } from "@/features/cart/cart-state";
import { CartCutRequestSchema } from "@/features/cart/cart-state";
import type {
  CheckoutDraft,
  DeliveryMethod,
  PaymentMethod,
} from "@/features/checkout/checkout-state";
import {
  CheckoutMarketError,
  CheckoutPriceError,
  CheckoutRejectionError,
  CheckoutRequestRefusedError,
  CheckoutTermsError,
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
import { onCustomerDataReset } from "@/features/cart/reset-customer-data";
import {
  customerCartHeaders,
  loadCheckoutEmail,
  useCheckoutAccount,
} from "@/features/account/header-session";
import { useCart } from "@/features/cart/cart-provider";
import type { OrderedLine } from "@/features/cart/cart-provider";
import {
  createCheckoutDraft,
  getDelivery,
  getPayment,
  getReachableStep,
  getDeliveryAddress,
  orderDraft,
  parseCheckoutDraft,
} from "@/features/checkout/checkout-state";
import { useDictionary, useMarketCountries } from "@/ontos/market-context";
import type { ReceiveCartQuote } from "@/ontos/cart-revalidation";
import { isCartQuote, ShippingFromMinorSchema } from "@/ontos/cart-quote";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { guestOrderKey } from "./guest-order-confirmation";
import { shippingForCart } from "./shipping-for-cart";
import type { ShippingOptions } from "./shipping-for-cart";
import { OrderNotPlacedError } from "./order-not-placed-error";

const isCheckoutRejectionError = Schema.is(Schema.instanceOf(CheckoutRejectionError));
const isCheckoutMarketError = Schema.is(Schema.instanceOf(CheckoutMarketError));
const isCheckoutTermsError = Schema.is(Schema.instanceOf(CheckoutTermsError));
const isCheckoutPriceError = Schema.is(Schema.instanceOf(CheckoutPriceError));
/** A cart check that refused the order: its owner-authored message is shown as is. */
class CartCheckError extends Error {
  override name = "CartCheckError";
}
const isCartCheckError = Schema.is(Schema.instanceOf(CartCheckError));
const isCheckoutRequestRefusedError = Schema.is(Schema.instanceOf(CheckoutRequestRefusedError));
type CheckoutErrors = Dictionary["checkout"]["errors"];

const submitErrorAction = "submit-error";
const storageResultAction = "storage-result";
const methodsSchema = Schema.fromJsonString(
  Schema.Struct({
    parcelTariffs: Schema.optionalKey(AkrosParcelSettingsSchema),
    paymentMethods: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        shippingMethodIds: Schema.Array(Schema.String),
        title: Schema.String,
      }),
    ),
    shippingMethods: Schema.Array(
      Schema.Struct({
        fromMinor: Schema.optionalKey(ShippingFromMinorSchema),
        id: Schema.String,
        pickupBranches: Schema.optionalKey(AkrosPickupLocationsSchema),
        priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        title: Schema.String,
      }),
    ),
  }),
);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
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

const decodeOrderedLines = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      cart: Schema.Struct({
        lines: Schema.Array(
          Schema.Struct({
            cut: Schema.optionalKey(CartCutRequestSchema),
            productId: Schema.String,
            quantity: Schema.Finite,
            variantId: Schema.optionalKey(Schema.String),
          }),
        ),
      }),
    }),
  ),
);

interface PlacedOrder {
  id: string;
  /** The lines of the request OntOS placed, which may be fewer than the cart holds now. */
  ordered: readonly OrderedLine[];
  orderId: string;
  redirectUrl?: string;
}

const draftKey = "sf-checkout-v2";
const guestCheckoutKey = "sf-checkout-guest";
type DraftUpdate = (draft: CheckoutDraft) => CheckoutDraft;
type CheckoutStorage = Pick<Storage, "getItem" | "setItem">;

interface CheckoutContextValue {
  /** Accepts the changed shipping/payment prices (`termsChange.to`) as the terms the order is placed at. */
  acceptTerms: () => void;
  accountEmail: string | null;
  accountReady: boolean;
  chooseGuestCheckout: () => void;
  /** Sends the order at the accepted terms; a fresh cart quote it reads goes to `receiveQuote`. */
  completeOrder: (
    receiveQuote?: ReceiveCartQuote,
    shownTotalMinor?: number,
  ) => Promise<PlacedOrder | null>;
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
  /** This page sent an order and waits for OntOS's answer: one in-progress state, nothing else to act on. */
  sending: boolean;
  storageError: string;
  submitted: boolean;
  /** The chosen methods' prices changed since the shopper accepted them; no order is sent until they accept again. */
  termsChange: { from: CheckoutTerms; to: CheckoutTerms } | null;
  updateDraft: (update: DraftUpdate) => void;
  vatIdError?: string;
}

const CheckoutContext = createContext<CheckoutContextValue | null>(null);

interface CheckoutState {
  accountEmail: string | null;
  accountReady: boolean;
  draft: CheckoutDraft;
  hydrated: boolean;
  invalidVatId?: boolean;
  /** An order this page sent and still waits for; a placed one keeps it until its confirmation opens. */
  sending: boolean;
  storageError: string;
  submitError?: string;
  submitted: boolean;
}
type CheckoutAction =
  | { email: string | null; type: "account" }
  | { draft: CheckoutDraft; error: string; type: "hydrate" }
  | { type: "update"; update: DraftUpdate }
  | { error: string; type: typeof storageResultAction }
  | { error: string; invalidVatId?: boolean; type: typeof submitErrorAction }
  | { type: "send" }
  | { type: "send-ended" }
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
      const draft = action.update(state.draft);
      return state.invalidVatId === true && draft.vatId !== state.draft.vatId
        ? { ...state, draft, invalidVatId: false, submitError: "" }
        : { ...state, draft };
    }
    case submitErrorAction: {
      return { ...state, invalidVatId: action.invalidVatId, submitError: action.error };
    }
    case storageResultAction: {
      return state.storageError === action.error ? state : { ...state, storageError: action.error };
    }
    case "send": {
      return { ...state, sending: true };
    }
    case "send-ended": {
      return { ...state, sending: false };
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
          parcelTariffs: decoded.success.parcelTariffs,
          paymentMethods: [...decoded.success.paymentMethods],
        }
      : null;
  } catch {
    return null;
  }
};

/** The chosen delivery and payment with the shipping price and payment fee OntOS offers for them. */
export interface CheckoutTerms {
  deliveryId: string;
  paymentMethodId: string;
  paymentMinor: number;
  shippingFromMinor?: number;
  shippingMinor: number;
}

/** The draft's terms in a list, or null when the list does not offer its delivery or payment. */
const termsOf = (draft: CheckoutDraft, options: ShippingOptions | null): CheckoutTerms | null => {
  const delivery = options === null ? undefined : getDelivery(draft, options.methods);
  const payment = options === null ? undefined : getPayment(draft, options.paymentMethods);
  return delivery === undefined || payment === undefined
    ? null
    : {
        deliveryId: delivery.id,
        paymentMethodId: payment.id,
        paymentMinor: payment.priceMinor,
        shippingFromMinor: delivery.fromMinor,
        shippingMinor: delivery.priceMinor,
      };
};
const sameChoice = (left: CheckoutTerms, right: CheckoutTerms) =>
  left.deliveryId === right.deliveryId && left.paymentMethodId === right.paymentMethodId;
const sameTerms = (left: CheckoutTerms, right: CheckoutTerms) =>
  sameChoice(left, right) &&
  left.shippingFromMinor === right.shippingFromMinor &&
  left.shippingMinor === right.shippingMinor &&
  left.paymentMinor === right.paymentMinor;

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
const createCheckoutReads = () => {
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

/** Reads of the whole checkout: they belong to no cart, so hydrating or switching one neither cancels nor repeats them. */
const useCheckoutReads = () => {
  const cartOwner = useCheckoutAccount()?.cartOwner;
  useEffect(() => {
    const controller = new AbortController();
    if (cartOwner !== undefined) {
      void loadCheckoutEmail(cartOwner, controller.signal);
    }
    return () => controller.abort();
  }, [cartOwner]);
  const [reads] = useReducer(retainCheckoutReads, undefined, createCheckoutReads);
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
  /** The terms the shopper accepted; the order carries them and OntOS refuses it at any other price. */
  acceptedTerms: CheckoutTerms | null;
  accountEmail: string | null;
  cart: CartState;
  checkoutDispatch: Dispatch<CheckoutAction>;
  /** The market's countries an address must be in. */
  countries: readonly string[];
  draft: CheckoutDraft;
  errors: CheckoutErrors;
  key: string;
  receiveQuote: ReceiveCartQuote | undefined;
  refreshShippingOptions: () => Promise<ShippingOptions | null>;
  setHasUnconfirmedOrder: (sent: boolean) => void;
  /** The order total the recap showed (the owner's quote); the owner refuses the order at another total. */
  shownTotalMinor: number | undefined;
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
      ["pickupBranch", draft.pickupBranch],
      ["shipTogether", draft.shipTogether === false ? false : undefined],
      ["paymentMethodId", draft.paymentMethodId],
      ["billing", draft.billing],
      ["delivery", getDeliveryAddress(draft)],
      ["orderNote", draft.note],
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

/** A fresh cart quote; its answer also replaces the shown one, so the page offers what it found (new prices). */
const requestCartQuote = async (
  cart: CartState,
  draft: CheckoutDraft,
  receiveQuote: ReceiveCartQuote | undefined,
) => {
  const scope = { cart, deliveryId: draft.deliveryId, paymentMethodId: draft.paymentMethodId };
  const response = await fetch("/api/ontos/cart", {
    body: JSON.stringify(scope),
    headers: {
      "content-type": "application/json",
      ...marketRequestHeaders(),
      ...customerCartHeaders(),
    },
    method: "POST",
  });
  if (!response.ok || receiveQuote === undefined) {
    return response;
  }
  // The body is read once: the page takes the quote and the order check reads the same bytes.
  const text = await response.text();
  const body: unknown = Option.getOrNull(decodeJson(text));
  if (isCartQuote(body)) {
    receiveQuote(scope, body);
  }
  return new Response(text, { headers: response.headers, status: response.status });
};

const checkCartQuote = async (
  answer: Response,
  {
    acceptedTerms,
    errors,
    refreshShippingOptions,
  }: Pick<PresendInput, "acceptedTerms" | "errors" | "refreshShippingOptions">,
) => {
  const check = await readCheckoutQuote(answer, errors);
  if (!check.canCheckout) {
    throw new CartCheckError(
      check.priceChanged
        ? errors.priceChanged
        : errors.cartUnverifiable(check.issues.join(" ")).replaceAll(/\s+/gu, " "),
    );
  }
  // A new freight estimate can leave both the charged shipping and the quoted subtotal unchanged.
  const shippingFromMinor = isCartQuote(check) ? check.totals?.shippingFromMinor : undefined;
  if (shippingFromMinor !== acceptedTerms?.shippingFromMinor) {
    await refreshShippingOptions();
    throw new CartCheckError(errors.termsChanged);
  }
};

type PresendInput = Pick<
  SubmitOrderInput,
  "acceptedTerms" | "cart" | "draft" | "errors" | "receiveQuote" | "refreshShippingOptions"
>;

/** Reads the options and the cart again so the page shows the terms OntOS offers now. */
const showCurrentTerms = async ({
  cart,
  draft,
  receiveQuote,
  refreshShippingOptions,
}: Omit<PresendInput, "acceptedTerms" | "errors">) => {
  await refreshShippingOptions();
  await requestCartQuote(cart, draft, receiveQuote).catch(() => null);
};

/**
 * OntOS refused a shown price (shipping/payment terms or a goods price): show the current ones, so the recap offers
 * "Přijmout nové podmínky" or the cart panel "Přijmout nové ceny".
 */
const showRefusedTerms = async (
  error: CheckoutRejectionError,
  input: Omit<PresendInput, "acceptedTerms" | "errors">,
) => {
  if (isCheckoutTermsError(error) || isCheckoutPriceError(error)) {
    await showCurrentTerms(input);
  }
};

/**
 * A new order is checked against the options OntOS returns now, never against the list on screen: "" when they
 * still offer the accepted terms, the shopper's error otherwise, null when the step itself is no longer reachable.
 */
const presendError = (
  offered: ShippingOptions | null,
  {
    acceptedTerms,
    cart,
    countries,
    draft,
    errors,
  }: Pick<SubmitOrderInput, "acceptedTerms" | "cart" | "countries" | "draft" | "errors">,
): string | null => {
  const current = shippingForCart(offered, cart, draft.deliveryId);
  if (current === null) {
    return errors.methodsUnavailable;
  }
  const fresh = termsOf(draft, current);
  if (fresh === null) {
    // The published list moves the shopper back to delivery and payment.
    return errors.methodsNoLongerOffered;
  }
  if (acceptedTerms === null || !sameTerms(fresh, acceptedTerms)) {
    return errors.termsChanged;
  }
  return getReachableStep(3, cart, draft, current.methods, current.paymentMethods, countries) === 3
    ? ""
    : null;
};

const decodeBodyTerms = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ terms: Schema.optionalKey(Schema.Unknown) })),
);
/**
 * The stored request to send again: a sent one is replayed byte for byte (its outcome is uncertain); an unsent one only
 * while it carries the terms accepted now, otherwise a new request goes out at the new terms.
 */
const reusablePending = (
  previous: PendingOrder | null,
  signature: string,
  terms: ShownTerms | null,
): PendingOrder | null => {
  if (previous?.signature !== signature) {
    return null;
  }
  const sentTerms = Option.getOrUndefined(decodeBodyTerms(previous.body))?.terms ?? null;
  return previous.sent || JSON.stringify(sentTerms) === JSON.stringify(terms) ? previous : null;
};

const placementSchema = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      orderId: Schema.String,
      orderNumber: Schema.String,
      paymentRedirectUrl: Schema.optionalKey(
        Schema.String.check(Schema.isPattern(/^\/(?!\/)[^\s]{1,2048}$/u)),
      ),
      state: Schema.Literal("placed"),
    }),
    Schema.Struct({ state: Schema.Literal("not-placed") }),
  ]),
);

/**
 * Settles a submission by its id alone: OntOS answers its order, or fences the id so nothing is ever placed for it
 * ("not placed" is final). Throws when OntOS cannot answer.
 */
const requestPlacement = async (clientRequestId: string, errors: CheckoutErrors) => {
  const response = await fetch("/api/ontos/orders/placement", {
    body: JSON.stringify({ clientRequestId }),
    headers: { "content-type": "application/json", ...marketRequestHeaders() },
    method: "POST",
  });
  const decoded = response.ok
    ? Schema.decodeUnknownResult(placementSchema)(await response.text())
    : null;
  if (decoded === null || Result.isFailure(decoded)) {
    throw new Error(errors.saveUnconfirmed);
  }
  return decoded.success;
};

interface SentOrder {
  orderId: string;
  orderNumber: string;
  paymentRedirectUrl?: string | undefined;
}

/**
 * The outcome of a sent submission: the order (placed or replayed), an explicit rejection, or, when the storefront
 * refused the stored request itself (400, e.g. a request saved before a format change), OntOS's own answer by the
 * submission id: the placed order, or a definite "not placed" that releases the submission. Only an answer nobody
 * can give (outage, timeout) leaves the submission unconfirmed.
 */
type SettleInput = Pick<SubmitOrderInput, "errors" | "key" | "setHasUnconfirmedOrder" | "storage">;

/** The order OntOS settled the submission with; a final "not placed" releases it (the next order is a new id). */
const settleSubmission = async (
  pending: PendingOrder,
  { errors, key, setHasUnconfirmedOrder, storage }: SettleInput,
): Promise<SentOrder> => {
  const placement = await requestPlacement(pending.clientRequestId, errors);
  if (placement.state === "placed") {
    return placement;
  }
  storage.setItem(key, "null");
  setHasUnconfirmedOrder(false);
  throw new OrderNotPlacedError(errors.notPlaced);
};

const readSentOrder = async (
  response: Response,
  pending: PendingOrder,
  input: SettleInput,
): Promise<SentOrder> => {
  try {
    return await readOrderResponse(response, input.errors);
  } catch (error) {
    // A market closed since an earlier send does not tell whether that send was placed: OntOS settles it by its id.
    const unsettled = pending.sent && isCheckoutMarketError(error);
    if (!unsettled && !isCheckoutRequestRefusedError(error)) {
      throw error;
    }
  }
  return await settleSubmission(pending, input);
};

/** An answer that decides the submission: no recovery is needed after it. */
const isFinalAnswer = Schema.is(
  Schema.Union([Schema.instanceOf(CheckoutRejectionError), Schema.instanceOf(OrderNotPlacedError)]),
);

/** Clears the settled submission and keeps the guest's receipt for the confirmation page. */
const placedOrderOf = (
  result: SentOrder,
  pending: PendingOrder,
  {
    accountEmail,
    draft,
    key,
    setHasUnconfirmedOrder,
    storage,
  }: Pick<
    SubmitOrderInput,
    "accountEmail" | "draft" | "key" | "setHasUnconfirmedOrder" | "storage"
  >,
): PlacedOrder => {
  storage.setItem(key, "null");
  if (accountEmail === null || accountEmail === "") {
    storage.setItem(
      guestOrderKey,
      JSON.stringify({
        clientRequestId: pending.clientRequestId,
        email: draft.email.trim(),
        // The guest's confirmation shows the note the order carries (the order route sends it trimmed).
        note: draft.note.trim(),
        orderId: result.orderId,
        orderNumber: result.orderNumber,
      }),
    );
  }
  setHasUnconfirmedOrder(false);
  const placedOrder: PlacedOrder = {
    id: result.orderNumber,
    ordered: Option.getOrUndefined(decodeOrderedLines(pending.body))?.cart.lines ?? [],
    orderId: result.orderId,
  };
  if (result.paymentRedirectUrl !== undefined) {
    placedOrder.redirectUrl = result.paymentRedirectUrl;
  }
  return placedOrder;
};

/** The terms the recap showed: the accepted shipping price and payment fee, and the owner's total when it showed one. */
interface ShownTerms {
  paymentMinor: number;
  shippingFromMinor?: number;
  shippingMinor: number;
  totalMinor?: number;
}
const shownTermsOf = (accepted: CheckoutTerms, totalMinor: number | undefined): ShownTerms => {
  const terms: ShownTerms = {
    paymentMinor: accepted.paymentMinor,
    shippingFromMinor: accepted.shippingFromMinor,
    shippingMinor: accepted.shippingMinor,
  };
  if (totalMinor !== undefined) {
    terms.totalMinor = totalMinor;
  }
  return terms;
};

const submitOrder = async ({
  acceptedTerms,
  accountEmail,
  cart,
  checkoutDispatch,
  countries,
  draft,
  errors,
  key,
  receiveQuote,
  refreshShippingOptions,
  setHasUnconfirmedOrder,
  shownTotalMinor,
  storage,
}: SubmitOrderInput): Promise<PlacedOrder | null> => {
  // Whether this call has a sent submission: only then can a lost answer leave it unconfirmed.
  let sent = false;
  try {
    // Match the order route's inputs, not refreshed catalog/display metadata or unused draft fields.
    const signature = orderSignature({ accountEmail, cart, draft });
    const previous = readPendingOrder(storage, key);
    if (previous?.sent === true && previous.signature !== signature) {
      // The cart or details changed since: the earlier submission is settled by its id, never sent again.
      sent = true;
      const settled = await settleSubmission(previous, {
        errors,
        key,
        setHasUnconfirmedOrder,
        storage,
      });
      return placedOrderOf(settled, previous, {
        accountEmail,
        draft,
        key,
        setHasUnconfirmedOrder,
        storage,
      });
    }
    // The shipping price, payment fee and total the shopper accepted travel with the order; OntOS refuses any other.
    const terms = acceptedTerms && shownTermsOf(acceptedTerms, shownTotalMinor);
    const clientRequestId = `sf-${crypto.randomUUID()}`;
    const pending: PendingOrder = reusablePending(previous, signature, terms) ?? {
      body: JSON.stringify({ cart, clientRequestId, draft, terms }),
      clientRequestId,
      sent: false,
      signature,
    };
    if (!pending.sent) {
      // Both fresh checks run side by side and both must pass; whatever stops the order, the page shows the new quote.
      const quoted = requestCartQuote(cart, draft, receiveQuote);
      const [offered] = await Promise.all([refreshShippingOptions(), quoted.catch(() => null)]);
      const stop = presendError(offered, { acceptedTerms, cart, countries, draft, errors });
      if (stop !== "") {
        if (stop !== null) {
          checkoutDispatch({ error: stop, type: submitErrorAction });
        }
        return null;
      }
      storage.setItem(key, JSON.stringify(pending));
      await checkCartQuote(await quoted, { acceptedTerms, errors, refreshShippingOptions });
    }
    // Persist before sending; an uncertain retry must replay these exact bytes, even after refresh. While this page
    // waits for the answer the submission is in progress, not unconfirmed: only a send that ends without an answer is.
    storage.setItem(key, JSON.stringify({ ...pending, sent: true }));
    sent = true;
    const response = await fetch("/api/ontos/orders", {
      body: pending.body,
      headers: { "content-type": "application/json", ...marketRequestHeaders() },
      method: "POST",
    });
    let result: SentOrder;
    try {
      result = await readSentOrder(response, pending, {
        errors,
        key,
        setHasUnconfirmedOrder,
        storage,
      });
    } catch (error) {
      if (isCheckoutRejectionError(error)) {
        // An explicit rejection is not an uncertain commit; edits may start a new request.
        storage.setItem(key, JSON.stringify({ ...pending, sent: false }));
        setHasUnconfirmedOrder(false);
        await showRefusedTerms(error, { cart, draft, receiveQuote, refreshShippingOptions });
      }
      throw error;
    }

    return placedOrderOf(result, pending, {
      accountEmail,
      draft,
      key,
      setHasUnconfirmedOrder,
      storage,
    });
  } catch (error) {
    if (sent && !isFinalAnswer(error)) {
      // The send ended without an answer (network, timeout, outage): offer to verify it.
      setHasUnconfirmedOrder(true);
    }
    checkoutDispatch({
      error:
        isFinalAnswer(error) || isCartCheckError(error) ? error.message : errors.saveUnconfirmed,
      invalidVatId: isCheckoutRejectionError(error) && error.field === "vatId",
      type: submitErrorAction,
    });
    return null;
  }
};

const useCheckoutContextValue = ({
  reads: { methodsStatus, options: offers, refreshShippingOptions },
  storage,
}: {
  reads: ReturnType<typeof useCheckoutReads>;
  storage?: CheckoutStorage;
}): CheckoutContextValue => {
  const { activeCartId, cart, clearCart, ready: cartReady, storageScope } = useCart();
  // Cart ids repeat in every market (each has a "default" cart): checkout state is scoped by market too.
  const cartStorageId = storageScope ? `${storageScope}:${activeCartId}` : activeCartId;
  const draftStorageKey = cartStorageId === "default" ? draftKey : `${draftKey}:${cartStorageId}`;
  const pendingKey = `akros-ontos-pending:${cartStorageId}`;
  const [
    {
      accountEmail,
      accountReady,
      draft,
      hydrated,
      invalidVatId,
      sending,
      storageError,
      submitError,
      submitted,
    },
    checkoutDispatch,
  ] = useReducer(checkoutReducer, undefined, () => ({
    accountEmail: null,
    accountReady: false,
    draft: createCheckoutDraft(),
    hydrated: false,
    sending: false,
    storageError: "",
    submitError: "",
    submitted: false,
  }));
  const { errors } = useDictionary().checkout;
  const countries = useMarketCountries();
  const account = useCheckoutAccount();
  useEffect(() => {
    if (account !== null && account.cartOwner === undefined) {
      checkoutDispatch({ email: account.email, type: "account" });
    }
  }, [account]);
  const options = shippingForCart(offers, cart, draft.deliveryId);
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

  // The terms the shopper accepted: a new choice is accepted as shown, a price change of the same choice waits for
  // `acceptTerms`. Adjusted while rendering, so the change is visible in the same render that shows the new price.
  const currentTerms = termsOf(draft, options);
  const [acceptedTerms, setAcceptedTerms] = useState<CheckoutTerms | null>(null);
  if (
    currentTerms !== null &&
    (acceptedTerms === null || !sameChoice(acceptedTerms, currentTerms))
  ) {
    setAcceptedTerms(currentTerms);
  }
  const termsChange =
    currentTerms !== null && acceptedTerms !== null && !sameTerms(acceptedTerms, currentTerms)
      ? { from: acceptedTerms, to: currentTerms }
      : null;

  const completeOrder = async (
    receiveQuote?: ReceiveCartQuote,
    shownTotalMinor?: number,
  ): Promise<PlacedOrder | null> => {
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
    checkoutDispatch({ type: "send" });
    const order = await submitOrder({
      acceptedTerms,
      accountEmail,
      cart,
      checkoutDispatch,
      countries,
      draft: orderDraft(draft, cart),
      errors,
      key: pendingKey,
      receiveQuote,
      refreshShippingOptions,
      setHasUnconfirmedOrder,
      shownTotalMinor,
      storage: resolvedStorage,
    });
    submitting.current = false;
    if (order === null) {
      checkoutDispatch({ type: "send-ended" });
      return null;
    }
    completed.current = order;
    checkoutDispatch({ type: "submitted" });
    clearCart(activeCartId, order.ordered);
    return order;
  };

  return {
    acceptTerms: () => {
      checkoutDispatch({ error: "", type: submitErrorAction });
      setAcceptedTerms(currentTerms);
    },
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
    sending,
    storageError: submitError === "" || submitError === undefined ? storageError : submitError,
    submitted,
    termsChange,
    updateDraft: (update) => checkoutDispatch({ type: "update", update }),
    vatIdError: invalidVatId === true ? errors.invalidVatId : undefined,
  };
};

const CheckoutCartProvider = ({
  children,
  reads,
  storage,
}: {
  children: ReactNode;
  reads: ReturnType<typeof useCheckoutReads>;
  storage?: CheckoutStorage;
}) => {
  const value = useCheckoutContextValue({ reads, storage });
  return <CheckoutContext.Provider value={value}>{children}</CheckoutContext.Provider>;
};

export const CheckoutProvider = (props: { children: ReactNode; storage?: CheckoutStorage }) => {
  const { activeCartId } = useCart();
  const [reset, clear] = useReducer((generation: number) => generation + 1, 0);
  useEffect(() => onCustomerDataReset(clear), []);
  const reads = useCheckoutReads();
  return <CheckoutCartProvider key={`${reset}:${activeCartId}`} reads={reads} {...props} />;
};

/** Chosen delivery id, or "" outside the checkout (the cart quote also runs in isolated tests). */
export const useCheckoutDeliveryId = (): string =>
  useContext(CheckoutContext)?.draft.deliveryId ?? "";

/** Chosen payment method id, or "" outside the checkout (the cart quote also runs in isolated tests). */
export const useCheckoutPaymentMethodId = (): string =>
  useContext(CheckoutContext)?.draft.paymentMethodId ?? "";

/** The shopper's stored delivery and payment are in: until then "" only means they were not read yet. */
export const useCheckoutChoiceReady = (): boolean => useContext(CheckoutContext)?.ready ?? true;

export const useCheckout = () => {
  const value = useContext(CheckoutContext);
  if (!value) {
    throw new Error("useCheckout must be used inside CheckoutProvider");
  }
  return value;
};
