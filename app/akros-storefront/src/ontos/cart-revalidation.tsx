"use client";
import { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { Schema } from "effect";
import { Button } from "@techsio/ui-kit/atoms/button";
import { useCart } from "@/features/cart/cart-provider";
import {
  useCheckoutDeliveryId,
  useCheckoutPaymentMethodId,
} from "@/features/checkout/checkout-provider";
import {
  CartCutRequestSchema,
  cartLineKey,
  getCartSubtotal,
  getLineTotal,
  formatQuantity,
} from "@/features/cart/cart-state";
import type { CartState } from "@/features/cart/cart-state";
import { useDictionary, useFormatPrice } from "./market-context";
import { marketRequestHeaders } from "./market-locale";

interface QuoteLineIssue {
  belowPackage?: { firstOrderableQuantity: number; stockOnHand: number; unit: string };
  code: string;
  message: string;
  productId: string;
  variantId?: string;
}
interface QuoteTotals {
  netMinor: number;
  paymentMinor?: number;
  shippingMinor: number | null;
  totalMinor: number;
  totalVatMinor: number;
}
export interface Quote {
  canCheckout: boolean;
  cart: CartState;
  issues: string[];
  lineIssues?: QuoteLineIssue[];
  priceChanged: boolean;
  totals?: QuoteTotals | null;
}

export interface CartQuoteState {
  /** Short reason shown next to a disabled continue action. */
  blockedReason: string;
  /** true only when OntOS confirmed the exact cart (price, availability, quantities and totals). */
  canContinue: boolean;
  /** false until the cart is loaded and for an empty cart: nothing to verify, nothing blocked. */
  enabled: boolean;
  error: string;
  lineIssues: (productId: string, variantId?: string) => QuoteLineIssue[];
  quote: Quote | null;
  retry: () => void;
  status: "checking" | "ready" | "error";
}

const quoteLine = Schema.Struct({
  cut: Schema.optionalKey(CartCutRequestSchema),
  cutQuote: Schema.optionalKey(OrderCutSnapshotSchema),
  imageAlt: Schema.String,
  imageSrc: Schema.String,
  minimumQuantity: Schema.Number,
  name: Schema.String,
  priceExcludingVatMinor: Schema.optional(Schema.Number),
  priceMinor: Schema.Number,
  productId: Schema.String,
  quantity: Schema.Number,
  quantityStep: Schema.optional(Schema.Number),
  sku: Schema.String,
  slug: Schema.String,
  stockCount: Schema.Number,
  unit: Schema.String,
  unitWeightKg: Schema.optional(Schema.Number),
  variantId: Schema.optional(Schema.String),
  variantLabel: Schema.optional(Schema.String),
  vatRate: Schema.optional(Schema.Number),
  yourPrice: Schema.optional(Schema.Literal(true)),
});
const isQuote = Schema.is(
  Schema.Struct({
    canCheckout: Schema.Boolean,
    cart: Schema.Struct({
      lines: Schema.mutable(Schema.Array(quoteLine)),
      version: Schema.Literal(3),
    }),
    issues: Schema.mutable(Schema.Array(Schema.String)),
    lineIssues: Schema.optional(
      Schema.mutable(
        Schema.Array(
          Schema.Struct({
            belowPackage: Schema.optional(
              Schema.Struct({
                firstOrderableQuantity: Schema.Number,
                stockOnHand: Schema.Number,
                unit: Schema.String,
              }),
            ),
            code: Schema.String,
            message: Schema.String,
            productId: Schema.String,
            variantId: Schema.optional(Schema.String),
          }),
        ),
      ),
    ),
    priceChanged: Schema.Boolean,
    totals: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          netMinor: Schema.Number,
          paymentMinor: Schema.optional(Schema.Number),
          shippingMinor: Schema.NullOr(Schema.Number),
          totalMinor: Schema.Number,
          totalVatMinor: Schema.Number,
        }),
      ),
    ),
  }),
);

const quoteLifetime = 9750;
const refreshInterval = 7000;

