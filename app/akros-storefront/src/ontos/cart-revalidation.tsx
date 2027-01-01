"use client";
import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { Equal } from "effect";
import {
  browserIsGuest,
  customerCartHeaders,
  recheckRefusedSession,
} from "@/features/account/header-session";
import { Button } from "@techsio/ui-kit/atoms/button";
import { closeOpeningQuote, openingQuoteFor } from "@/features/cart/account-carts";
import { useCart } from "@/features/cart/cart-provider";
import {
  useCheckoutChoiceReady,
  useCheckoutDeliveryId,
  useCheckoutPaymentMethodId,
} from "@/features/checkout/checkout-provider";
import {
  cartLineKey,
  getCartSubtotal,
  getLineTotal,
  formatQuantity,
} from "@/features/cart/cart-state";
import type { CartState } from "@/features/cart/cart-state";
import { useDictionary, useFormatPrice, useStorePathname } from "./market-context";
import { marketRequestHeaders } from "./market-locale";
import { hasVerifiedPrices, isCartQuote } from "./cart-quote";
import type { Quote, QuoteLineIssue } from "./cart-quote";

export interface CartQuoteState {
  /** Short reason shown next to a disabled continue action. */
  blockedReason: string;
  /**
   * true only when OntOS confirmed the exact cart (price, availability, quantities and totals) and no newer check of it
   * is pending or failed. A previous amount may still be displayed, but cannot authorize checkout.
   */
  canContinue: boolean;
  /** A quote of the current cart, delivery and payment is on its way; `quote` is still the previous answer. */
  checking: boolean;
  /** false until the cart is loaded and for an empty cart: nothing to verify, nothing blocked. */
  enabled: boolean;
  /** Why the latest verification failed. With a quote, that quote stays shown: it is the last one OntOS confirmed. */
  error: string;
  /**
   * The newest quote OntOS answered, also for an earlier cart, delivery or payment: its amounts stay shown (as
   * updating) while the current scope is checked. Never a confirmation of the current scope (`quote` is).
   */
  lastQuote: Quote | null;
  lineIssues: (productId: string, variantId?: string) => QuoteLineIssue[];
  quote: Quote | null;
  /** Shows a quote the order check read itself (for example new prices to accept). */
  receive: ReceiveCartQuote;
  retry: () => void;
  status: "checking" | "ready" | "error";
}

interface VerifiedQuote {
  fingerprint: string;
  /** Only a confirmed guest can reuse a quote between steps in the same market. */
  guestMarket: string | null;
  quote: Quote;
}

/**
 * A refused quote still carries the owner's fresh sales limits and parcel measurements. Without the measurements a
 * carrier the owner has just refused for this shipment would stay offered on the old ones.
 */
const refreshSalesLimits = (cart: CartState, quote: Quote): CartState => {
  if (hasVerifiedPrices(quote)) {
    return quote.cart;
  }
  return {
    ...cart,
    lines: cart.lines.map((line) => {
      const current = quote.cart.lines.find(
        (candidate) => cartLineKey(candidate) === cartLineKey(line),
      );
      return current &&
        (line.minimumQuantity !== current.minimumQuantity ||
          line.quantityStep !== current.quantityStep ||
          line.stockCount !== current.stockCount ||
          line.lengthMm !== current.lengthMm ||
          line.parcelWeightGrams !== current.parcelWeightGrams)
        ? {
            ...line,
            lengthMm: current.lengthMm,
            minimumQuantity: current.minimumQuantity,
            parcelWeightGrams: current.parcelWeightGrams,
            quantityStep: current.quantityStep,
            stockCount: current.stockCount,
          }
        : line;
    }),
  };
};

const CartQuoteContext = createContext<CartQuoteState | null>(null);

const getQuoteStatus = (quote: Quote | null, error: string): CartQuoteState["status"] => {
  if (quote) {
    return "ready";
  }
  return error ? "error" : "checking";
};

const getBlockedReason = (
  canContinue: boolean,
  status: CartQuoteState["status"],
  quote: Quote | null,
  blocked: ReturnType<typeof useDictionary>["cart"]["quote"]["blocked"],
) => {
  if (canContinue) {
    return "";
  }
  if (status === "checking") {
    return blocked.checking;
  }
  if (status === "error") {
    return blocked.error;
  }
  if (quote?.belowMinimum === true) {
    return quote.issues[0] ?? blocked.issues;
  }
  return quote?.priceChanged === true ? blocked.priceChanged : blocked.issues;
};

