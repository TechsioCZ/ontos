import assert from "node:assert/strict";
import { afterEach, expect, it } from "@rstest/core";
import { act, cleanup, renderHook, screen, waitFor } from "@testing-library/react";
import type { Request as BrowserRequest } from "happy-dom";
import type { ReactNode } from "react";
import { publishHeaderSession } from "@/features/account/header-session";
import { CartProvider, SessionCartProvider, useCart } from "@/features/cart/cart-provider";
import { getCartSubtotal, getLineNet } from "@/features/cart/cart-state";
import type { CartLine, CartState } from "@/features/cart/cart-state";
import { resetCustomerData } from "@/features/cart/reset-customer-data";
import type { Quote } from "@/ontos/cart-quote";
import { CartQuoteProvider, CartRevalidation, useCartQuote } from "@/ontos/cart-revalidation";
import { MarketProvider } from "@/ontos/market-context";
import { testMarket } from "../support/market-fixture";

const market = { ...testMarket, brand: "akros" as const, live: [] };
const guest: CartLine = {
  imageAlt: "",
  imageSrc: "",
  minimumQuantity: 1,
  name: "Bolt",
  priceExcludingVatMinor: 200,
  priceGroupStamp: "a".repeat(64),
  priceMinor: 242,
  productId: "bolt",
  quantity: 40,
  sku: "B",
  slug: "bolt",
  stockCount: 80,
  unit: "ks",
  variantId: "short",
  vatRate: 21,
};
const cartOf = (line: CartLine): CartState => ({ lines: [line], version: 3 });
const scopeOf = (cart: CartState) => ({ cart, deliveryId: "", paymentMethodId: "" });
const confirmed = (cart: CartState): Quote => ({
  canCheckout: true,
  cart,
  issues: [],
  priceChanged: false,
});
const changed = (cart: CartState): Quote => ({
  canCheckout: false,
  cart,
  issues: [],
  priceChanged: true,
});

const useProbe = () => {
  const { cart, dispatch } = useCart();
  const state = useCartQuote();
  assert.ok(state);
  return { cart, dispatch, ...state };
};
const panel = (children: ReactNode) => (
  <CartQuoteProvider>
    <CartRevalidation />
    {children}
  </CartQuoteProvider>
);
const renderCart = (line = guest) => {
  const { result } = renderHook(useProbe, {
    wrapper: ({ children }) => (
      <MarketProvider market={market}>
        <CartProvider storage={null}>{panel(children)}</CartProvider>
      </MarketProvider>
    ),
  });
  act(() => result.current.dispatch({ cart: cartOf(line), type: "revalidate" }));
  return result;
};
const focus = async () => {
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
};
const originalInterceptor = window.happyDOM.settings.fetch.interceptor;
const originalUrl = window.location.href;
const intercept = <Answer extends object>(
  respond: (request: BrowserRequest) => Promise<Answer>,
) => {
  window.happyDOM.setURL("https://storefront.invalid/cs");
  window.happyDOM.settings.fetch.interceptor = {
    async beforeAsyncRequest({ request, window: browser }) {
      return browser.Response.json(await respond(request));
    },
  };
};
const quotes = (...answers: (Quote | Promise<Quote>)[]) =>
  intercept(async (request) => {
    assert.equal(new URL(request.url).pathname, "/api/ontos/cart");
    const answer = answers.shift();
    assert.ok(answer);
    return await answer;
  });
afterEach(() => {
  cleanup();
  window.happyDOM.settings.fetch.interceptor = originalInterceptor;
  window.happyDOM.setURL(originalUrl);
  localStorage.clear();
});

