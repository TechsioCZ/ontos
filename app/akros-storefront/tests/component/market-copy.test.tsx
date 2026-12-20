import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";

import { CategoryFilters } from "@/components/category-filters";
import { AddressStep } from "@/features/checkout/address-step";
import { ProductDetailActions } from "@/components/product-detail-actions";
import { CartProvider } from "@/features/cart/cart-provider";
import { CartNotifications } from "@/features/cart/cart-notifications";
import { AddToCartButton } from "@/features/cart/add-to-cart-button";
import { toaster } from "@techsio/ui-kit/molecules/toast";
import { CheckoutProvider } from "@/features/checkout/checkout-provider";
import { FavoriteButton } from "@/features/favorites/favorite-button";
import { parseCategoryFilters } from "@/ontos/category-filters";
import { MarketProvider } from "@/ontos/market-context";
import type { ClientMarket } from "@/ontos/market-context";
import { browserAt, serveHttp } from "../support/http";
// Initialize Next's own browser runtime before mounting its real router.
import "next/dist/client/app-bootstrap";
import { NextRouter } from "../support/router";

const live: ClientMarket["live"] = [
  { currency: "CZK", label: "CZ", locale: "cs", marketCode: "AKROS-CZ" },
  { currency: "EUR", label: "SK", locale: "sk", marketCode: "AKROS-SK" },
  { currency: "EUR", label: "EN", locale: "en", marketCode: "AKROS-EU" },
];

const marketSettings = {
  cs: { countries: ["CZ"], formatLocale: "cs-CZ", marketCode: "AKROS-CZ" },
  en: { countries: [], formatLocale: "en-GB", marketCode: "AKROS-EU" },
  sk: { countries: ["SK"], formatLocale: "sk-SK", marketCode: "AKROS-SK" },
};

const market = (locale: "cs" | "sk" | "en", currency: "CZK" | "EUR"): ClientMarket => ({
  configured: true,
  countries: marketSettings[locale].countries,
  currency,
  formatLocale: marketSettings[locale].formatLocale,
  live,
  locale,
  marketCode: marketSettings[locale].marketCode,
});

const skMarket = market("sk", "EUR");
const enMarket = market("en", "EUR");

const cartLine = {
  imageAlt: "Bolt",
  imageSrc: "/bolt.png",
  minimumQuantity: 1,
  name: "DIN 933/A2",
  priceMinor: 84,
  productId: "product-hex-bolt",
  quantity: 2,
  sku: "10093300",
  slug: "hex-bolt",
  stockCount: 32_500,
  unit: "ks",
};

let network: Awaited<ReturnType<typeof serveHttp>>;
let cartUnavailable = false;

beforeEach(async () => {
  cartUnavailable = false;
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/ontos/checkout" && request.method === "GET") {
      return Response.json({ shippingMethods: [] });
    }
    if (path === "/api/ontos/account" && request.method === "GET") {
      return Response.json({ account: null });
    }
    if (path === "/api/ontos/cart" && request.method === "POST") {
      if (cartUnavailable) {
        return Response.json({ error: "down" }, { status: 503 });
      }
      const { cart } = await request.json();
      return Response.json({ canCheckout: true, cart, issues: [], priceChanged: false });
    }
    return new Response("Unknown endpoint", { status: 404 });
  });
  browserAt(network.origin);
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.localStorage.setItem(
    "akros-demo-cart-v3",
    JSON.stringify({ lines: [cartLine], version: 3 }),
  );
});

afterEach(async () => {
  cleanup();
  toaster.remove();
  await network.idle();
  await network.close();
});

