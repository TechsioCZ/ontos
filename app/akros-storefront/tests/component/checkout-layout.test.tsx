import type { CartState } from "@/features/cart/cart-state";
import { getCartSubtotal } from "@/features/cart/cart-state";
import { CartQuoteProvider, CartRevalidation } from "@/ontos/cart-revalidation";
import assert from "node:assert/strict";
import { settleBrowser } from "../support/browser";
import "next/dist/client/app-bootstrap";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
let allowNavigation: () => void;
let accountArrived: Promise<null>;
let shippingArrived: Promise<null>;
let navigationArrived: Promise<null>;
let pendingQuote: {
  cart?: CartState;
  deliveryId?: string;
  result: PromiseWithResolvers<number>;
} | null = null;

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
    if (pathname === "/api/ontos/account") {
      account.resolve(null);
      return Response.json({
        account: accountEmail !== null && accountEmail !== "" ? { email: accountEmail } : null,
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
  const layout = <CheckoutLayout recommendations={[]}>{page}</CheckoutLayout>;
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
  await settleBrowser();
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

const getSummary = () => screen.getByRole("complementary", { name: "Shrnutí" });
const chooseDelivery = { name: "Vybrat dopravu a platbu" };
const cartControls = (name: string) => {
  const input = screen.getByRole<HTMLInputElement>("spinbutton", { name: `Množství: ${name}` });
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
      text: price.textContent,
    }),
  );
/**
 * `lastTotal`: while a new quote is fetched, the summary keeps the last confirmed total and every line its last
 * confirmed price, all marked as updating (never blank, never presented as confirmed).
 */
const expectUnverifiedCart = (originalSummary: HTMLElement, lastTotal?: string) => {
  expect(getSummary()).toBe(originalSummary);
  if (lastTotal === undefined) {
    expect(originalSummary.textContent).not.toContain("Kč");
    expect(screen.getByRole("table").textContent).not.toContain("Kč");
    for (const price of linePrices()) {
      expect(price.state).toBe("unconfirmed");
    }
  } else {
    expect(originalSummary.getAttribute("aria-busy")).toBe("true");
    expect(originalSummary.textContent).toContain(`Celkem s DPH${lastTotal}`);
    expect(originalSummary.textContent).not.toContain("—");
    const prices = linePrices();
    expect(prices.length).toBeGreaterThan(0);
    for (const price of prices) {
      expect(price).toMatchObject({ busy: "true", state: "updating" });
      expect(price.text).toContain("Kč");
      expect(price.text).toContain("Aktualizuji částky podle OntOS…");
    }
  }
  expect(screen.queryByRole("link", chooseDelivery)).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", chooseDelivery).disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Doprava a platba" }).disabled).toBe(
    true,
  );
};

const addressActions = () =>
  screen.getAllByRole<HTMLButtonElement>("button", { name: "Dodací údaje" });