it("ignores a late order-check quote after an edit, even if it refreshed stock", async () => {
  quotes(confirmed(cartOf(guest)));
  const result = renderCart();
  await focus();
  const previous = result.current;
  expect(previous.canContinue).toBe(true);
  act(() => previous.dispatch({ ...guest, quantity: 100, type: "set-quantity" }));
  act(() =>
    previous.receive(scopeOf(previous.cart), confirmed(cartOf({ ...guest, stockCount: 70 }))),
  );
  expect(result.current.cart.lines[0].quantity).toBe(100);
  expect(result.current.canContinue).toBe(false);
  act(() => result.current.dispatch({ type: "clear" }));
  expect(result.current.lastQuote).toBeNull();
});

it("does not let a delayed focus response undo a newer price change for the same cart", async () => {
  const pending = Promise.withResolvers<Quote>();
  quotes(pending.promise);
  const result = renderCart();
  await focus();
  const newer = changed(cartOf({ ...guest, priceExcludingVatMinor: 240, priceMinor: 290 }));
  act(() => result.current.receive(scopeOf(result.current.cart), newer));
  await act(async () => pending.resolve(confirmed(cartOf(guest))));
  expect(result.current.quote).toEqual(newer);
  expect(result.current.canContinue).toBe(false);
  expect(result.current.checking).toBe(false);
});

it("keeps the refreshed price change when an earlier order check returns last", async () => {
  const newer = changed(cartOf({ ...guest, priceExcludingVatMinor: 240, priceMinor: 290 }));
  quotes(confirmed(cartOf(guest)), newer);
  const result = renderCart();
  await focus();
  const previous = result.current;
  await focus();
  act(() => previous.receive(scopeOf(previous.cart), confirmed(previous.cart)));
  expect(result.current.quote).toEqual(newer);
  expect(result.current.canContinue).toBe(false);
});

it("shows the changed line when a group switch changes the discount but not the rounded unit", async () => {
  const line = { ...guest, priceExcludingVatMinor: 10, priceMinor: 12, quantity: 100 };
  const discounted = {
    ...line,
    dealerDiscount: { baseNetMinor: 11, bps: 1000 },
    priceGroupStamp: "b".repeat(64),
    yourPrice: true as const,
  };
  quotes(changed(cartOf(discounted)));
  const result = renderCart(line);
  await focus();
  expect(result.current.canContinue).toBe(false);
  expect(screen.getByRole("listitem").textContent).toContain("Bolt");
  expect(screen.getByRole("listitem").textContent).toContain("11,98");
  expect(getCartSubtotal(result.current.cart)).toBe(1210);
  act(() => screen.getByRole("button").click());
  expect(getCartSubtotal(result.current.cart)).toBe(1198);
});

