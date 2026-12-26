import type { CartState } from "@/features/cart/cart-state";
import { getCartSubtotal } from "@/features/cart/cart-state";
import { CartQuoteProvider, CartRevalidation } from "@/ontos/cart-revalidation";
import assert from "node:assert/strict";
import { settleBrowser } from "../support/browser";
import "next/dist/client/app-bootstrap";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { getCurrentAppRouterState } from "next/dist/client/components/app-router-instance";
import { NextRouter } from "../support/router";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront } from "../support/storefront";
import { CartContent } from "@/features/cart/cart-content";
import { CartProvider } from "@/features/cart/cart-provider";
import { DeliveryPaymentStep } from "@/features/checkout/delivery-payment-step";
import { CheckoutLayout } from "@/features/checkout/checkout-layout";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";

let network: Awaited<ReturnType<typeof serveHttp>>;
let accountEmail: string | null;
const recommendationsPath = "/api/ontos/checkout/recommendations";
let recommendations: PromiseWithResolvers<Response> | null = null;
let allowNavigation: () => void;
let accountArrived: Promise<null>;
let shippingArrived: Promise<null>;
let navigationArrived: Promise<null>;
let pendingQuote: {
  cart?: CartState;
  deliveryId?: string;
  result: PromiseWithResolvers<number>;
} | null = null;

const recommendationRequests = () =>
  network.requests.filter((request) => new URL(request.url).pathname === recommendationsPath);

const holdQuote = () => {
  const result = Promise.withResolvers<number>();
  pendingQuote = { result };
  return (status = 200) => {
    pendingQuote = null;
    result.resolve(status);
  };
};