describe("checkout cart composition", () => {
  it("keeps both rows, quantity inputs and summary mounted through delayed + and − quotes", async () => {
    seedCart([nut, screw]);
    sessionStorage.setItem("sf-checkout-guest", "true");
    const user = userEvent.setup();
    await renderCart(true);
    await screen.findByRole("link", chooseDelivery);
    const originalSummary = getSummary();
    const edited = cartControls("Vrut");
    const untouched = cartControls("Matice");
    expect(originalSummary.textContent).toContain("38 Kč");
    expect(edited.row.textContent).toContain("30 Kč");
    const changeQuantity = async (action: string, quantity: number, lastTotal: string) => {
      const lastQuantity = Number(edited.input.value);
      const release = holdQuote();
      await user.click(screen.getByRole("button", { name: `${action} množství: Vrut` }));
      await waitFor(() => expect(pendingQuote?.cart?.lines[1]?.quantity).toBe(quantity));
      expectSameLine("Vrut", edited, quantity);
      expectSameLine("Matice", untouched, 4);
      expectUnverifiedCart(originalSummary, lastTotal);
      // The edited line keeps the price OntOS confirmed for its previous quantity until the new one is confirmed.
      expect(edited.row.textContent).toContain(`${lastQuantity} Kč`);
      expect(untouched.row.textContent).toContain("8 Kč");
      release();
      await screen.findByRole("link", chooseDelivery);
      expectSameLine("Vrut", edited, quantity);
      expectSameLine("Matice", untouched, 4);
      expect(edited.row.textContent).toContain(`${quantity} Kč`);
      expect(linePrices().map((price) => price.state)).toEqual(["confirmed", "confirmed"]);
      expect(getSummary()).toBe(originalSummary);
      expect(originalSummary.textContent).toContain(`${quantity + 8} Kč`);
    };
    await changeQuantity("Zvýšit", 31, "38 Kč");
    await changeQuantity("Snížit", 30, "39 Kč");
  });

  it("keeps the surviving row and summary through removal, failed quote and retry", async () => {
    seedCart([nut, screw]);
    sessionStorage.setItem("sf-checkout-guest", "true");
    const user = userEvent.setup();
    await renderCart(true);
    await screen.findByRole("link", chooseDelivery);
    const originalSummary = getSummary();
    const survivor = cartControls("Vrut");
    const removed = cartControls("Matice");
    const release = holdQuote();
    await user.click(screen.getByRole("button", { name: "Odebrat Matice" }));
    await waitFor(() =>
      expect(pendingQuote?.cart?.lines.map((line) => line.productId)).toEqual(["screw"]),
    );
    expect(removed.row.isConnected).toBe(false);
    expectSameLine("Vrut", survivor, 30);
    expectUnverifiedCart(originalSummary, "38 Kč");
    release(503);
    const retry = await screen.findByRole("button", { name: "Zkusit znovu" });
    expectSameLine("Vrut", survivor, 30);
    // A failed quote confirms nothing: no amounts until OntOS answers again.
    expectUnverifiedCart(originalSummary);
    const recover = holdQuote();
    await user.click(retry);
    await waitFor(() => expect(pendingQuote?.cart?.lines).toHaveLength(1));
    expectSameLine("Vrut", survivor, 30);
    expectUnverifiedCart(originalSummary, "38 Kč");
    recover();
    await screen.findByRole("link", chooseDelivery);
    expectSameLine("Vrut", survivor, 30);
    expect(screen.queryByRole("spinbutton", { name: "Množství: Matice" })).toBeNull();
    expect(survivor.row.textContent).toContain("30 Kč");
    expect(getSummary()).toBe(originalSummary);
    expect(originalSummary.textContent).toContain("30 Kč");
    expect(originalSummary.textContent).not.toContain("38 Kč");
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

    expect(await screen.findByText(/2 × 1\s000 mm/u)).not.toBeNull();
    expect(screen.queryByRole("complementary", { name: "Shrnutí" })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Vybrat dopravu a platbu" }).hasAttribute("disabled"),
    ).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: /2 × 1\s000 mm/u }));
    expect(await screen.findByText("Košík je zatím prázdný.")).not.toBeNull();
    expect(network.requests.map((request) => new URL(request.url).pathname)).not.toContain(
      "/api/ontos/cart",
    );
  });

  it("renders one summary and lets a signed-out customer choose guest ordering, sign-in or registration", async () => {
    seedCart();
    await renderCart();
    const items = await screen.findByRole("region", { name: "Obsah košíku" });
    const summary = screen.getByRole("complementary", { name: "Shrnutí" });
    const next = await screen.findByRole("link", { name: "Přihlásit se" });
    expect(screen.getByRole("button", { name: "Objednat bez registrace" })).not.toBeNull();
    expect(screen.queryByRole("link", { name: "Vybrat dopravu a platbu" })).toBeNull();
    expect(screen.getByRole("link", { name: "Vytvořit účet" }).getAttribute("href")).toContain(
      "/cs/registrace",
    );
    expect(screen.getByRole("button", { name: "Doprava a platba" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getAllByRole("complementary", { name: "Shrnutí" })).toHaveLength(1);
    expect(
      Math.trunc(items.compareDocumentPosition(summary) / Node.DOCUMENT_POSITION_FOLLOWING) % 2,
    ).not.toBe(0);
    expect(
      Math.trunc(items.compareDocumentPosition(next) / Node.DOCUMENT_POSITION_FOLLOWING) % 2,
    ).not.toBe(0);
    expect(screen.getByRole("region", { name: "Vaše košíky" })).not.toBeNull();
    expect(next.getAttribute("href")).toBe("/cs/prihlaseni?returnTo=%2Fkosik");
  });

  it("lets a verified customer continue without discarding the cart", async () => {
    seedCart();
    accountEmail = "customer@example.test";
    await renderCart();
    const next = await screen.findByRole("link", { name: "Vybrat dopravu a platbu" });
    expect(next.getAttribute("href")).toBe("/cs/kosik/doprava-platba");
    expect(screen.queryByRole("link", { name: "Přihlásit se" })).toBeNull();
    const storedCart = window.localStorage.getItem("akros-demo-cart-v3");
    assert.ok(storedCart !== null);
    expect(JSON.parse(storedCart).lines).toHaveLength(1);
  });

  it("hides the summary and checkout action when the cart is empty", async () => {
    await renderCart();
    expect(await screen.findByText("Košík je zatím prázdný.")).not.toBeNull();
    expect(screen.queryByRole("complementary", { name: "Shrnutí" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Vybrat dopravu a platbu" })).toBeNull();
    expect(screen.getByRole("link", { name: "Zpět do katalogu" })).not.toBeNull();
  });
  it("continues as a guest and remembers the choice for the rest of the checkout", async () => {
    seedCart();
    const user = userEvent.setup();
    await renderCart();
    const guest = await screen.findByRole("button", { name: "Objednat bez registrace" });
    await act(async () => {
      await user.click(guest);
    });
    expect(window.sessionStorage.getItem("sf-checkout-guest")).toBe("true");
    expect(screen.getByRole("button", { name: "Doprava a platba" }).hasAttribute("disabled")).toBe(
      false,
    );
    expect(await screen.findByRole("link", { name: "Vybrat dopravu a platbu" })).not.toBeNull();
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
    await waitFor(() => expect(getSummary().textContent).toContain("30 Kč"));
    const originalSummary = getSummary();
    // Continue stays disabled until a carrier and a payment from the lists are chosen.
    expect(addressActions().every((button) => button.disabled)).toBe(true);
    await userEvent.click(screen.getByRole("radio", { name: /Dobírka/u }));
    expect(addressActions().every((button) => button.disabled)).toBe(true);
    const release = holdQuote();
    const carrier = screen.getByRole<HTMLInputElement>("radio", { name: /PPL/u });
    await userEvent.click(carrier);
    await waitFor(() => expect(pendingQuote?.deliveryId).toBe("PPL"));
    expect(carrier.isConnected).toBe(true);
    expect(carrier.checked).toBe(true);
    expect(addressActions()).toHaveLength(2);
    expect(addressActions().every((button) => button.disabled)).toBe(true);
    expect(getSummary()).toBe(originalSummary);
    // The last confirmed amounts stay, marked as updating, while continuing stays blocked.
    expect(originalSummary.getAttribute("aria-busy")).toBe("true");
    expect(originalSummary.textContent).toContain("Celkem s DPH30 Kč");
    expect(originalSummary.textContent).not.toContain("—");
    release();
    await waitFor(() => expect(addressActions().some((button) => !button.disabled)).toBe(true));
    expect(carrier.isConnected).toBe(true);
    expect(getSummary()).toBe(originalSummary);
    expect(originalSummary.textContent).toContain("159 Kč");
  });
});