it("merges guest quantities into the recipient's price group on login, re-quotes the tier and forgets it on logout", async () => {
  const saved: CartLine = {
    ...guest,
    dealerDiscount: { baseNetMinor: 200, bps: 1000 },
    priceExcludingVatMinor: 180,
    priceGroupStamp: "b".repeat(64),
    priceMinor: 218,
    quantity: 60,
    yourPrice: true,
  };
  const priced = {
    ...saved,
    dealerDiscount: { baseNetMinor: 150, bps: 1000 },
    priceExcludingVatMinor: 135,
    priceMinor: 163,
    quantity: 100,
    quantityPriceFrom: 100,
  };
  let signedIn = false;
  const saves: CartState[] = [];
  intercept(async (request) => {
    const url = new URL(request.url).pathname;
    if (url === "/api/ontos/account") {
      return { state: "anonymous" };
    }
    if (url === "/api/ontos/carts") {
      if (request.method === "POST") {
        const { command, expectedRevision } = JSON.parse(await request.text());
        saves.push(command.collection.carts[0].cart);
        return { revision: expectedRevision + 1 };
      }
      return {
        collection: {
          activeCartId: "default",
          carts: [{ cart: cartOf(saved), id: "default", name: "Test" }],
        },
        customerAccountId: "customer",
        marketId: testMarket.marketId,
        revision: 1,
      };
    }
    assert.equal(url, "/api/ontos/cart");
    const { cart }: { cart: CartState } = JSON.parse(await request.text());
    if (!signedIn) {
      return confirmed(cartOf(guest));
    }
    return cart.lines[0].priceGroupStamp === saved.priceGroupStamp
      ? confirmed(cartOf(priced))
      : changed(cartOf(priced));
  });
  localStorage.setItem("akros-demo-cart-v3:AKROS-CZ", JSON.stringify(cartOf(guest)));
  const { result } = renderHook(useProbe, {
    wrapper: ({ children }) => (
      <MarketProvider market={market}>
        <SessionCartProvider hasPortalCookie={false} storageScope="AKROS-CZ">
          {panel(children)}
        </SessionCartProvider>
      </MarketProvider>
    ),
  });
  await waitFor(() => expect(result.current.quote?.cart.lines[0].priceMinor).toBe(242));
  signedIn = true;
  act(() => publishHeaderSession("authenticated"));
  await waitFor(() => expect(saves).not.toHaveLength(0));
  expect(saves[0]).toEqual(cartOf({ ...saved, quantity: 100 }));
  await waitFor(() =>
    expect(result.current.canContinue && result.current.quote?.cart.lines[0].priceMinor).toBe(163),
  );
  expect(getLineNet(result.current.cart.lines[0])).toBe(13_500);
  expect(getCartSubtotal(result.current.cart)).toBe(16_335);
  signedIn = false;
  act(() => {
    resetCustomerData();
    publishHeaderSession("anonymous");
  });
  expect(result.current.cart.lines).toEqual([]);
  expect(result.current.lastQuote).toBeNull();
  act(() => result.current.dispatch({ item: guest, quantity: guest.quantity, type: "add" }));
  await focus();
  expect(result.current.quote?.cart).toEqual(cartOf(guest));
});

it("does not undo a quantity edit batched with a quote completion", async () => {
  quotes(confirmed(cartOf(guest)));
  const result = renderCart();
  await focus();
  const previous = result.current;
  act(() => {
    previous.dispatch({ ...guest, quantity: 100, type: "set-quantity" });
    previous.receive(scopeOf(previous.cart), confirmed(cartOf({ ...guest, stockCount: 70 })));
  });
  expect(result.current.cart.lines[0].quantity).toBe(100);
  expect(result.current.canContinue).toBe(false);
});

it("cannot accept the old price during a newer list check", async () => {
  const pending = Promise.withResolvers<Quote>();
  const first = { ...guest, priceExcludingVatMinor: 240, priceMinor: 290 };
  const next = { ...guest, priceExcludingVatMinor: 250, priceMinor: 303 };
  quotes(changed(cartOf(first)), pending.promise);
  const result = renderCart();
  await focus();
  await focus();
  act(() => screen.getByRole("button").click());
  expect(result.current.cart.lines[0].priceMinor).toBe(242);
  await act(async () => pending.resolve(changed(cartOf(next))));
  act(() => screen.getByRole("button").click());
  expect(result.current.cart.lines[0].priceMinor).toBe(303);
});

it("retains discounted goods below the minimum without allowing shipping to unlock checkout", async () => {
  const discounted = {
    ...guest,
    dealerDiscount: { baseNetMinor: 5000, bps: 1000 },
    priceExcludingVatMinor: 4500,
    priceMinor: 5445,
    quantity: 1,
  };
  const quote: Quote = {
    belowMinimum: true,
    canCheckout: false,
    cart: cartOf(discounted),
    issues: ["Minimum"],
    priceChanged: false,
    totals: { netMinor: 15_244, shippingMinor: 13_000, totalMinor: 18_445, totalVatMinor: 3201 },
  };
  quotes(quote);
  const result = renderCart({ ...guest, quantity: 1 });
  await focus();
  expect(getLineNet(result.current.cart.lines[0])).toBe(4500);
  expect(result.current.canContinue).toBe(false);
  expect(result.current.blockedReason).toBe("Minimum");
});