/** The cart, delivery and payment a quote answered for. */
interface QuotedScope {
  cart: CartState;
  deliveryId: string;
  paymentMethodId: string;
}

/** Takes a fresh `/api/ontos/cart` answer for that scope; anything that is not a quote is ignored. */
export type ReceiveCartQuote = (scope: QuotedScope, quote: Quote) => void;

const scopeFingerprint = ({ cart, deliveryId, paymentMethodId }: QuotedScope) =>
  JSON.stringify({ cart, deliveryId, paymentMethodId });

const currentGuestMarket = () => (browserIsGuest() ? JSON.stringify(marketRequestHeaders()) : null);

/** Steps between the cart and the recap: nothing is ordered from them, and the recap always asks OntOS again. */
const intermediateSteps = new Set(["/kosik/doprava-platba", "/kosik/dodaci-udaje"]);

/** Where a quote goes: the shown answer, and the cart it refreshed, which OntOS has just answered for. */
interface QuoteSink {
  dispatch: ReturnType<typeof useCart>["dispatch"];
  guestMarket: string | null;
  /** The refreshed cart this answer already covers: its subscription needs no check of its own. */
  handOver: (fingerprint: string) => void;
  update: (snapshot: Partial<QuoteSnapshot>) => void;
}

/** Shows a quote and takes its refreshed sales limits (or accepted cart) into the cart. */
const applyQuote = (
  { cart, deliveryId, paymentMethodId }: QuotedScope,
  quote: Quote,
  { dispatch, guestMarket, handOver, update }: QuoteSink,
) => {
  // A rejected quote refreshes limits and measurements, never quantities or unaccepted prices.
  // The account schema and the quote can serialize identical lines in different key orders.
  // Keep the cart and its fingerprint in that case: a read must not advance the account revision.
  const refreshed = refreshSalesLimits(cart, quote);
  const nextCart = Equal.equals(cart, refreshed) ? cart : refreshed;
  const fingerprint = scopeFingerprint({ cart: nextCart, deliveryId, paymentMethodId });
  update({ error: "", verified: { fingerprint, guestMarket, quote } });
  if (nextCart !== cart) {
    // The updated cart starts its own subscription.
    handOver(fingerprint);
    dispatch({ cart: nextCart, expectedCart: cart, type: "revalidate" });
  }
};

interface QuoteScope {
  cart: CartState;
  /** false until the stored delivery and payment are read: a check without them would only be asked twice. */
  choiceReady: boolean;
  deliveryId: ReturnType<typeof useCheckoutDeliveryId>;
  dispatch: ReturnType<typeof useCart>["dispatch"];
  enabled: boolean;
  paymentMethodId: ReturnType<typeof useCheckoutPaymentMethodId>;
  quoteFailure: string;
  /** The checkout step the shopper is on: entering the cart or the recap always checks the cart again. */
  step: string;
}

interface QuoteSnapshot {
  /** The current scope is waiting for its quote: one is in flight, or due as soon as the tab is visible. */
  checking: boolean;
  error: string;
  receive?: ReceiveCartQuote;
  verified: VerifiedQuote | null;
}

interface QuoteSubscription extends Omit<QuoteSink, "guestMarket">, QuoteScope {
  /** false when the scope's answer is already here: only a return to the tab checks it again. */
  checkNow: boolean;
  /** How long the scope has to hold still first: an edit may be followed by another, an opened step is not. */
  settleMs: number;
}

/** The verdict on this exact scope, null when it failed: the one the page's cart request already brings, else a check of its own. */
const readQuote = async (scope: QuotedScope, signal: AbortSignal): Promise<Quote | null> => {
  const opening = openingQuoteFor(scope.cart, scope);
  if (opening !== null) {
    try {
      const quote = await opening.answer;
      if (quote !== null) {
        return quote === "failed" ? null : quote;
      }
    } finally {
      // Taken, whatever it was: a retry after a broken answer asks the owner itself.
      if (!signal.aborted) {
        closeOpeningQuote();
      }
    }
  }
  const response = await fetch("/api/ontos/cart", {
    body: JSON.stringify(scope),
    cache: "no-store",
    headers: {
      "content-type": "application/json",
      ...marketRequestHeaders(),
      ...customerCartHeaders(),
    },
    method: "POST",
    signal,
  });
  if (response.status === 401) {
    // The page still shows a customer whose session has ended: nothing is quoted until it knows who is here.
    recheckRefusedSession();
    return null;
  }
  const body: unknown = await response.json();
  return response.ok && isCartQuote(body) ? body : null;
};