describe("market copy outside the product cards", () => {
  it("keeps search without the removed category controls", () => {
    const { container } = render(
      <MarketProvider market={enMarket}>
        <NextRouter>
          <CategoryFilters
            count={0}
            filters={parseCategoryFilters({
              availability: "in-stock",
              max: "10",
              min: "20",
              q: "DIN",
            })}
            pathname="/kategorie/vrut"
          />
        </NextRouter>
      </MarketProvider>,
    );
    expect(container.querySelector<HTMLInputElement>('input[name="q"]')?.value).toBe("DIN");
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(
      container.querySelector('[name="min"], [name="max"], [name="availability"], [name="sort"]'),
    ).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /filter/iu })).toBeNull();
    expect(screen.getByTestId("category-result-count").getAttribute("aria-live")).toBe("polite");
    expect(screen.getByTestId("category-search-input")).toBe(
      container.querySelector('input[name="q"]'),
    );
    expect(screen.getByTestId("category-product-list")).toBeTruthy();
    expect(screen.getByTestId("category-clear-filters").textContent).toBe("Clear filters");
  });

  it("shows the English product actions", () => {
    browserAt(`${network.origin}/en/product/hex-bolt`);
    render(
      <NextRouter>
        <MarketProvider market={enMarket}>
          <ProductDetailActions
            productId="product-hex-bolt"
            productName="DIN 933/A2"
            productSlug="hex-bolt"
            showVariantFavorites
          />
          <FavoriteButton
            productId="product-hex-bolt"
            productName="DIN 933/A2"
            productSlug="hex-bolt"
            variantId={null}
          />
        </MarketProvider>
      </NextRouter>,
    );

    expect(screen.getByRole("button", { name: "Ask about the product" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Watch product" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Share" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Print" })).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Choose favourite variants: DIN 933/A2, 0 saved" }),
    ).not.toBeNull();
    expect(screen.getByRole("button", { name: "Save DIN 933/A2 to favourites" })).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save DIN 933/A2 to favourites" }));
    expect(
      screen.getByRole("button", { name: "Remove DIN 933/A2 from favourites" }),
    ).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Choose favourite variants: DIN 933/A2, 1 saved" }),
    ).not.toBeNull();
  });

  it("shows the Slovak delivery details step and its validation", async () => {
    browserAt(`${network.origin}/sk/kosik/dodacie-udaje`);
    render(
      <NextRouter>
        <MarketProvider market={skMarket}>
          <CartProvider storage={window.localStorage}>
            <CheckoutProvider storage={window.sessionStorage}>
              <AddressStep />
            </CheckoutProvider>
          </CartProvider>
        </MarketProvider>
      </NextRouter>,
    );

    expect(screen.getByRole("heading", { name: "Dodacie údaje" })).not.toBeNull();
    expect(screen.getByText("Fakturačná adresa")).not.toBeNull();
    expect(screen.getByLabelText(/Priezvisko/u)).not.toBeNull();
    expect(screen.getByRole("button", { name: "Súhrn objednávky" })).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Súhrn objednávky" }));
    await waitFor(() => expect(screen.getByText("Zadajte platný e-mail.")).not.toBeNull());
    expect(screen.getAllByText("Vyplňte toto pole.").length).toBeGreaterThan(0);
    expect(screen.queryByText("Zadejte platný e-mail.")).toBeNull();
    expect(screen.queryByText("Fakturační adresa")).toBeNull();
    await waitFor(() => {
      expect(network.requests.map((request) => new URL(request.url).pathname)).toEqual(
        expect.arrayContaining(["/api/ontos/checkout", "/api/ontos/account"]),
      );
    });
    await act(async () => await network.idle());
  });

  it("adds to the cart with a toast and reports a failed add", async () => {
    const item = { ...cartLine, name: "Washer", productId: "product-washer", slug: "washer" };
    const renderAdd = (localeMarket: ClientMarket) =>
      render(
        <MarketProvider market={localeMarket}>
          <CartProvider storage={window.localStorage}>
            <AddToCartButton item={item} quantity={3} />
            <CartNotifications />
          </CartProvider>
        </MarketProvider>,
      );
    renderAdd(enMarket);
    fireEvent.click(await screen.findByRole("button"));
    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem("akros-demo-cart-v3") ?? "{}");
      expect(stored.lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ productId: "product-washer", quantity: 3 }),
        ]),
      );
    });
    expect(await screen.findByRole("link")).not.toBeNull();
    expect(document.querySelector("[data-sf-cart-notification]")).not.toBeNull();
    cleanup();
    toaster.remove();

    cartUnavailable = true;
    renderAdd(skMarket);
    fireEvent.click(await screen.findByRole("button"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent?.trim()).toBeTruthy();
  });
});