interface VerifiedQuote {
  fingerprint: string;
  quote: Quote;
  startedAt: number;
}

const refreshSalesLimits = (cart: CartState, quote: Quote): CartState => {
  if (quote.canCheckout) {
    return quote.cart;
  }
  return {
    ...cart,
    lines: cart.lines.map((line) => {
      const current = quote.cart.lines.find(
        (candidate) => cartLineKey(candidate) === cartLineKey(line),
      );
      return current
        ? {
            ...line,
            minimumQuantity: current.minimumQuantity,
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
  return quote?.priceChanged === true ? blocked.priceChanged : blocked.issues;
};

interface QuoteScope {
  cart: CartState;
  deliveryId: ReturnType<typeof useCheckoutDeliveryId>;
  dispatch: ReturnType<typeof useCart>["dispatch"];
  enabled: boolean;
  paymentMethodId: ReturnType<typeof useCheckoutPaymentMethodId>;
  quoteFailure: string;
}

interface QuoteSnapshot {
  error: string;
  verified: VerifiedQuote | null;
}

interface QuoteSubscription extends QuoteScope {
  update: (snapshot: Partial<QuoteSnapshot>) => void;
}

/** A single cart's request, polling and browser listeners share one cancellation lifetime. */
const subscribeCartQuote = ({
  cart,
  deliveryId,
  dispatch,
  enabled,
  paymentMethodId,
  quoteFailure,
  update,
}: QuoteSubscription) => {
  let active: AbortController | null = null;
  let timer: number | undefined;
  const load = async () => {
    if (active || document.visibilityState === "hidden") {
      return;
    }
    window.clearTimeout(timer);
    const controller = new AbortController();
    active = controller;
    const startedAt = Date.now();
    const timeout = window.setTimeout(() => controller.abort(), quoteLifetime);
    try {
      const response = await fetch("/api/ontos/cart", {
        body: JSON.stringify({ cart, deliveryId, paymentMethodId }),
        cache: "no-store",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
        signal: controller.signal,
      });
      const body: unknown = await response.json();
      if (active === null) {
        return;
      }
      if (response.ok && isQuote(body) && Date.now() - startedAt < quoteLifetime) {
        // A rejected quote refreshes limits, never quantities or unaccepted prices.
        const nextCart = refreshSalesLimits(cart, body);
        update({
          error: "",
          verified: {
            fingerprint: JSON.stringify({ cart: nextCart, deliveryId, paymentMethodId }),
            quote: body,
            startedAt,
          },
        });
        if (JSON.stringify(nextCart) !== JSON.stringify(cart)) {
          // The updated cart starts its own subscription; do not also poll the old cart.
          dispatch({ cart: nextCart, type: "revalidate" });
          active = null;
        }
      } else {
        update({ error: quoteFailure });
      }
    } catch {
      if (active !== null) {
        update({ error: quoteFailure });
      }
    } finally {
      window.clearTimeout(timeout);
      if (active !== null) {
        active = null;
        // A slow request can outlast the refresh interval. Catch up once, never in parallel.
        timer = window.setTimeout(
          () => {
            void load();
          },
          Math.max(0, startedAt + refreshInterval - Date.now()),
        );
      }
    }
  };
  const visible = () => {
    update({});
    void load();
  };
  if (enabled) {
    timer = window.setTimeout(() => {
      void load();
    }, 100);
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
  }
  return () => {
    active?.abort();
    active = null;
    window.clearTimeout(timer);
    window.removeEventListener("focus", visible);
    document.removeEventListener("visibilitychange", visible);
  };
};

const createQuoteStore = (initial?: QuoteSnapshot) => {
  const initialSnapshot = initial ?? { error: "", verified: null };
  let snapshot = initialSnapshot;
  let unverified: QuoteSnapshot = { error: snapshot.error, verified: null };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };
  // Timers can be delayed in background tabs. Check the deadline on every snapshot read too.
  const getSnapshot = () =>
    snapshot.verified && Date.now() - snapshot.verified.startedAt >= quoteLifetime
      ? unverified
      : snapshot;
  const attach = (scope: QuoteScope) => {
    let expiry: number | undefined;
    const update = (patch: Partial<QuoteSnapshot>) => {
      snapshot = { ...getSnapshot(), ...patch };
      unverified = { error: snapshot.error, verified: null };
      window.clearTimeout(expiry);
      if (snapshot.verified) {
        expiry = window.setTimeout(
          () => {
            snapshot = unverified;
            notify();
          },
          snapshot.verified.startedAt + quoteLifetime - Date.now(),
        );
      }
      notify();
    };
    update({ error: "" });
    const detach = subscribeCartQuote({ ...scope, update });
    return () => {
      window.clearTimeout(expiry);
      detach();
    };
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
    getSnapshot,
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
  const fingerprint = JSON.stringify({ cart, deliveryId, paymentMethodId });
  const [store, setStore] = useState(createQuoteStore);
  const { error, verified } = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getServerSnapshot,
  );
  useEffect(
    () =>
      store.attach({
        cart,
        deliveryId,
        dispatch,
        enabled: enabled && !pendingCut,
        paymentMethodId,
        quoteFailure,
      }),
    [cart, deliveryId, dispatch, enabled, paymentMethodId, pendingCut, quoteFailure, store],
  );
  const quote = !pendingCut && verified?.fingerprint === fingerprint ? verified.quote : null;
  const currentError = pendingCut ? cs.product.cutting.offerUnavailable : error;
  const status = getQuoteStatus(quote, currentError);
  const canContinue = !enabled || quote?.canCheckout === true;
  return {
    blockedReason: pendingCut
      ? currentError
      : getBlockedReason(canContinue, status, quote, cs.cart.quote.blocked),
    canContinue,
    enabled,
    error: currentError,
    lineIssues: (productId, variantId) =>
      (quote?.lineIssues ?? []).filter(
        (issue) =>
          issue.productId === productId &&
          (issue.variantId ?? undefined) === (variantId ?? undefined),
      ),
    quote,
    // A retry starts a new subscription but retains any still-fresh verification.
    retry: () => {
      setStore(createQuoteStore(store.getSnapshot()));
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

const QuotePriceChanges = ({ quote }: { quote: Quote }) => {
  const cs = useDictionary();
  const { cart, dispatch } = useCart();
  const formatPrice = useFormatPrice();
  return (
    <div role="alert">
      <p className="font-bold">{cs.cart.quote.priceChangedTitle}</p>
      <p>{cs.cart.quote.priceChangedHint}</p>
      <ul className="my-4 grid gap-4">
        {quote.cart.lines.map((next) => {
          const previous = cart.lines.find((line) => cartLineKey(line) === cartLineKey(next));
          if (!previous || previous.priceMinor === next.priceMinor) {
            return null;
          }
          return (
            <li className="min-w-0 wrap-anywhere" key={`${next.productId}:${next.variantId ?? ""}`}>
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
                {formatPrice(getLineTotal(previous))} →{" "}
                <strong>{formatPrice(getLineTotal(next))}</strong>
              </p>
            </li>
          );
        })}
      </ul>
      <p className="mb-4 font-bold">
        {cs.cart.quote.goodsTotal}: {formatPrice(getCartSubtotal(cart))} →{" "}
        {formatPrice(getCartSubtotal(quote.cart))}
      </p>
      <Button
        onClick={() => dispatch({ cart: quote.cart, type: "revalidate" })}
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
  error,
  quote,
  retry,
}: Pick<CartQuoteState, "error" | "retry"> & { quote: Quote }) => {
  const cs = useDictionary();
  let confirmation: ReactNode = null;
  if (quote.priceChanged) {
    confirmation = <QuotePriceChanges quote={quote} />;
  } else if (quote.canCheckout) {
    confirmation = <QuoteStatus checking={false} />;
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
  const { error, quote, retry, status } = state;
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
    content = <QuoteDetails error={error} quote={quote} retry={retry} />;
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