/**
 * A single cart's request and browser listeners share one cancellation lifetime. The cart is verified when it (or the
 * chosen delivery and payment) changes, when the shopper enters the cart or the recap, when they enter a step between
 * them without a confirmation of this scope, and when they return to the tab; the order verifies it again when sent.
 * From the start of a check until its answer the scope is `checking`, so nothing acts on the previous answer meanwhile.
 */
const subscribeCartQuote = ({
  cart,
  checkNow,
  choiceReady,
  deliveryId,
  dispatch,
  enabled,
  handOver,
  paymentMethodId,
  quoteFailure,
  settleMs,
  update,
}: QuoteSubscription) => {
  let currentReceiver: ReceiveCartQuote | null = null;
  let active: AbortController | null = null;
  let timer: number | undefined;
  // The answer and the end of the check are one change: no render sees the answer still checking.
  const settle = (snapshot: Partial<QuoteSnapshot>) => {
    update({ ...snapshot, checking: false });
  };
  const cancel = () => {
    window.clearTimeout(timer);
    active?.abort();
    active = null;
  };
  // The order check keeps the receiver from the render it started on. A new check or a
  // detached scope retires that receiver, even when the cart later looks identical.
  const begin = (snapshot: Partial<QuoteSnapshot>) => {
    const guestMarket = currentGuestMarket();
    const receive: ReceiveCartQuote = (scope, quote) => {
      if (
        currentReceiver !== receive ||
        !enabled ||
        scope.cart !== cart ||
        scope.deliveryId !== deliveryId ||
        scope.paymentMethodId !== paymentMethodId
      ) {
        return;
      }
      cancel();
      applyQuote(scope, quote, { dispatch, guestMarket, handOver, update: settle });
    };
    currentReceiver = receive;
    update({ ...snapshot, receive });
    return guestMarket;
  };
  const load = async () => {
    if (active || document.visibilityState === "hidden") {
      return;
    }
    window.clearTimeout(timer);
    const controller = new AbortController();
    active = controller;
    const guestMarket = begin({ checking: true });
    // The route owns its deadline. Only a superseding quote or a detached scope aborts this read.
    try {
      const quote = await readQuote({ cart, deliveryId, paymentMethodId }, controller.signal);
      if (controller.signal.aborted) {
        return;
      }
      if (quote === null) {
        settle({ error: quoteFailure });
      } else {
        applyQuote({ cart, deliveryId, paymentMethodId }, quote, {
          dispatch,
          guestMarket,
          handOver,
          update: settle,
        });
      }
    } catch {
      if (!controller.signal.aborted) {
        settle({ error: quoteFailure });
      }
    } finally {
      if (active === controller) {
        active = null;
      }
    }
  };
  const visible = () => {
    void load();
  };
  begin({ checking: enabled && checkNow, error: "", ...(!enabled && { verified: null }) });
  if (enabled && choiceReady) {
    if (checkNow) {
      timer = window.setTimeout(() => {
        void load();
      }, settleMs);
    }
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
  }
  return () => {
    currentReceiver = null;
    cancel();
    window.removeEventListener("focus", visible);
    document.removeEventListener("visibilitychange", visible);
  };
};

/** The newest answer stays until a newer one replaces it: a request in flight or a failed one never blanks prices. */
const createQuoteStore = (verified: VerifiedQuote | null = null) => {
  const initialSnapshot: QuoteSnapshot = { checking: false, error: "", verified };
  let snapshot = initialSnapshot;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<QuoteSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) {
      listener();
    }
  };
  let handedOver: string | null = null;
  let step: string | null = null;
  const handOver = (fingerprint: string) => {
    handedOver = fingerprint;
  };
  /** The latest check confirmed exactly this scope for this session: none is pending and none failed since. */
  const confirms = (fingerprint: string) =>
    !snapshot.checking &&
    snapshot.error === "" &&
    snapshot.verified?.quote.canCheckout === true &&
    snapshot.verified.fingerprint === fingerprint &&
    snapshot.verified.guestMarket !== null &&
    snapshot.verified.guestMarket === currentGuestMarket();
  const attach = (scope: QuoteScope) => {
    const opened = scope.step !== step;
    const fingerprint = scopeFingerprint(scope);
    // A cart an answer just refreshed on this step is that answer's cart, and a step between the cart and the recap
    // continues on the confirmation the shopper came with; anything else (or a retry) is checked now.
    const answered = opened
      ? step !== null && intermediateSteps.has(scope.step) && confirms(fingerprint)
      : handedOver === fingerprint;
    const checkNow = !answered;
    if (scope.enabled && scope.choiceReady) {
      ({ step } = scope);
    }
    handedOver = null;
    return subscribeCartQuote({ ...scope, checkNow, handOver, settleMs: opened ? 0 : 100, update });
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return {
    attach,
    getServerSnapshot: () => initialSnapshot,
    getSnapshot: () => snapshot,
    subscribe,
  };
};

