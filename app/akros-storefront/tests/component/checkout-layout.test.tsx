import { CartQuoteProvider } from "@/ontos/cart-revalidation";
import assert from "node:assert/strict";
import { settleBrowser } from "../support/browser";
import "next/dist/client/app-bootstrap";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCurrentAppRouterState } from "next/dist/client/components/app-router-instance";
import { NextRouter } from "../support/router";
import { browserAt, serveHttp } from "../support/http";
import { fixtureSnapshot } from "../support/storefront";
import { BrandProvider } from "@/brand/brand-context";
import { akros } from "@/brand/akros";
import { toClientBrand } from "@/brand";
import { CatalogProvider } from "@/ontos/catalog-provider";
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
let deliveryQuote: PromiseWithResolvers<null>;

beforeEach(async () => {
  accountEmail = null;
  deliveryQuote = Promise.withResolvers<null>();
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
      return Response.json({ shippingMethods: [{ id: "PPL", priceMinor: 12_900, title: "PPL" }] });
    }
    if (pathname === "/api/ontos/cart") {
      const { cart, deliveryId }: { cart: unknown; deliveryId: string } = await request.json();
      if (deliveryId === "PPL") {
        await deliveryQuote.promise;
      }
      return Response.json({ canCheckout: true, cart, issues: [], priceChanged: false });
    }
    if (pathname === "/kosik/doprava-platba") {
      destination.resolve(null);
      await navigation.promise;
      return new Response("<!doctype html><title>Doprava a platba</title>", {
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(`${network.origin}/kosik`);
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(async () => {
  deliveryQuote.resolve(null);
  allowNavigation();
  cleanup();
  await network.idle();
  await network.close();
});

const renderCart = async (verifyCart = false, page = <CartContent />) => {
  const layout = <CheckoutLayout recommendations={[]}>{page}</CheckoutLayout>;
  await act(async () => {
    render(
      <BrandProvider brand={toClientBrand(akros, "cs")}>
        <CatalogProvider snapshot={fixtureSnapshot}>
          <NextRouter>
            <CartProvider>
              <CheckoutProvider>
                {verifyCart ? <CartQuoteProvider>{layout}</CartQuoteProvider> : layout}
              </CheckoutProvider>
            </CartProvider>
          </NextRouter>
        </CatalogProvider>
      </BrandProvider>,
    );
  });
  await act(async () => {
    await Promise.all([accountArrived, shippingArrived]);
  });
  await settleBrowser();
};

const seedCart = () => {
  window.localStorage.setItem(
    "akros-demo-cart-v3",
    JSON.stringify({
      lines: [
        {
          imageAlt: "Vrut",
          imageSrc: "/screw.jpg",
          minimumQuantity: 1,
          name: "Vrut",
          priceMinor: 100,
          productId: "screw",
          quantity: 30,
          sku: "A2",
          slug: "screw",
          stockCount: 100,
          unit: "ks",
        },
      ],
      version: 3,
    }),
  );
};

const addressActions = () =>
  screen.getAllByRole<HTMLButtonElement>("button", { name: "Dodací údaje" });

describe("checkout cart composition", () => {
  it("keeps an unquoted cut removable without offering a total or forwarding it", async () => {
    seedCart();
    const stored = JSON.parse(window.localStorage.getItem("akros-demo-cart-v3") ?? "null");
    stored.lines[0] = {
      ...stored.lines[0],
      cut: { cutLengthMm: 1000, pieceCount: 2 },
      quantity: 2,
      unit: "m",
      variantId: "profile",
    };
    window.localStorage.setItem("akros-demo-cart-v3", JSON.stringify(stored));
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
      "/registrace",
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
    expect(next.getAttribute("href")).toBe("/prihlaseni?returnTo=%2Fkosik");
  });

  it("lets a verified customer continue without discarding the cart", async () => {
    seedCart();
    accountEmail = "customer@example.test";
    await renderCart();
    const next = await screen.findByRole("link", { name: "Vybrat dopravu a platbu" });
    expect(next.getAttribute("href")).toBe("/kosik/doprava-platba");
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
      expect(getCurrentAppRouterState()?.canonicalUrl).toBe("/kosik/doprava-platba"),
    );
    await network.idle();
    expect(
      network.requests.some((request) => new URL(request.url).pathname === "/kosik/doprava-platba"),
    ).toBe(true);
  });

  it("keeps the selected carrier mounted but blocks progress until the new quote arrives", async () => {
    seedCart();
    sessionStorage.setItem("sf-checkout-guest", "true");
    browserAt(`${network.origin}/kosik/doprava-platba`);
    await renderCart(true, <DeliveryPaymentStep />);
    await waitFor(() => expect(addressActions().some((button) => !button.disabled)).toBe(true));
    const carrier = screen.getByRole<HTMLInputElement>("radio", { name: /PPL/u });
    await userEvent.click(carrier);
    expect(carrier.isConnected).toBe(true);
    expect(carrier.checked).toBe(true);
    expect(addressActions()).toHaveLength(2);
    expect(addressActions().every((button) => button.disabled)).toBe(true);
    expect(screen.queryByRole("complementary", { name: "Shrnutí" })).toBeNull();
    deliveryQuote.resolve(null);
    await waitFor(() => expect(addressActions().some((button) => !button.disabled)).toBe(true));
    expect(carrier.isConnected).toBe(true);
    expect(screen.getByRole("complementary", { name: "Shrnutí" })).not.toBeNull();
  });
});