beforeEach(async () => {
  accountEmail = null;
  const account = Promise.withResolvers<null>();
  const shipping = Promise.withResolvers<null>();
  const destination = Promise.withResolvers<null>();
  accountArrived = account.promise;
  shippingArrived = shipping.promise;
  navigationArrived = destination.promise;
  const navigation = Promise.withResolvers<null>();
  allowNavigation = () => {
    navigation.resolve(null);
  };
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === recommendationsPath && recommendations) {
      return await recommendations.promise;
    }
    if (pathname === "/api/ontos/account") {
      account.resolve(null);
      return Response.json({
        account:
          accountEmail !== null && accountEmail !== ""
            ? { email: accountEmail, id: "customer" }
            : null,
        state: accountEmail !== null && accountEmail !== "" ? "authenticated" : "anonymous",
      });
    }
    if (pathname === "/api/ontos/checkout") {
      shipping.resolve(null);
      return Response.json({
        paymentMethods: [
          {
            id: "CASH_ON_DELIVERY",
            priceMinor: 0,
            shippingMethodIds: ["PPL"],
            title: "Dobírka (platba při převzetí)",
          },
        ],
        shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }],
      });
    }
    if (pathname === "/api/ontos/cart") {
      const { cart, deliveryId }: { cart: CartState; deliveryId: string } = await request.json();
      if (pendingQuote) {
        pendingQuote.cart = cart;
        pendingQuote.deliveryId = deliveryId;
        const status = await pendingQuote.result.promise;
        if (status !== 200) {
          return Response.json({}, { status });
        }
      }
      const shippingMinor = deliveryId === "PPL" ? 12_900 : null;
      const totalMinor = (getCartSubtotal(cart) ?? 0) + (shippingMinor ?? 0);
      const totalVatMinor = Math.round((totalMinor * 21) / 121);
      return Response.json({
        canCheckout: true,
        cart,
        issues: [],
        priceChanged: false,
        totals: { netMinor: totalMinor - totalVatMinor, shippingMinor, totalMinor, totalVatMinor },
      });
    }
    if (pathname === "/cs/kosik/doprava-platba") {
      destination.resolve(null);
      await navigation.promise;
      return new Response("<!doctype html><title>Doprava a platba</title>", {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(`${network.origin}/cs/kosik`);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(async () => {
  allowNavigation();
  if (pendingQuote) {
    pendingQuote.result.resolve(503);
    pendingQuote = null;
    await network.idle();
  }
  cleanup();
  await network.idle();
  await network.close();
});

const renderCart = async (verifyCart = false, page = <CartContent />) => {
  const layout = <CheckoutLayout>{page}</CheckoutLayout>;
  await act(async () => {
    renderStorefront(
      <NextRouter>
        <CartProvider>
          <CheckoutProvider>
            {verifyCart ? (
              <CartQuoteProvider>
                <CartRevalidation />
                {layout}
              </CartQuoteProvider>
            ) : (
              layout
            )}
          </CheckoutProvider>
        </CartProvider>
      </NextRouter>,
    );
  });
  await act(async () => {
    await Promise.all([accountArrived, shippingArrived]);
  });
  if (!recommendations) {
    await settleBrowser();
  }
};

const screw = {
  imageAlt: "Vrut",
  imageSrc: "/screw.jpg",
  minimumQuantity: 1,
  name: "Vrut",
  // Untaxed (0 %), so the gross shown equals the net and the amounts stay round.
  priceExcludingVatMinor: 100,
  priceMinor: 100,
  productId: "screw",
  quantity: 30,
  sku: "A2",
  slug: "screw",
  stockCount: 100,
  unit: "ks",
  vatRate: 0,
};
const nut = {
  ...screw,
  imageAlt: "Matice",
  name: "Matice",
  priceExcludingVatMinor: 200,
  priceMinor: 200,
  productId: "nut",
  quantity: 4,
  sku: "M4",
  slug: "nut",
};
const seedCart = (lines: CartState["lines"] = [screw]) => {
  window.localStorage.setItem("akros-demo-cart-v3", JSON.stringify({ lines, version: 3 }));
};

const required = <T extends HTMLElement = HTMLElement>(selector: string) => {
  const element = document.querySelector<T>(selector);
  assert.ok(element);
  return element;
};
const getSummary = () => required("[data-sf-checkout-summary]");
const deliveryLink = '[data-sf-cart-navigation] a[href="/cs/kosik/doprava-platba"]';
const deliveryStep = () =>
  document.querySelectorAll<HTMLButtonElement>("[data-sf-checkout-steps] button")[1];
const blockedDelivery = () =>
  required<HTMLButtonElement>(
    '[data-sf-cart-navigation] button[aria-describedby="cart-continue-blocked"]',
  );
const cartControls = (name: string) => {
  const input = required<HTMLInputElement>(
    `tr:has(a[href="/cs/produkt/${name}"]) [role="spinbutton"]`,
  );
  const row = input.closest("tr");
  assert.ok(row);
  return { input, row };
};
const expectSameLine = (
  name: string,
  previous: ReturnType<typeof cartControls>,
  quantity: number,
) => {
  const current = cartControls(name);
  expect(current.row).toBe(previous.row);
  expect(current.input).toBe(previous.input);
  expect(current.input.value).toBe(String(quantity));
};
const linePrices = () =>
  [...screen.getByRole("table").querySelectorAll<HTMLElement>("[data-sf-line-price]")].map(
    (price) => ({
      busy: price.getAttribute("aria-busy"),
      state: price.dataset.sfLinePrice,
    }),
  );
const expectUnverifiedCart = (originalSummary: HTMLElement, updating = false) => {
  expect(getSummary()).toBe(originalSummary);
  if (updating) {
    expect(originalSummary.getAttribute("aria-busy")).toBe("true");
    const prices = linePrices();
    expect(prices.length).toBeGreaterThan(0);
    for (const price of prices) {
      expect(price).toMatchObject({ busy: "true", state: "updating" });
    }
  } else {
    for (const price of linePrices()) {
      expect(price.state).toBe("unconfirmed");
    }
  }
  expect(document.querySelector(deliveryLink)).toBeNull();
  expect(blockedDelivery().disabled).toBe(true);
  expect(deliveryStep().disabled).toBe(true);
};

const addressActions = () => [
  document.querySelectorAll<HTMLButtonElement>("[data-sf-checkout-steps] button")[2],
  required<HTMLButtonElement>('button[data-sf-checkout-action][type="submit"]'),
];

describe("checkout cart composition", () => {
  it("prices the signed-in cart before starting optional customer price reads", async () => {
    seedCart();
    accountEmail = "customer@example.test";
    const release = holdQuote();
    recommendations = Promise.withResolvers<Response>();
    try {
      await renderCart(true);
      await waitFor(() => expect(pendingQuote?.cart?.lines).toHaveLength(1));
      expect(recommendationRequests()).toHaveLength(0);
      release();
      await waitFor(() => required(deliveryLink));
      await waitFor(() => expect(recommendationRequests()).toHaveLength(1));
    } finally {
      recommendations.resolve(new Response(null, { status: 503 }));
      recommendations = null;
    }
  });
  it("shows the verified cart and enables checkout while recommendations are stalled", async () => {
    seedCart();
    sessionStorage.setItem("sf-checkout-guest", "true");
    recommendations = Promise.withResolvers<Response>();
    try {
      await renderCart(true);
      await waitFor(() => required(deliveryLink));
      expect(screen.getAllByRole("spinbutton")).toHaveLength(1);
      await waitFor(() => expect(recommendationRequests()).toHaveLength(1));
      expect(recommendationRequests()[0].headers.get("x-akros-market-locale")).toBe("cs");
    } finally {
      recommendations.resolve(new Response(null, { status: 503 }));
      recommendations = null;
    }
  });
  it("keeps both rows, quantity inputs and summary mounted through delayed + and − quotes", async () => {
    seedCart([nut, screw]);
    sessionStorage.setItem("sf-checkout-guest", "true");
    const user = userEvent.setup();
    await renderCart(true);
    await waitFor(() => required(deliveryLink));
    const originalSummary = getSummary();
    const edited = cartControls("screw");
    const untouched = cartControls("nut");
    const changeQuantity = async (action: "increment" | "decrement", quantity: number) => {
      const release = holdQuote();
      await user.click(
        edited.row.querySelectorAll("[data-sf-cart-quantity] button")[
          action === "increment" ? 1 : 0
        ],
      );
      await waitFor(() => expect(pendingQuote?.cart?.lines[1]?.quantity).toBe(quantity));
      expectSameLine("screw", edited, quantity);
      expectSameLine("nut", untouched, 4);
      expectUnverifiedCart(originalSummary, true);
      // The edited line keeps the price OntOS confirmed for its previous quantity until the new one is confirmed.
      release();
      await waitFor(() => required(deliveryLink));
      expectSameLine("screw", edited, quantity);
      expectSameLine("nut", untouched, 4);
      expect(linePrices().map((price) => price.state)).toEqual(["confirmed", "confirmed"]);
      expect(getSummary()).toBe(originalSummary);
    };
    await changeQuantity("increment", 31);
    await changeQuantity("decrement", 30);
  });

  it("keeps the surviving row and summary through removal, failed quote and retry", async () => {
    seedCart([nut, screw]);
    sessionStorage.setItem("sf-checkout-guest", "true");
    const user = userEvent.setup();
    await renderCart(true);
    await waitFor(() => required(deliveryLink));
    const originalSummary = getSummary();
    const survivor = cartControls("screw");
    const removed = cartControls("nut");
    const release = holdQuote();
    await user.click(required('tr:has(a[href="/cs/produkt/nut"]) td:last-child button'));
    await waitFor(() =>
      expect(pendingQuote?.cart?.lines.map((line) => line.productId)).toEqual(["screw"]),
    );
    expect(removed.row.isConnected).toBe(false);
    expectSameLine("screw", survivor, 30);
    expectUnverifiedCart(originalSummary, true);
    release(503);
    const retry = await waitFor(() =>
      required(
        '[data-sf-cart-quote] [role="alert"] button, [data-sf-cart-quote-refresh="failed"] button',
      ),
    );
    expectSameLine("screw", survivor, 30);
    // A failed quote confirms nothing: no amounts until OntOS answers again.
    expectUnverifiedCart(originalSummary);
    const recover = holdQuote();
    await user.click(retry);
    await waitFor(() => expect(pendingQuote?.cart?.lines).toHaveLength(1));
    expectSameLine("screw", survivor, 30);
    expectUnverifiedCart(originalSummary, true);
    recover();
    await waitFor(() => required(deliveryLink));
    expectSameLine("screw", survivor, 30);
    expect(screen.getAllByRole("spinbutton")).toHaveLength(1);
    expect(getSummary()).toBe(originalSummary);
  });

  it("keeps an unquoted cut removable without offering a total or forwarding it", async () => {
    seedCart([
      {
        ...screw,
        cut: { cutLengthMm: 1000, pieceCount: 2 },
        quantity: 2,
        unit: "m",
        variantId: "profile",
      },
    ]);
    accountEmail = "customer@example.test";
    await renderCart(true);

    expect(document.querySelector("[data-sf-checkout-summary]")).toBeNull();
    expect(blockedDelivery().hasAttribute("disabled")).toBe(true);
    await userEvent.click(required("[data-sf-cart-items] tbody td:last-child button"));
    await waitFor(() => expect(screen.queryByRole("table")).toBeNull());
    expect(network.requests.map((request) => new URL(request.url).pathname)).not.toContain(
      "/api/ontos/cart",
    );
  });

  it("lets a signed-out customer choose guest ordering, sign-in or registration", async () => {
    seedCart();
    await renderCart();
    const next = await waitFor(() =>
      required('[data-sf-checkout-account-links] a[href^="/cs/prihlaseni"]'),
    );

    expect(document.querySelector('a[href="/cs/kosik/doprava-platba"]')).toBeNull();
    expect(
      required('[data-sf-checkout-account-links] a[href^="/cs/registrace"]').getAttribute("href"),
    ).toContain("/cs/registrace");
    expect(deliveryStep().hasAttribute("disabled")).toBe(true);

    expect(next.getAttribute("href")).toBe("/cs/prihlaseni?returnTo=%2Fkosik");
  });

  it("lets a verified customer continue without discarding the cart", async () => {
    seedCart();
    accountEmail = "customer@example.test";
    await renderCart();
    const next = await waitFor(() => required(deliveryLink));
    expect(next.getAttribute("href")).toBe("/cs/kosik/doprava-platba");
    expect(document.querySelector('a[href^="/cs/prihlaseni"]')).toBeNull();
    const storedCart = window.localStorage.getItem("akros-demo-cart-v3");
    assert.ok(storedCart !== null);
    expect(JSON.parse(storedCart).lines).toHaveLength(1);
  });

  it("hides the summary and checkout action when the cart is empty", async () => {
    await renderCart();
    expect(screen.queryByRole("table")).toBeNull();
    expect(recommendationRequests()).toHaveLength(0);
    expect(document.querySelector("[data-sf-checkout-summary]")).toBeNull();
    expect(document.querySelector('a[href="/cs/kosik/doprava-platba"]')).toBeNull();
    await waitFor(() =>
      expect(
        document.querySelector('a[href="/cs/kategorie/nerezovy-spojovaci-material"]'),
      ).not.toBeNull(),
    );
  });
  it("continues as a guest and remembers the choice for the rest of the checkout", async () => {
    seedCart();
    const user = userEvent.setup();
    await renderCart();
    const guest = await waitFor(() =>
      required('[aria-labelledby="checkout-choice"] button[data-sf-checkout-action]'),
    );
    await act(async () => {
      await user.click(guest);
    });
    expect(window.sessionStorage.getItem("sf-checkout-guest")).toBe("true");
    expect(deliveryStep().hasAttribute("disabled")).toBe(false);
    await waitFor(() =>
      expect(document.querySelector('a[href="/cs/kosik/doprava-platba"]')).not.toBeNull(),
    );
    await navigationArrived;
    allowNavigation();
    await waitFor(() =>
      expect(getCurrentAppRouterState()?.canonicalUrl).toBe("/cs/kosik/doprava-platba"),
    );
    await network.idle();
    expect(
      network.requests.some(
        (request) => new URL(request.url).pathname === "/cs/kosik/doprava-platba",
      ),
    ).toBe(true);
  });

  it("keeps the selected carrier mounted but blocks progress until the new quote arrives", async () => {
    seedCart();
    sessionStorage.setItem("sf-checkout-guest", "true");
    browserAt(`${network.origin}/cs/kosik/doprava-platba`);
    await renderCart(true, <DeliveryPaymentStep />);
    await waitFor(() => expect(getSummary().dataset.sfCheckoutSummary).toBe("ready"));
    const originalSummary = getSummary();
    // Continue stays disabled until a carrier and a payment from the lists are chosen.
    expect(addressActions().every((button) => button.disabled)).toBe(true);
    await userEvent.click(required('input[type="radio"][value="CASH_ON_DELIVERY"]'));
    expect(addressActions().every((button) => button.disabled)).toBe(true);
    const release = holdQuote();
    const carrier = required<HTMLInputElement>('input[type="radio"][value="PPL"]');
    await userEvent.click(carrier);
    await waitFor(() => expect(pendingQuote?.deliveryId).toBe("PPL"));
    expect(carrier.isConnected).toBe(true);
    expect(carrier.checked).toBe(true);
    expect(addressActions()).toHaveLength(2);
    expect(addressActions().every((button) => button.disabled)).toBe(true);
    expect(getSummary()).toBe(originalSummary);
    // The last confirmed amounts stay, marked as updating, while continuing stays blocked.
    expect(originalSummary.getAttribute("aria-busy")).toBe("true");
    release();
    await waitFor(() => expect(addressActions().some((button) => !button.disabled)).toBe(true));
    expect(carrier.isConnected).toBe(true);
    expect(getSummary()).toBe(originalSummary);
  });
});