const useCartQuoteValue = (): CartQuoteState => {
  const cs = useDictionary();
  const quoteFailure = cs.cart.quote.failure;
  const { cart, dispatch, ready } = useCart();
  const enabled = ready && cart.lines.length > 0;
  const pendingCut = cart.lines.some(
    (line) => line.cut !== undefined && line.cutQuote === undefined,
  );
  const deliveryId = useCheckoutDeliveryId();
  const paymentMethodId = useCheckoutPaymentMethodId();
  const choiceReady = useCheckoutChoiceReady();
  const fingerprint = scopeFingerprint({ cart, deliveryId, paymentMethodId });
  // Entering the recap always checks the cart again: the shopper decides on what OntOS says now.
  const step = useStorePathname();
  const [store, setStore] = useState(createQuoteStore);
  const { checking, error, receive, verified } = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getServerSnapshot,
  );
  useLayoutEffect(
    () =>
      store.attach({
        cart,
        choiceReady,
        deliveryId,
        dispatch,
        enabled: enabled && !pendingCut,
        paymentMethodId,
        quoteFailure,
        step,
      }),
    [
      cart,
      choiceReady,
      deliveryId,
      dispatch,
      enabled,
      paymentMethodId,
      pendingCut,
      quoteFailure,
      step,
      store,
    ],
  );
  const quote = !pendingCut && verified?.fingerprint === fingerprint ? verified.quote : null;
  const currentError = pendingCut ? cs.product.cutting.offerUnavailable : error;
  const status = getQuoteStatus(quote, currentError);
  const pending = checking || !choiceReady;
  const canContinue = !enabled || (!pending && currentError === "" && quote?.canCheckout === true);
  const gateStatus = currentError === "" ? status : "error";
  return {
    blockedReason: pendingCut
      ? currentError
      : getBlockedReason(
          canContinue,
          pending ? "checking" : gateStatus,
          quote,
          cs.cart.quote.blocked,
        ),
    canContinue,
    checking: enabled && checking,
    enabled,
    error: currentError,
    lastQuote: verified?.quote ?? null,
    lineIssues: (productId, variantId) =>
      (quote?.lineIssues ?? []).filter(
        (issue) =>
          issue.productId === productId &&
          (issue.variantId ?? undefined) === (variantId ?? undefined),
      ),
    quote,
    receive: (scope, answer) => receive?.(scope, answer),
    // A retry starts a new subscription but retains any still-fresh verification.
    retry: () => {
      setStore(createQuoteStore(store.getSnapshot().verified));
    },
    status,
  };
};

/** One shared OntOS cart verification for every checkout step: the cart, steps and summary read it. */
export const CartQuoteProvider = ({ children }: { children: ReactNode }) => {
  const value = useCartQuoteValue();
  return <CartQuoteContext.Provider value={value}>{children}</CartQuoteContext.Provider>;
};

/** null outside the checkout (or in tests without a provider): callers behave as before. */
export const useCartQuote = (): CartQuoteState | null => useContext(CartQuoteContext);

const QuotePriceChanges = ({ checking, quote }: { checking: boolean; quote: Quote }) => {
  const cs = useDictionary();
  const { cart, dispatch } = useCart();
  const formatPrice = useFormatPrice();
  const formatTotal = (minor: number | null) => (minor === null ? "—" : formatPrice(minor));
  return (
    <div role="alert">
      <p className="font-bold">{cs.cart.quote.priceChangedTitle}</p>
      <p>{cs.cart.quote.priceChangedHint}</p>
      <ul className="my-4 grid gap-4">
        {quote.cart.lines.map((next) => {
          const previous = cart.lines.find((line) => cartLineKey(line) === cartLineKey(next));
          if (!previous) {
            return null;
          }
          const before = getLineTotal(previous);
          const after = getLineTotal(next);
          if (
            previous.priceMinor === next.priceMinor &&
            before === after &&
            previous.priceGroupStamp === next.priceGroupStamp
          ) {
            return null;
          }
          return (
            <li className="min-w-0 wrap-anywhere" key={cartLineKey(next)}>
              <p className="font-bold">
                {next.name}
                {next.variantLabel !== undefined && next.variantLabel !== ""
                  ? ` – ${next.variantLabel}`
                  : ""}
              </p>
              <p>
                {cs.cart.quote.unitPriceLine(next.unit)} {formatPrice(previous.priceMinor)} →{" "}
                <strong>{formatPrice(next.priceMinor)}</strong>
              </p>
              <p>
                {cs.cart.quote.priceChangeLine(formatQuantity(next.quantity), next.unit)}{" "}
                {formatTotal(before)} → <strong>{formatTotal(after)}</strong>
              </p>
            </li>
          );
        })}
      </ul>
      <p className="mb-4 font-bold">
        {cs.cart.quote.goodsTotal}: {formatTotal(getCartSubtotal(cart))} →{" "}
        {formatTotal(getCartSubtotal(quote.cart))}
      </p>
      <Button
        disabled={checking}
        onClick={() => dispatch({ cart: quote.cart, expectedCart: cart, type: "revalidate" })}
        size="sm"
        type="button"
      >
        {cs.cart.quote.acceptPrices}
      </Button>
    </div>
  );
};

const QuoteStatus = ({ checking }: { checking: boolean }) => {
  const { checking: pending, verified } = useDictionary().cart.quote;
  return (
    <p className="grid wrap-anywhere">
      <span className="col-start-1 row-start-1">{checking ? pending : verified}</span>
      <span
        aria-hidden="true"
        className="invisible col-start-1 row-start-1 before:content-[attr(data-reserve)]"
        data-reserve={checking ? verified : pending}
      />
    </p>
  );
};

const QuoteDetails = ({
  checking,
  error,
  quote,
  retry,
}: Pick<CartQuoteState, "checking" | "error" | "retry"> & { quote: Quote }) => {
  const cs = useDictionary();
  if (quote.belowMinimum === true) {
    return <output>{cs.checkout.errors.minimumGoods}</output>;
  }
  let confirmation: ReactNode = null;
  if (quote.priceChanged) {
    confirmation = <QuotePriceChanges checking={checking} quote={quote} />;
  } else if (quote.canCheckout) {
    // A previous confirmation is no longer authoritative after a failed refresh.
    confirmation = checking || error === "" ? <QuoteStatus checking={checking} /> : null;
  } else if (quote.issues.length === 0) {
    confirmation = (
      <div className="grid gap-3" role="alert">
        <p>{cs.cart.quote.notConfirmed(error)}</p>
        <Button className="w-fit" onClick={retry} severity="primary" size="sm" type="button">
          {cs.cart.quote.retry}
        </Button>
      </div>
    );
  }
  return (
    <>
      {quote.issues.length > 0 && (
        <div className="grid gap-2 border-l-4 border-(--color-danger) pl-3" role="alert">
          <p className="font-bold">{cs.cart.quote.blockedTitle}</p>
          <ul className="grid gap-1">
            {quote.issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
          <p>{cs.cart.quote.blockedHint}</p>
        </div>
      )}
      {confirmation}
    </>
  );
};

export const CartRevalidation = () => {
  const cs = useDictionary();
  const { cart } = useCart();
  const state = useCartQuote();
  if (!cart.lines.length || !state) {
    return null;
  }
  const { checking, error, quote, retry, status } = state;
  let content: ReactNode = null;
  if (status === "error") {
    content = (
      <div className="grid gap-3 border-l-4 border-(--color-danger) pl-3" role="alert">
        <p className="font-bold">{cs.cart.quote.errorTitle}</p>
        <p>{cs.cart.quote.errorHint(error)}</p>
        <Button className="w-fit" onClick={retry} severity="primary" size="sm" type="button">
          {cs.cart.quote.retry}
        </Button>
      </div>
    );
  } else if (status === "checking") {
    content = <QuoteStatus checking />;
  } else if (quote) {
    content = (
      <>
        <QuoteDetails checking={checking} error={error} quote={quote} retry={retry} />
        {!checking && error !== "" && quote.canCheckout && (
          <div className="grid gap-3" data-sf-cart-quote-refresh="failed">
            <p>{cs.cart.quote.refreshFailed}</p>
            <Button className="w-fit" onClick={retry} severity="secondary" size="sm" type="button">
              {cs.cart.quote.retry}
            </Button>
          </div>
        )}
      </>
    );
  }
  return (
    <section
      aria-label={cs.cart.quote.sectionLabel}
      aria-live="polite"
      className="mb-(--dimension-16) grid gap-2 rounded-sm bg-(--color-base) p-4 text-sm"
      data-sf-cart-quote={status}
    >
      <p className="font-bold" data-sf-cart-label>
        {cs.cart.quote.label}
      </p>
      {content}
    </section>
  );
};
